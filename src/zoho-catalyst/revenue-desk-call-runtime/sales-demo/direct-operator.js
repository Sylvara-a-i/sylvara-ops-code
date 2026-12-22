'use strict';

const { isDeepStrictEqual: same, types } = require('node:util');
const { check } = require('./ledger');
const { hash, HEX, ID, requireState } = require('./visit-journal');
const { isAliasEffects } = require('./catalyst-effects');
const { failureReview } = require('./direct-failure-review');
const { createDevelopmentLinkedOperator } = require('./development-linked-operator');

function fields(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, 'value')));
}

/**
 * One lazy result reader per authenticated operator request. The existing
 * Start, Stop and link journal still uses the operator's admin client.
 * Only the result lookup uses this separate, writer-free user reader.
 */
function directReader(host, resolve, savedLead, verifyHost, manualReview, visitOwner) {
  let used = false, requireCurrent, review, recheck, purpose;
  function active() {
    verifyHost();
    check(host.enabled === true && host.resolveDirect === resolve && host.savedLead === savedLead);
  }
  async function readResult(scope, link, signal, checkInbox) {
    signal.throwIfAborted();
    active();
    check(!used && checkInbox === false);
    used = true;
    const { projectId, operator, revision } = scope;
    const selector = Object.freeze({ projectId, operator, revision, visitKey: link.visitKey });
    const target = await resolve(selector, signal);
    signal.throwIfAborted();
    active();
    check(target && !types.isProxy(target));
    // Accept only the display role. The resolver receives no request,
    // destination, carrier settings, or credentials from the browser.
    const names = ['enabled', 'source', 'selector', 'keySecret', 'review',
      ...(target.mode === 'qualification' ? [] : ['mailFrom', 'qaMailbox']),
      'reader', 'effects', 'now', 'timeoutMs', 'readApproval', 'readConfirmation',
      ...['selected', 'mode'].filter(name => Object.hasOwn(target, name))];
    fields(target, names);
    fields(target.reader, ['config', 'credential', 'zcql']);
    check(target.enabled === true && target.now === host.now && isAliasEffects(target.effects, false)
      && same(target.selector, { projectId, operator, revision })
      && (!savedLead || hash(target.keySecret) === savedLead.receiptKeySha256));
    const options = Object.freeze({ ...target });
    const identity = ({ source, selected, selector, review }) => ({ source, selected, selector, review });
    const original = structuredClone(identity(options));
    // Load the private worker only after authenticating the selected link.
    // Neither a failed lookup nor a missing voice package may disable Stop.
    const { createVisitDisplay } = require('../direct-voice/visit-context');
    const worker = createVisitDisplay(options);
    requireCurrent = () => {
      active();
      fields(target, names);
      fields(target.reader, ['config', 'credential', 'zcql']);
      check(names.every(name => target[name] === options[name]) && same(identity(options), original));
      worker.readResult.requireCurrent();
    };
    requireCurrent();
    const confirm = inner => worker.readResult(scope, link, inner, false);
    const result = await confirm(signal);
    signal.throwIfAborted();
    requireCurrent();
    // The signed visit defines the purpose. Both builds share a scheduler target.
    if (result) purpose = options.mode === 'qualification' ? 'qualification' : 'delivery';
    let saved;
    if (manualReview && result?.delivery?.status === 'failed') {
      review = failureReview(options, scope, link, result, requireCurrent, confirm);
      saved = await review.read(signal);
    }
    recheck = async inner => {
      // The worker verifies the original delivery. Manual ownership lives in a separate journal.
      if (saved) check(same(await review.read(inner), saved));
      return worker.readResult.recheck(inner, result);
    };
    if (saved) return Object.freeze({ ...result, delivery: Object.freeze({ ...result.delivery, manualReviewAt: saved.at }) });
    return result;
  }
  readResult.refreshOnly = true;
  readResult.directJournal = true;
  // A replacement App User can have the same email address. Bind the
  // authenticated subject to this project without recording it in visits.
  readResult.matchesOperator = subject => {
    verifyHost();
    const { operatorSubjectDigest, job: { projectId } } = host.binding;
    return typeof subject === 'string'
      && hash(JSON.stringify(['catalyst-operator/1', projectId, subject])) === operatorSubjectDigest;
  };
  // Old visits and Stop must still work if the voice package is unavailable.
  readResult.supportsSetup = visit => require('../direct-voice/business-policy').supportsSetup(visit);
  readResult.requireCurrent = () => requireCurrent();
  readResult.visitPurpose = () => {
    requireCurrent();
    return purpose;
  };
  readResult.recheck = async signal => {
    requireCurrent();
    check(await recheck(signal) === true);
    requireCurrent();
  };
  if (manualReview) readResult.takeForReview = (...args) => review.take(...args);
  if (visitOwner) {
    if (typeof visitOwner.inspect === 'function') readResult.inspect = (selector, signal) => {
      active();
      return visitOwner.inspect(selector, signal);
    };
    readResult.assign = (selector, signal) => {
      active();
      return visitOwner.assign(selector, signal);
    };
    // The journal has already closed this visit. A failed resolver or a
    // missing result must never prevent containment of the original call.
    readResult.stop = (selector, signal) => {
      verifyHost();
      return visitOwner.stop(selector, signal);
    };
  }
  return Object.freeze(readResult);
}

// The host indexes any edit role by the original reviewed selection. A
// successor must independently authenticate the exact correction receipt.
function correctionResolver(resolve) {
  check(typeof resolve === 'function');
  return async ({ lead, claims, scope, signal, saved }) => {
    const { projectId, operator, browser, predecessor, launchKey } = lead.launch;
    const target = Object.freeze({ projectId, operator, browser, predecessor, launchKey });
    const selection = await resolve(target, signal);
    signal.throwIfAborted();
    if (selection === null) return saved;
    fields(selection, ['mode', 'role']);
    check(Object.isFrozen(selection));
    const { createLeadCorrection, createCorrectedLeadVisit } = require('./lead-correction');
    if (selection.mode === 'corrected') return createCorrectedLeadVisit(lead, selection.role, claims);
    check(selection.mode === 'edit');
    if (scope.action !== 'lead-review') return saved;
    const edit = createLeadCorrection(lead, selection.role, claims);
    check(edit);
    return Object.freeze({ review: edit.review, assertIdle: edit.assertIdle,
      async confirm(actor, proof, edits) {
        const result = await edit.confirm(actor, proof, edits);
        return result.status === 'Unchanged' ? saved.review(actor) : result;
      } });
  };
}

/** Explicit private bootstrap only. Never select a transport from a request. */
function createDirectOperator(host, transport, { manualReview = false, visitOwner, resolveCorrection } = {}) {
  if (host?.enabled !== true) return undefined;
  check(typeof manualReview === 'boolean');
  if (visitOwner !== undefined && !require('../direct-voice/operator-link').isOperatorClient(visitOwner)) {
    // Only the local composition can load a voice owner. The separate
    // operator package has no voice entry, provider commands or local owner.
    check(require('../direct-voice').isVisitOwner(visitOwner));
  }
  if (resolveCorrection !== undefined) check(resolveCorrection !== host.resolve && resolveCorrection !== host.resolveDirect);
  const { binding, env, now } = host;
  const { origin, target, operatorDigest, operatorSubjectDigest, job: { projectId } } = binding;
  check(typeof projectId === 'string' && ID.test(projectId) && operatorSubjectDigest !== operatorDigest
    && ['operatorDigest', 'operatorSubjectDigest'].every(name => {
      const pin = Object.getOwnPropertyDescriptor(binding, name)?.value;
      return typeof pin === 'string' && HEX.test(pin);
    }));
  function verifyHost() {
    requireState(host.enabled === true && host.env === env && host.now === now && host.binding === binding
      && binding.origin === origin && binding.target === target && binding.operatorDigest === operatorDigest
      && binding.operatorSubjectDigest === operatorSubjectDigest && binding.job.projectId === projectId, 403);
  }
  return createDevelopmentLinkedOperator(host, transport,
    (source, resolve, savedLead) => directReader(source, resolve, savedLead, verifyHost, manualReview, visitOwner),
    resolveCorrection === undefined ? undefined : correctionResolver(resolveCorrection));
}

module.exports = { createDirectOperator };
