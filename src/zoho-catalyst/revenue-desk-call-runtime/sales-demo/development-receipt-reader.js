'use strict';

const { check, withReceiptView } = require('./ledger');
const { exact, preparePlan, restorePlan, selectLinkedPlan, verifyPair } = require('./evidence');
const { createDemoMailEnvelope } = require('../launch-catch-handoff');
const { createTelnyxRuntime } = require('./telnyx-runtime');
const { callbackUrls } = require('./telnyx-callbacks');
const { createZohoMailAdapter } = require('./zoho-mail');
const { refreshReceipt } = require('./notifications');

// Keep reservation, proof and encrypted checkpoint writes tied to the
// verified request. No assignment, command, send or human action is exposed.
function receiptEffects(store, signal, active, checkInbox) {
  let call, operation;
  const read = method => async (...args) => {
    active();
    const value = await method(...args);
    active();
    return value;
  };
  return Object.freeze({
    projectId: store.projectId,
    readProgress: read(store.readProgress),
    readProgressBatch: read(store.readProgressBatch),
    verifyNotification: read(store.verifyNotification),
    readInboxClosed: read(store.readInboxClosed),
    async readAnsweredCall(key) {
      check(!call || call === key);
      const result = await read(store.readAnsweredCall)(key);
      call = key;
      return result;
    },
    async verify(kind, key, ...facts) {
      const result = await read(store.verify)(kind, key, ...facts);
      if (kind === 'request') {
        check(call && (!operation || operation === key));
        operation = key;
      }
      return result;
    },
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
function createDevelopmentReceiptReader(settings) {
  if (settings?.enabled !== true) return undefined;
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
  exact(telnyx, ['assistantId', 'assistantVersionId', 'connectionId', 'model', 'noticeMediaName',
    'noticeVersion', 'templateRevision', 'readRoute', 'readConsent', 'callIndex', 'effects', 'tablet']);
  const { tablet, effects, callIndex, readRoute, readConsent, ...release } = telnyx;
  exact(tablet, ['auditor', 'readApproval']);
  exact(callIndex, ['key', 'get', 'readEvidence']);
  const { auditor, readApproval } = tablet;
  const { get, readEvidence } = callIndex;
  check([readRoute, readConsent, readApproval, get, readEvidence].every(fn => typeof fn === 'function')
    && get !== readEvidence && Buffer.isBuffer(callIndex.key) && callIndex.key.length === 32
    && Object.isFrozen(effects) && effects.projectId === projectId
    && ['readAnsweredCall', 'readProgress', 'readProgressBatch', 'verify', 'verifyNotification',
      'reserveInboxCheck', 'readInboxClosed', 'commit', 'recordProgress'].every(name => typeof effects[name] === 'function'));
  const indexKey = Buffer.from(callIndex.key);
  const sdkConfig = auditor.config;
  const { qaMailbox, mailFrom, audit, inboxAccountId, inboxFolderId, orgId } = mail;
  function requireTarget() {
    check(settings.enabled === true && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override' && binding.origin === origin
      && binding.job.projectId === projectId && binding.operatorDigest === operator
      && Object.isFrozen(sdkConfig) && auditor.config === sdkConfig
      && sdkConfig.projectId === projectId && sdkConfig.environment?.toLowerCase() === 'development'
      && settings.mail === mail && mail.enabled === true && mail.readerOnly === true
      && mail.projectId === projectId && mail.orgId === orgId && mail.environment === 'Development'
      && mail.dataCenter === 'US' && mail.audit === audit && mail.outbound === undefined
      && mail.inboxAccountId === inboxAccountId && mail.inboxFolderId === inboxFolderId
      && mail.qaMailbox === qaMailbox && mail.mailFrom === mailFrom);
  }
  requireTarget();
  const inbox = createZohoMailAdapter({ ...mail, keySecret, now, timeoutMs });
  check(inbox.mailReaderOnly === true && inbox.mailProjectId === projectId && inbox.submit === undefined);
  const plans = settings.plans.map(source => preparePlan(structuredClone(source), keySecret));
  check(plans.length && new Set(plans.map(p => p.route.authorizationId)).size === plans.length
    && new Set(plans.map(p => p.route.journeyId)).size === plans.length
    && new Set(plans.map(p => p.route.visitKey)).size === plans.length);
  for (const { route } of plans) {
    check(route.inboundWebhookUrl === urls.event);
    createDemoMailEnvelope({ keySecret, qaMailbox, mailFrom, binding: route.binding }, route.visitKey);
  }

  return async function readResult(scope, link, signal, checkInbox = false) {
    check(typeof checkInbox === 'boolean' && signal instanceof AbortSignal
      && scope.projectId === projectId && scope.operator === operator);
    const { route } = selectLinkedPlan(plans, keySecret, scope.visit, link.visitKey);
    check(route.expiresAt <= scope.visit.expiresAt);
    function checkAccess() {
      signal.throwIfAborted();
      requireTarget();
      const at = now();
      check(at >= route.opensAt && at < route.expiresAt);
    }
    const active = () => {
      checkAccess();
      // Verify the original grant before reserving a scarce check as well
      // as before each folder or message read.
      inbox.verifyInbox();
    };
    active();
    const guarded = fn => (ref, local) => {
      active();
      return fn(ref, local ? AbortSignal.any([signal, local]) : signal);
    };
    const config = { mode: 'development_receipt_v04', now, timeoutMs, keySecret, eventSecret,
      readConfirmation: guarded(readConfirmation), qaMailbox, mailFrom, mailReaderOnly: true,
      mailProjectId: projectId,
      readInbox: checkInbox ? (subject, context) => inbox.readInbox(subject, context, checkAccess) : undefined,
      telnyx: { ...release, readRoute: guarded(readRoute), readConsent: guarded(readConsent),
        tablet: { auditor, operator, projectId, readApproval: guarded(readApproval) },
        effects: receiptEffects(effects, signal, active, checkInbox),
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
      active();
      return result;
    });
  };
}

module.exports = { createDevelopmentReceiptReader };
