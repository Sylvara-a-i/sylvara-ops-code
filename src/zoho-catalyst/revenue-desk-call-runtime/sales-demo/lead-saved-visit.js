'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./evidence');
const { leadDefaults } = require('./lead-business');
const { createLeadClaims, createDirectLeadClaims } = require('./lead-claims');
const { HEX, ID, hash, requireState } = require('./visit-journal');

// Only the detached data from an approved launch crosses the issuer
// boundary. Neither capability can rewrite what the other one checks.
function freezeEvidence(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freezeEvidence);
  }
  return value;
}

function savedActionKey(projectId, launchKey, action) {
  return hash(JSON.stringify(['lead-action/1', projectId, launchKey, action]));
}

// The operator and the independent journal reader must agree on the exact
// launch and action owners, including across separate cold processes.
function savedVisitKeys(grant, keySecret) {
  const seal = (...parts) => createHmac('sha256', keySecret)
    .update(JSON.stringify(['saved-lead/1', grant, ...parts])).digest('hex');
  const slot = action => savedActionKey(grant.projectId, grant.launchKey, action);
  return { seal, slot, proof: seal('start') };
}

// The independent selection reviewer and the tablet accept the same
// immutable launch shape before either can reserve an action.
function savedLaunchDefaults(grant) {
  const optIn = Object.hasOwn(grant, 'form1');
  exact(grant, ['environment', 'crmEnvironment', 'projectId', 'operator', 'browser', 'predecessor', 'launchKey',
    'issuedAt', 'expiresAt', 'synthetic', 'automationContained', 'schemaVerified', 'serviceChoices', 'saved',
    ...(optIn ? ['form1'] : [])]);
  const { projectId, operator, browser, predecessor, launchKey, issuedAt, expiresAt, saved, serviceChoices } = grant;
  exact(saved, ['target', 'environment', 'eligible', 'unconverted', 'modifiedTime', 'fields']);
  exact(saved.target, ['orgHash', 'module', 'leadId']);
  const target = Object.freeze(saved.target);
  const check = valid => requireState(valid, 409);
  check(grant.environment === 'Development' && grant.crmEnvironment === 'sandbox'
    && grant.synthetic === true && grant.automationContained === true && grant.schemaVerified === true
    && typeof projectId === 'string' && ID.test(projectId)
    && [operator, browser, predecessor, launchKey, target.orgHash].every(value => typeof value === 'string' && HEX.test(value))
    && saved.environment === 'sandbox' && saved.eligible === true && saved.unconverted === true
    && target.module === 'Leads' && typeof target.leadId === 'string' && /^[1-9]\d{9,29}$/.test(target.leadId)
    && typeof saved.modifiedTime === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(saved.modifiedTime)
    && Number.isSafeInteger(issuedAt) && issuedAt > 0 && Date.parse(saved.modifiedTime) <= issuedAt
    && Number.isSafeInteger(expiresAt) && expiresAt > issuedAt && expiresAt - issuedAt <= 30 * 60_000
    && Array.isArray(serviceChoices) && serviceChoices.length > 0 && serviceChoices.length <= 100
    && new Set(serviceChoices).size === serviceChoices.length
    && serviceChoices.every(name => typeof name === 'string' && name.length && name.length <= 120
      && name === name.trim() && !/[,<>\p{C}]/u.test(name)));
  const defaults = leadDefaults(saved.fields);
  check(defaults.companyName && (saved.fields.Services_Handled ?? []).every(name => serviceChoices.includes(name)));
  if (optIn) {
    exact(grant.form1, ['approvalId', 'destinationDigest']);
    check([grant.form1.approvalId, grant.form1.destinationDigest].every(value => typeof value === 'string' && HEX.test(value)));
  }
  return defaults;
}

// CRM owns corrections. The trusted host supplies a separately approved,
// already-saved version and two independent read-only clients. Neither the
// browser nor a write response may select a record or advance its version.
function createSavedLeadVisit(settings, claimTransport) {
  if (settings?.enabled !== true) return undefined;
  const names = ['enabled', 'env', 'binding', 'now', 'launch', 'keySecret', 'authorize', 'read', 'audit', 'claims'];
  const optIn = Object.hasOwn(settings.launch, 'form1');
  if (optIn) names.push('form1');
  exact(settings, names);
  const pins = names.map(name => settings[name]);
  const { env, binding, now, keySecret, authorize, read, audit, claims } = settings;
  const grant = structuredClone(settings.launch);
  const defaults = savedLaunchDefaults(grant);
  const { projectId, operator, browser, predecessor, launchKey, issuedAt, expiresAt, saved } = grant;
  const { target } = saved;
  const check = valid => requireState(valid, 409);
  check(projectId === binding.job.projectId && operator === binding.operatorDigest
    && claims?.enabled === true && claims.projectId === projectId && claims.env === env
    && typeof keySecret === 'string' && keySecret.length >= 32 && keySecret !== claims.keySecret
    && [now, authorize, read, audit].every(fn => typeof fn === 'function') && new Set([authorize, read, audit]).size === 3);
  // The opt-in must be part of the original sealed launch, before Start.
  // Installing an issuer later cannot upgrade a read-only visit.
  const form = optIn ? settings.form1 : {};
  const { accessPage, readApproval, issueOrResume, verifyIssued } = form;
  const formFields = ['enabled', 'accessPage', 'readApproval', 'issueOrResume', 'verifyIssued'];
  let navigate;
  if (optIn) {
    exact(form, formFields);
    check(form.enabled === true && grant.form1.destinationDigest === hash(accessPage)
      && [readApproval, issueOrResume, verifyIssued].every(fn => typeof fn === 'function')
      && new Set([authorize, read, audit, readApproval, issueOrResume, verifyIssued]).size === 6);
    // A direct saved-only operator has no continuation module or issuer.
    const { form1Navigation } = require('./lead-form1-navigation');
    navigate = form1Navigation(accessPage, target);
  }
  const openClaims = binding.target === 'demo_direct_operator' ? createDirectLeadClaims : createLeadClaims;
  const { history: readHistory, reserve } = openClaims(claims, claimTransport);
  // Share the existing action slots, including across worker restarts.
  // A disputed edit or issue can never become a new saved-only launch.
  const { seal, slot, proof } = savedVisitKeys(grant, keySecret);
  const key = slot('visit');
  const io = work => bounded(work, 3500);

  function current(actor, revision = predecessor) {
    actor.signal?.throwIfAborted();
    exact(settings, names);
    const at = now();
    check(names.every((name, index) => settings[name] === pins[index]) && same(settings.launch, grant)
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && binding.job.projectId === projectId && binding.operatorDigest === operator
      && Number.isSafeInteger(at) && at >= issuedAt && at < expiresAt
      && actor.projectId === projectId && actor.operator === operator && actor.browser === browser
      && actor.revision === revision);
  }

  async function approved(actor, revision = predecessor) {
    current(actor, revision);
    check(await io(() => authorize(structuredClone(grant))) === true);
    actor.signal?.throwIfAborted();
    check(await io(() => actor.stillCurrent()) === true);
    current(actor, revision);
  }

  async function history() {
    const [review, confirmed, visit, form1] = await readHistory(slot('review'), slot('confirmed'), key, slot('form1'));
    check(review === null && confirmed === null);
    return { visit, form1 };
  }

  async function verifySaved(actor, revision) {
    current(actor, revision);
    // Capture each read before starting the next. A reused mutable result
    // cannot erase a discrepancy, including edits at the same timestamp.
    check(same(structuredClone(await io(() => read(target))), saved));
    current(actor, revision);
    check(same(structuredClone(await io(() => audit(target))), saved));
  }

  async function verify(actor, claimed = null) {
    await approved(actor);
    check(same(await history(), { visit: claimed, form1: null }));
    await verifySaved(actor, predecessor);
    await approved(actor);
  }

  async function prepare(actor) {
    await verify(actor);
    return Object.freeze({ leadDefaults: defaults, proof, leadUntil: expiresAt });
  }

  async function attach(actor, token, revision, visit) {
    check(token === proof && typeof revision === 'string' && HEX.test(revision)
      && revision !== predecessor && visit.companyName === defaults.companyName);
    await verify(actor);
    const owner = randomUUID();
    const claim = Object.freeze({ key, owner, content: seal('visit', owner, revision, proof) });
    check(await reserve(claim) === 'inserted');
    // A lost reply or withdrawal leaves the slot spent. Recheck after the
    // reservation and before the operator writes the actual visit.
    await verify(actor, claim);
  }

  function active(actor, revision, permission) {
    current(actor, revision);
    exact(form, formFields);
    check(form.enabled === true && form.accessPage === accessPage && form.readApproval === readApproval
      && form.issueOrResume === issueOrResume && form.verifyIssued === verifyIssued
      && revision !== predecessor && HEX.test(revision));
    if (permission) {
      const at = now();
      check(Number.isSafeInteger(at) && permission.issuedAt <= at && at < permission.expiresAt);
    }
  }

  async function continuation(actor, token, startedAt = now()) {
    if (!optIn) {
      check(token === undefined);
      return;
    }
    const { revision } = actor;
    const ref = Object.freeze({ projectId, operator, revision, launchKey, approvalId: grant.form1.approvalId });
    // The second approval is an independent observation, never a boolean
    // supplied by the page. Its window and original claim bind the POST.
    async function verifyAction(claim = null, issued = false) {
      active(actor, revision);
      await approved(actor, revision);
      const { visit, form1 } = await history();
      check(same(form1, claim) && visit && visit.content === seal('visit', visit.owner, revision, proof));
      // Issuing can initialize an intake ID. The original pre-issue CRM
      // readers must never be repinned to a write response.
      if (!issued) await verifySaved(actor, revision);
      active(actor, revision);
      const rows = structuredClone(await io(() => readApproval(ref, claim)));
      check(Array.isArray(rows) && rows.length === 1 && rows[0]);
      const { issuedAt: from, expiresAt: until } = rows[0];
      check(Number.isSafeInteger(from) && Number.isSafeInteger(until)
        && from >= issuedAt && until > from && until <= expiresAt
        && same(rows[0], { purpose: 'assisted_form1', status: 'verified_active', launch: grant, revision,
          visitClaim: visit.content, issuedAt: from, expiresAt: until }));
      // A remote lookup may finish after the original claim has disappeared
      // or changed. Verify both owners again before dispatch and disclosure.
      if (claim) check(same(await history(), { visit, form1: claim }));
      await approved(actor, revision);
      active(actor, revision, rows[0]);
      return { proof: seal('form1', revision, visit.content, from, until), permission: rows[0] };
    }
    const first = await verifyAction();
    if (token === undefined) {
      actor.limitOffer?.(first.permission.expiresAt);
      return first.proof;
    }
    check(token === first.proof);
    const owner = randomUUID();
    const claim = Object.freeze({ key: slot('form1'), owner, content: seal('form1-attempt', owner, token) });
    active(actor, revision, first.permission);
    check(await reserve(claim) === 'inserted');
    const verified = await verifyAction(claim);
    check(verified.proof === token);
    const evidence = freezeEvidence(structuredClone({ permission: verified.permission, claim }));
    async function resolve(capability) {
      const controller = new AbortController();
      // The entire hosted request has 30s. Leave time for final readback
      // and response, even after a slow authentication or claim lookup.
      const at = now();
      const deadline = Math.min(startedAt + 25000, evidence.permission.expiresAt,
        at + (capability === issueOrResume ? 12000 : 6000));
      check(Number.isSafeInteger(startedAt) && at >= startedAt && at < deadline);
      const context = Object.freeze({ ...evidence, signal: controller.signal, deadline });
      try {
        const response = await bounded(() => {
          active(actor, revision, evidence.permission);
          return capability(target, saved.modifiedTime, context);
        }, deadline - at);
        check(now() < deadline);
        // Validate the exact envelope and capture the immutable navigation
        // and status before the issuer can change a mutable response.
        const navigation = navigate(response);
        return { ...navigation, status: response.status };
      } finally {
        controller.abort();
      }
    }
    // An uncertain outcome spends this launch permanently, even on restart.
    const original = await resolve(issueOrResume);
    let attempted = false;
    let released = false;
    return Object.freeze({
      policy: original.policy,
      async assertCurrent() {
        check(!attempted);
        attempted = true;
        // A resume has no CRM write. Both saved readers must still agree.
        // For new issues only the issuer can validate the initialized Journey.
        const final = await verifyAction(claim, original.status === 'issued');
        check(final.proof === token && same(final.permission, evidence.permission));
        check(same(await resolve(verifyIssued), original));
        check(await io(() => actor.stillCurrent()) === true);
        active(actor, revision, evidence.permission);
        // A withdrawal can land while the tablet refreshes the visit.
        // Observe Stop, the exact action owner and the decision together last.
        check(same(await io(() => readApproval(ref, claim)), [evidence.permission]));
        active(actor, revision, evidence.permission);
        check(now() < startedAt + 25000);
        released = true;
      },
      get html() {
        check(released);
        active(actor, revision, evidence.permission);
        return original.html;
      },
    });
  }

  // Observe a late withdrawal and a competing Start together after the
  // last tablet journal read. No CRM query is needed at this boundary.
  async function assertIdle(actor) {
    current(actor);
    check(await io(() => authorize(structuredClone(grant))) === true);
    current(actor);
  }

  return Object.freeze({ review: prepare, resume: prepare, attach, continuation, assertIdle, confirm() { check(false); } });
}

module.exports = { createSavedLeadVisit, savedLaunchDefaults, savedVisitKeys, savedActionKey };
