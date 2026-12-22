'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { exact, checkRuntime } = require('./development-job/job-identity');
const { loadPrivateSource } = require('./development-private-source');
const { callbackHost, callbackReader, invocationAdmin, pinAdmin } = require('./development-invocation');
const { bindDirectReaders } = require('./direct-readers');
const { developmentSdkReady } = require('./catalyst-insert');
const { insertEffectOnce } = require('./catalyst-effect-insert');
const { createAliasEffects, TABLE } = require('./catalyst-effects');
const { createArrival } = require('./alias-arrival');
const { check } = require('./ledger');
const { deliveryVisit } = require('../direct-voice/visit');
const { createVisitReceiver } = require('../direct-voice/visit-context');
const { json } = require('../functions/revenue_desk_call_gateway/lib/http');

function enabled() {
  check(process.env.SYLVARA_DIRECT_ARRIVAL === 'enabled'
    && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && !process.env.DEBUG && (!process.env.ZC_LOG_LVL || process.env.ZC_LOG_LVL === 'NONE')
    && developmentSdkReady() === true);
}

// The signed event cannot choose a visit, recipient, source or SDK client.
function selection(input, binding) {
  exact(input, ['origin', 'sourceRevision', 'release', 'source', 'selected', 'selector', 'review', 'keySecret',
    'timeoutMs', 'reader', 'effectAuditor', 'enrollmentAuditor', 'readApproval', 'readConfirmation',
    'mailFrom', 'qaMailbox', 'qualification', 'separateKeys']);
  const { origin, sourceRevision, selector, review, source, selected, keySecret, timeoutMs, readApproval,
    readConfirmation, mailFrom, qaMailbox, qualification, separateKeys } = input;
  check(Object.isFrozen(input) && origin === binding.origin && sourceRevision === binding.sourceRevision
    && selector.projectId === binding.projectId && qualification.binding.projectId === binding.projectId
    && qualification.binding.origin === origin && Object.isFrozen(qualification) && Object.isFrozen(qualification.binding)
    && [readApproval, readConfirmation, qualification.readCandidate].every(fn =>
      typeof fn === 'function' && fn !== globalThis.fetch)
    && new Set([readApproval, readConfirmation, qualification.readCandidate]).size === 3
    && Array.isArray(separateKeys) && Object.isFrozen(separateKeys)
    && separateKeys.every(key => Buffer.isBuffer(key) && key.length >= 32));
  const snapshot = structuredClone({ source, selected, selector, review });
  const approved = { ...snapshot, origin, enabled: true, mode: 'alias', keySecret, timeoutMs,
    readApproval, readConfirmation, mailFrom, qaMailbox };
  const visit = deliveryVisit(approved);
  check(visit.release === input.release);
  return { approved, route: visit.plan.route, checkSelection() {
    check(same(snapshot, { source, selected, selector, review }));
  } };
}

async function observe(req) {
  const path = req.url;
  check(req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(path));
  checkRuntime(process.versions.node);
  enabled();
  const { binding, host } = loadPrivateSource('demo_direct_arrival');
  const { origin, projectId } = binding;
  const invocation = callbackHost(req, origin, projectId);
  const input = host.resolveDirectArrival();
  const { approved, route, checkSelection } = selection(input, binding);
  const { reader, effectAuditor, enrollmentAuditor, keySecret, timeoutMs, qualification, separateKeys } = input;
  let confirmResponse;
  const handler = createArrival({ origin, projectId, env: process.env, timeoutMs, open(request, signal) {
    const headers = [...request.rawHeaders];
    const sdk = require('zcatalyst-sdk-node');
    const app = invocationAdmin(invocation, projectId, sdk.initialize.bind(sdk));
    const confirmHost = callbackReader(request, origin, projectId, invocation, app);
    const checkWriter = pinAdmin(app, projectId, 'datastore', app.config.environment);
    const clients = [reader, effectAuditor, enrollmentAuditor, app];
    check(new Set(clients).size === 4 && new Set(clients.map(client => client.credential)).size === 4);
    const reads = bindDirectReaders({ projectId, reader, effectAuditor, enrollmentAuditor }, () => {
      enabled();
      check(request === req && req.url === path && confirmHost(req) === app && same(req.rawHeaders, headers));
      checkWriter();
      checkSelection();
    });
    function now() {
      signal.throwIfAborted();
      reads.current();
      return Date.now();
    }
    const effects = createAliasEffects({ environment: 'development', table: TABLE, keySecret, timeoutMs,
      writer: Object.freeze({ projectId, app }), auditor: reads.effectAuditor }, (writer, row, beforeWrite, confirmAlias) => {
      check(row.KIND === 'alias_arrival' && writer.app === app && typeof confirmAlias === 'function');
      return insertEffectOnce(writer, row, () => {
        now();
        return beforeWrite();
      }, confirmAlias);
    });
    const authenticateArrival = Object.freeze({ qualification, auditor: reads.enrollmentAuditor, separateKeys });
    const receiver = createVisitReceiver({ ...approved, reader: reads.reader, effects, authenticateArrival, now });
    check(receiver.release === input.release);
    return async (raw, rawHeaders) => {
      now();
      const at = await receiver.receive(raw, rawHeaders, signal);
      const end = now();
      check(Number.isSafeInteger(at) && at >= route.opensAt && at <= end && end < route.expiresAt);
      confirmResponse = reads.current;
    };
  } });
  // createArrival closes its stream deadline before returning. Hold the
  // acknowledgement until the invocation and all identities still agree.
  const result = { setHeader() {}, end() {} };
  await handler(req, result);
  check(result.statusCode === 200);
  return () => {
    confirmResponse();
    check(Date.now() < route.expiresAt);
  };
}

module.exports = async function receive(req, res) {
  let accepted = false;
  try {
    const confirm = await observe(req);
    confirm();
    accepted = true;
  } catch { /* An unconfirmed write requires independent readback. Never retry or echo a payload. */ }
  json(res, accepted ? 200 : 409, { accepted });
};
