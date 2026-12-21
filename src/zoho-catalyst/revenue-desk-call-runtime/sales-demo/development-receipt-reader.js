'use strict';

const { check, withReceiptView } = require('./ledger');
const { exact, preparePlan, restorePlan, selectLinkedPlan, verifyPair } = require('./evidence');
const { createDemoMailEnvelope } = require('../launch-catch-handoff');
const { createTelnyxRuntime } = require('./telnyx-runtime');
const { callbackUrls } = require('./telnyx-callbacks');
const { bindReceiptReadback } = require('./telnyx-route');
const { bindInventory } = require('./development-telnyx-inventory');
const { developmentSdkReady } = require('./catalyst-insert');
const { createZohoMailAdapter } = require('./zoho-mail');
const { refreshReceipt } = require('./notifications');
const { current } = require('./development-operator');
const { findLink, selectedVisit } = require('./tablet-binding');
const { createAliasVerifier } = require('./alias-challenge');
const { isAliasEffects } = require('./catalyst-effects');

function requireAliasMail(mail) {
  const fields = ['enabled', 'aliasOnly', 'readerOnly', 'environment', 'dataCenter',
    'projectId', 'orgId', 'mailFrom', 'qaMailbox'];
  exact(mail, fields);
  check(Reflect.ownKeys(mail).length === fields.length && mail.enabled === true
    && mail.aliasOnly === true && mail.readerOnly === true);
}

// Keep reservation, proof and encrypted checkpoint writes tied to the
// verified request. No assignment, command, send or human action is exposed.
function receiptEffects(store, signal, active, checkInbox, aliasOnly) {
  let call, admittedOperation, operation;
  const read = method => async (...args) => {
    active();
    const value = await method(...args);
    active();
    return value;
  };
  const reads = {
    projectId: store.projectId,
    readProgress: read(store.readProgress),
    readProgressBatch: read(store.readProgressBatch),
    verifyNotification: read(store.verifyNotification),
    async readAnsweredCall(key) {
      check(!call || call === key);
      const result = await read(store.readAnsweredCall)(key);
      call = key;
      return result;
    },
    async verify(kind, key, binding, report, evidence) {
      const result = await read(store.verify)(kind, key, binding, report, evidence);
      if (kind === 'admission') {
        check(call && evidence.callKey === call && (!admittedOperation || admittedOperation === evidence.operationKey));
        admittedOperation = evidence.operationKey;
      }
      if (kind === 'request') {
        check(admittedOperation === key && (!operation || operation === key));
        operation = key;
      }
      return result;
    },
    // Only the original verified admission can explain a pending hangup.
    // A display check cannot inspect other calls or acquire a dispatch claim.
    requireUnclaimedRequest(key, callKey) {
      check(call && callKey === call && admittedOperation === key && !operation && !checkInbox);
      return read(store.requireUnclaimedRequest)(key, call, active);
    },
  };
  // Even the receiver's replay is read-only. The arrival write remains
  // outside the runtime and follows verification of the signed event.
  if (aliasOnly) return Object.freeze({ ...reads, async readAliasArrival(row, winner, parent) {
    check(!checkInbox && operation && row.operationKey === operation && row.callKey === call && parent === signal);
    return read(store.readAliasArrival)(row, winner, signal);
  } });
  return Object.freeze({
    ...reads,
    readInboxClosed: read(store.readInboxClosed),
    reserveInboxCheck(row, winner, now, parent) {
      active();
      check(checkInbox && operation && row.operationKey === operation && row.callKey === call && parent === signal);
      return store.reserveInboxCheck(row, winner, now, signal);
    },
    commit(kind, key, digest, report, evidence, readOnly, parent) {
      active();
      check(checkInbox && operation && key === operation && kind === 'inbox' && report === null && evidence === null
        && readOnly === false && parent === signal);
      return store.commit('inbox', operation, digest, null, null, false, signal);
    },
    recordProgress(entry, parent) {
      active();
      exact(entry, ['callKey', 'stage', 'content']);
      check(checkInbox && operation && entry.callKey === call && entry.stage === 'mail_inbox' && parent === signal);
      return store.recordProgress(entry, signal);
    },
  });
}

// Private host composition only. Supply the returned function as readResult
// to the authenticated operator. Never load these dependencies from an HTTP
// request or install the telephone listener in the operator.
function createReader(settings, readCandidate, ready = developmentSdkReady, aliasVerifier) {
  if (settings?.enabled !== true) return undefined;
  const listener = readCandidate !== undefined;
  exact(settings, ['enabled', 'env', 'binding', 'now', 'timeoutMs', 'keySecret', 'eventSecret', 'plans',
    'readConfirmation', 'mail', 'telnyx']);
  const { env, binding, now, timeoutMs, keySecret, eventSecret, readConfirmation, mail, telnyx } = settings;
  const { origin, operatorDigest: operator, job: { projectId } } = binding;
  const urls = callbackUrls(origin);
  check(urls.catalyst && typeof operator === 'string' && /^[a-f0-9]{64}$/.test(operator)
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && typeof now === 'function' && typeof readConfirmation === 'function'
    // Replay uses the original producer timeout. The operator separately
    // aborts all outstanding work when the display deadline is reached.
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && [keySecret, eventSecret].every(k => typeof k === 'string' && k.length >= 32) && keySecret !== eventSecret);
  const managed = Object.hasOwn(telnyx, 'readback');
  exact(telnyx, ['assistantId', 'assistantVersionId', 'connectionId', 'model', 'noticeMediaName',
    'noticeVersion', 'templateRevision', managed ? 'readback' : 'readRoute', 'readConsent', 'callIndex', 'effects', 'tablet']);
  const { tablet, effects, assistantId, assistantVersionId, connectionId, model, noticeMediaName,
    noticeVersion, templateRevision } = telnyx;
  const release = { assistantId, assistantVersionId, connectionId, model, noticeMediaName, noticeVersion, templateRevision };
  exact(tablet, ['auditor', 'readApproval']);
  // Pin the connection before accepting a webhook. A receiver has its own
  // approval purpose, never an inbox grant or the display's authority.
  if (managed) check(mail.aliasOnly === true);
  const selected = managed && Object.hasOwn(telnyx.readback, 'grant');
  const selector = selected ? telnyx.readback.selector : undefined;
  const inventory = selected ? bindInventory(settings, selector,
    listener ? 'development_alias_v04' : 'development_receipt_v04', ready, requireTarget,
    [readConfirmation, telnyx.readConsent, telnyx.callIndex.readEvidence, ...(listener ? [readCandidate] : [])]) : null;
  if (selected) check(selector.projectId === projectId && selector.operator === operator);
  const target = selected ? { ...settings, telnyx: { ...telnyx, readback: inventory.readback } } : settings;
  const account = managed ? bindReceiptReadback(target, readCandidate) : null;
  const { readRoute, readConsent, callIndex } = account ?? telnyx;
  exact(callIndex, ['key', 'get', 'readEvidence']);
  const { auditor, readApproval } = tablet;
  const { get, readEvidence } = callIndex;
  check([readRoute, readConsent, readApproval, get, readEvidence].every(fn => typeof fn === 'function')
    && get !== readEvidence && Buffer.isBuffer(callIndex.key) && callIndex.key.length === 32
    && Object.isFrozen(effects) && effects.projectId === projectId);
  const indexKey = Buffer.from(callIndex.key);
  const sdkConfig = auditor.config;
  const { qaMailbox, mailFrom, audit, inboxAccountId, inboxFolderId, orgId } = mail;
  const aliasOnly = mail.aliasOnly === true;
  if (aliasOnly) check(isAliasEffects(effects, listener) && typeof orgId === 'string'
    && /^[1-9]\d{0,29}$/.test(orgId) && mailFrom.toLowerCase() !== qaMailbox.toLowerCase());
  else check(!listener && mail.aliasOnly === undefined
    && ['readAnsweredCall', 'readProgress', 'readProgressBatch', 'verify', 'verifyNotification', 'requireUnclaimedRequest',
      'reserveInboxCheck', 'readInboxClosed', 'commit', 'recordProgress'].every(name => typeof effects[name] === 'function'));
  function requireTarget() {
    inventory?.current();
    account?.current();
    if (aliasOnly) {
      check(settings.telnyx === telnyx && telnyx.effects === effects);
      requireAliasMail(mail);
    }
    check(settings.enabled === true && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override' && binding.origin === origin
      && binding.job.projectId === projectId && binding.operatorDigest === operator
      && Object.isFrozen(sdkConfig) && auditor.config === sdkConfig
      && sdkConfig.projectId === projectId && sdkConfig.environment?.toLowerCase() === 'development'
      && settings.mail === mail && mail.enabled === true && mail.readerOnly === true
      && mail.aliasOnly === (aliasOnly ? true : undefined)
      && mail.projectId === projectId && mail.orgId === orgId && mail.environment === 'Development'
      && mail.dataCenter === 'US' && mail.audit === audit && mail.outbound === undefined
      && mail.inboxAccountId === inboxAccountId && mail.inboxFolderId === inboxFolderId
      && mail.qaMailbox === qaMailbox && mail.mailFrom === mailFrom);
  }
  requireTarget();
  const inbox = aliasOnly ? null : createZohoMailAdapter({ ...mail, keySecret, now, timeoutMs });
  if (!aliasOnly) check(inbox.mailReaderOnly === true && inbox.mailProjectId === projectId && inbox.submit === undefined);
  const plans = settings.plans.map(source => preparePlan(structuredClone(source), keySecret));
  check(plans.length && new Set(plans.map(p => p.route.authorizationId)).size === plans.length
    && new Set(plans.map(p => p.route.journeyId)).size === plans.length
    && new Set(plans.map(p => p.route.visitKey)).size === plans.length);
  for (const { route } of plans) {
    check(route.inboundWebhookUrl === urls.event);
    createDemoMailEnvelope({ keySecret, qaMailbox, mailFrom, binding: route.binding }, route.visitKey);
  }

  async function readResult(scope, link, signal, checkInbox = false, recordArrival) {
    check((listener ? typeof recordArrival === 'function' : recordArrival === undefined)
      && typeof checkInbox === 'boolean' && !(aliasOnly && checkInbox) && signal instanceof AbortSignal
      && scope.projectId === projectId && scope.operator === operator);
    if (selected) check(scope.revision === selector.revision && link.visitKey === selector.visitKey);
    const { route } = selectLinkedPlan(plans, keySecret, scope.visit, link.visitKey);
    check(route.expiresAt <= scope.visit.expiresAt);
    // Keep each page's shortest observed permission local to this replay.
    // A subsequent visit or permission renewal cannot extend an old display.
    let visibleUntil = Math.min(route.expiresAt, account?.expiresAt ?? route.expiresAt);
    function checkAccess() {
      signal.throwIfAborted();
      requireTarget();
      const at = now();
      check(at >= route.opensAt && at < visibleUntil);
    }
    const active = () => {
      checkAccess();
      if (listener) aliasVerifier.active(signal);
      // Verify the original grant before reserving a scarce check as well
      // as before each folder or message read.
      inbox?.verifyInbox();
    };
    active();
    const guarded = fn => (ref, local) => {
      active();
      return fn(ref, local ? AbortSignal.any([signal, local]) : signal);
    };
    const inspectRoute = guarded(readRoute);
    let confirmGrant;
    async function authorizedRoute(ref, local) {
      const rows = await inspectRoute(ref, local);
      if (account && rows.length === 1) {
        const { result, approvalUntil, recheckApproval } = rows[0];
        visibleUntil = Math.min(visibleUntil, approvalUntil);
        confirmGrant ??= recheckApproval;
        active();
        return [result];
      }
      return rows;
    }
    async function recheckGrant() {
      active();
      if (account) {
        check(typeof confirmGrant === 'function');
        await confirmGrant(signal);
        active();
      }
    }
    // recordAliasArrival calls this guard before insert and after storage
    // readback. Verify the original grant, then recheck the visit in case
    // Stop was pressed during that lookup. Keep each match request-local.
    const onAlias = listener ? (row, hangupAt, expiresAt, confirmVisit) =>
      recordArrival(row, hangupAt, Math.min(expiresAt, visibleUntil), async () => {
        await recheckGrant();
        await confirmVisit();
        active();
      }) : undefined;
    const config = { mode: 'development_receipt_v04', now, timeoutMs, keySecret, eventSecret,
      readConfirmation: guarded(readConfirmation), qaMailbox, mailFrom, mailReaderOnly: true,
      mailProjectId: projectId, mailAliasOnly: aliasOnly, onAlias,
      readInbox: checkInbox ? (subject, context) => inbox.readInbox(subject, context, checkAccess) : undefined,
      telnyx: { ...release, readRoute: authorizedRoute, readConsent: guarded(readConsent),
        tablet: { auditor, operator, projectId, readApproval: guarded(readApproval),
          ...(selected ? { selector, signal, requireAccess: active } : {}) },
        effects: receiptEffects(effects, signal, active, checkInbox, aliasOnly),
        callIndex: { key: indexKey, readEvidence: guarded(readEvidence), get(input) {
          active();
          check(input.method === 'GET');
          return get({ ...input, signal: AbortSignal.any([signal, input.signal]) });
        } } } };
    return withReceiptView(now, verifyPair.bind(null, keySecret), async ledger => {
      // Even during replay, this display is restricted to current plans.
      const restore = row => restorePlan(ledger, plans, keySecret, row);
      const reader = createTelnyxRuntime({ config, ledger, plans, restore,
        refreshReceipt: (...args) => refreshReceipt(config, ledger, ...args) });
      const result = await reader.tablet.readResult(scope, link, signal, checkInbox);
      // A withdrawal during replay must suppress the result even if the
      // connection still works. Compare the original grant, never renew it.
      await recheckGrant();
      if (!account) return result;
      return Object.freeze({ ...result, linkedUntil: Math.min(result.linkedUntil, visibleUntil) });
    });
  }
  // The operator must still read the assignment and visit after replay.
  // Allow it to recheck access after those awaits, without exposing a client.
  // The final visit read can outlast an alias permission even when the
  // telephone evidence came from injected readers.
  if (aliasOnly) readResult.requireCurrent = requireTarget;
  return Object.freeze(readResult);
}

function createDevelopmentReceiptReader(settings, ready) {
  return createReader(settings, undefined, ready);
}

// Separate from the operator. A signed event can only corroborate the
// already linked, active request after the full read-only replay succeeds.
function createDevelopmentAliasReceiver(settings, qualification, ready) {
  if (settings?.enabled !== true) return undefined;
  const { binding, mail, telnyx, now, timeoutMs } = settings;
  const { operatorDigest: operator, job: { projectId } } = binding;
  const { mailFrom: from, qaMailbox: to } = mail;
  const { effects, tablet: { auditor } } = telnyx;
  const selector = telnyx.readback?.grant && telnyx.readback.selector;
  requireAliasMail(mail);
  check(isAliasEffects(effects, true) && effects.projectId === projectId);
  const { origin } = binding;
  const verifier = createAliasVerifier({ qualification, auditor, projectId, origin, mailFrom: from,
    qaMailbox: to, now, separateKeys: [settings.keySecret, settings.eventSecret, telnyx.callIndex.key].map(k => Buffer.from(k)) });
  const read = createReader(settings, qualification.readCandidate, ready, verifier);
  function active(signal) {
    verifier.active(signal);
    read.requireCurrent?.();
    check(settings.enabled === true && settings.telnyx === telnyx && telnyx.effects === effects
      && telnyx.tablet.auditor === auditor && binding === settings.binding && binding.job.projectId === projectId
      && binding.origin === origin && binding.operatorDigest === operator && settings.now === now
      && settings.mail === mail && mail.mailFrom === from && mail.qaMailbox === to);
    requireAliasMail(mail);
  }
  return async function receive(raw, rawHeaders, signal) {
    active(signal);
    const match = await verifier.authenticate(raw, rawHeaders, signal);
    active(signal);
    let recorded = false;
    const recordArrival = async (row, hangupAt, expiresAt, confirmVisit) => {
      const { observedAt } = match({ claimed: row.claimed, operationKey: row.operationKey, expiresAt });
      // SDK authentication can finish after the visit, approval or Mail window.
      // Recheck local authority at first body pull without another provider read.
      let previous = observedAt;
      function requireCurrent() {
        active(signal);
        const at = now();
        check(observedAt >= hangupAt && Number.isSafeInteger(at) && at >= previous && at < expiresAt
          && at - row.claimed <= 60000);
        previous = at;
      }
      const confirm = async () => {
        await confirmVisit();
        requireCurrent();
      };
      const winner = await effects.verifyNotification(row);
      check(await effects.recordAliasArrival(row, winner, observedAt, signal, confirm, requireCurrent) === observedAt);
      recorded = true;
    };
    let scope, link;
    if (selector) {
      ({ scope, link } = await selectedVisit(auditor, selector, now, timeoutMs, signal, () => active(signal)));
    } else {
      const head = await current(auditor, operator, now);
      check(head.visit);
      scope = { projectId, operator, revision: head.revision, visit: head.visit };
      link = await findLink(auditor, scope, timeoutMs);
      check(link);
    }
    active(signal);
    const result = await read(scope, link, signal, false, recordArrival);
    check(result.delivery?.aliasOnly && recorded);
    active(signal);
  };
}

module.exports = { createDevelopmentReceiptReader, createDevelopmentAliasReceiver };
