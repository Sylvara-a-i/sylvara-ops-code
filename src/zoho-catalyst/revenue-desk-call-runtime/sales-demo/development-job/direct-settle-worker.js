'use strict';

const { createDirectSettlementIdentity } = require('./terminal-identity');
const { exact, checkRuntime } = require('./job-identity');
const { loadPrivateSource } = require('../development-private-source');
const { invocationAdmin, pinAdmin } = require('../development-invocation');
const { visitAttempts } = require('../development-visit-attempt');
const { bindDirectReaders } = require('../direct-readers');
const { createCatalystEffects, TABLE } = require('../catalyst-effects');
const { check } = require('../ledger');
const { deliveryVisit } = require('../../direct-voice/visit');
const { createVisitSender } = require('../../direct-voice/visit-context');
const { prepareSettlement } = require('../../direct-voice/terminal-job');

function enabled(probe) {
  const { SYLVARA_DIRECT_SETTLE: delivery, SYLVARA_DIRECT_PROBE: qualification } = process.env;
  check(process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && (probe ? qualification === 'enabled' && delivery === undefined
      : delivery === 'enabled' && qualification === undefined));
}

// The reviewed module selects one approved visit. No scheduler parameters,
// SDK context, phone data or untrusted request are passed to its resolver.
function settings(target, probe) {
  enabled(probe);
  checkRuntime(process.versions.node);
  const { binding, host } = loadPrivateSource(target);
  const input = probe ? host.resolveProbe() : host.resolveSettlement();
  exact(input, ['origin', 'sourceRevision', 'job', 'release', 'accountSid', 'callReader',
    'source', 'selected', 'selector', 'review', 'keySecret', 'timeoutMs', 'reader', 'effectAuditor',
    'readApproval', 'readConfirmation', ...(probe ? [] : ['mail'])]);
  const { selector, job, release, callReader, mail, keySecret, timeoutMs, readApproval, readConfirmation } = input;
  exact(callReader, ['keySid', 'secret']);
  check(Object.isFrozen(input) && Object.isFrozen(job) && Object.isFrozen(callReader)
    && input.origin === binding.origin && input.sourceRevision === binding.sourceRevision
    && selector.projectId === binding.projectId && job.projectId === binding.projectId
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && keySecret !== callReader.secret && readApproval !== readConfirmation
    && [readApproval, readConfirmation].every(fn => typeof fn === 'function' && fn !== globalThis.fetch));
  const snapshot = structuredClone({ source: input.source, selected: input.selected, selector, review: input.review });
  const approved = { ...snapshot, keySecret, mode: probe ? 'qualification' : 'alias',
    timeoutMs, readApproval, readConfirmation };
  const visit = deliveryVisit(approved);
  const { opensAt, expiresAt, visitKey } = visit.plan.route;
  check(visit.release === release && job.opensAt === opensAt && job.expiresAt === expiresAt);
  if (!probe) check(Object.isFrozen(mail) && mail.visitKey === visitKey && mail.projectId === binding.projectId
    && mail.opensAt === opensAt && mail.expiresAt === expiresAt);
  return { input, approved, visit };
}

async function settle(job, context, consume, target, probe) {
  const { input, approved, visit } = settings(target, probe);
  const { job: binding, reader, effectAuditor, keySecret, timeoutMs, release, accountSid, callReader, mail } = input;
  const { projectId, revision, visitKey } = visit.selection;
  const sdk = require('zcatalyst-sdk-node');
  const initialize = sdk.initialize.bind(sdk);
  let invocation, scheduler;
  const worker = createDirectSettlementIdentity({ job, context, binding,
    initialize(headers) {
      invocation = headers;
      scheduler = invocationAdmin(headers, projectId, initialize);
      return scheduler;
    },
    // Wait for the independent scheduler record to name this exact Job.
    confirmVisit: () => consume(revision, visitKey, binding.expiresAt, Date.now()),
  });

  const writer = invocationAdmin(invocation, projectId, initialize);
  // Qualification has no connection client, approval or outbound transport.
  const sender = probe ? undefined : invocationAdmin(invocation, projectId, initialize);
  const clients = [scheduler, writer, reader, effectAuditor];
  if (sender) clients.push(sender);
  check(new Set(clients).size === clients.length
    && new Set(clients.map(client => client.credential)).size === clients.length);
  // The SDK preserves the invocation's environment spelling. Pin the
  // exact value selected by the already verified scheduler client.
  const { environment } = scheduler.config;
  const checkWriter = pinAdmin(writer, projectId, 'datastore', environment);
  const checkSender = sender && pinAdmin(sender, projectId, 'connections', environment);
  const reads = bindDirectReaders({ projectId, reader, effectAuditor }, () => {
    enabled(probe);
    worker.verify();
    checkWriter();
    checkSender?.();
  });
  // Both transports invoke the same synchronous guard up to the actual
  // insert or outbound POST. Do not cache an earlier positive decision.
  const now = () => { reads.current(); return Date.now(); };
  const effects = createCatalystEffects({ environment: 'development', table: TABLE, keySecret, timeoutMs,
    writer: Object.freeze({ projectId, app: writer }), auditor: reads.effectAuditor }, undefined, reads.current);
  const assignment = { ...approved, effects, reader: reads.reader, now };
  const notification = sender && createVisitSender({ ...assignment, enabled: true, mailFrom: mail.mailFrom,
    qaMailbox: mail.qaMailbox, submit: Object.freeze({ app: sender, approval: mail }) });
  const run = prepareSettlement({ accountSid, assignment, binding, release }, callReader, notification);
  await run(worker);
  reads.current();
}

// Each build selects exactly one host. Both share the same scheduler
// contract and one-shot reservation. No Job parameter selects the mode.
module.exports = function bind(target) {
  const probe = target === 'demo_direct_probe';
  check(probe || target === 'demo_direct_settle');
  const begin = visitAttempts();
  return async function run(job, context) {
    try {
      enabled(probe);
      check(arguments.length === 2);
      await settle(job, context, begin(job), target, probe);
    } catch {
      // Keep provider data out of Job logs. Reconcile the original attempt.
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
};
