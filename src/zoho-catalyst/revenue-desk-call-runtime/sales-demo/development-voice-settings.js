'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');
const { developmentSdkReady } = require('./catalyst-insert');
const { HEX, ID, TTL } = require('./visit-journal');
const { visitAttempts } = require('./development-visit-attempt');

// Match the two prestarted workers in development-terminal-handoff. The
// shorter live deadline is checked again by each Job and at dispatch.
const POLLING_MS = 599 * 500;
const RESERVE_MS = 15_000;
const labels = ['projectId', 'poolId', 'functionId', 'jobName', 'opensAt', 'expiresAt'];

function frozen(value, keys) {
  check(value && !types.isProxy(value) && Object.isFrozen(value)
    && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function checkReaders({ auditor, permit, writer, mail, telnyx }) {
  const readers = [auditor, permit.auditor, telnyx.tablet.auditor];
  const clients = [...readers, writer.app, mail.app, telnyx.commands.app, telnyx.readback.grant.app];
  const credentials = clients.map(app => app.credential).filter(v => v !== undefined);
  check(new Set(clients).size === clients.length && new Set(credentials).size === credentials.length
    && clients.every(({ config }) => Object.isFrozen(config) && config.projectId === writer.projectId
      && config.environment?.toLowerCase() === 'development'));
  for (const reader of readers) {
    const { credential } = reader;
    // A restricted query facade may lack an SDK credential. The signed
    // permit reader always requires its own strict user identity.
    if (reader === permit.auditor || credential !== undefined) check(credential?.strictScope === true
      && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user');
  }
}

// The reviewed host supplies private capabilities only. No argument, SDK
// context, job parameter or request is forwarded into its resolver.
function voiceSettings(target) {
  const env = process.env;
  const now = Date.now;
  check(developmentSdkReady() && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG);
  const sdk = require('zcatalyst-sdk-node');
  const initialize = sdk.initialize.bind(sdk);
  const { binding, host } = require('./development-private-source').loadPrivateSource(target);
  frozen(binding, ['target', 'projectId', 'origin', 'sourceRevision', 'hostSha256']);
  frozen(host, ['resolveVoice']);
  check(binding.target === target && typeof host.resolveVoice === 'function' && !types.isAsyncFunction(host.resolveVoice)
    && ['demo_voice', 'demo_terminal_check', 'demo_call_watch'].includes(target));
  const source = host.resolveVoice();
  frozen(source, ['enabled', 'origin', 'selector', 'timeoutMs', 'keySecret', 'eventSecret', 'plans',
    'readConfirmation', 'permit', 'writer', 'auditor', 'mail', 'telnyx', 'terminal', 'monitor']);
  const { selector, permit, terminal, monitor, telnyx, mail } = source;
  frozen(selector, ['projectId', 'operator', 'visitKey', 'revision']);
  frozen(permit, ['review', 'auditor', 'publicKey', 'rowId']);
  frozen(permit.review, ['sourceRevision', 'decisionDigest']);
  check(source.enabled === true && source.origin === binding.origin
    && permit.review.sourceRevision === binding.sourceRevision
    && selector.projectId === binding.projectId && source.writer.projectId === binding.projectId
    && mail.approval.projectId === binding.projectId && mail.approval.visitKey === selector.visitKey
    && [selector.operator, selector.visitKey, selector.revision].every(v => typeof v === 'string' && HEX.test(v))
    && telnyx.readback.grant && Array.isArray(source.plans) && source.plans.length === 1);
  checkReaders(source);

  const { opensAt, expiresAt } = mail.approval;
  for (const job of [terminal, monitor]) {
    frozen(job, labels);
    check(job.projectId === binding.projectId && job.opensAt === opensAt && job.expiresAt === expiresAt
      && [job.poolId, job.functionId].every(id => typeof id === 'string' && ID.test(id))
      && typeof job.jobName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(job.jobName));
  }
  const { maxCallMs, maxStepMs } = telnyx.watchdog;
  check(terminal.jobName !== monitor.jobName && terminal.functionId !== monitor.functionId
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && opensAt > 0
    && expiresAt - opensAt <= TTL && Number.isSafeInteger(maxStepMs) && maxStepMs > 0
    && Number.isSafeInteger(maxCallMs) && maxStepMs < maxCallMs
    && source.plans[0].route.noticeDurationMs < maxCallMs
    && maxCallMs + RESERVE_MS < Math.min(POLLING_MS, expiresAt - opensAt));
  // Late signed hangups still need the callback. Admission, commands and
  // sends independently require a current decision in the real runtime.
  return Object.freeze({ ...source, env, now, initialize });
}

function voiceJob(target, createJob) {
  const begin = visitAttempts();
  return function run(job, context) {
    let handler;
    try {
      const consume = begin(job);
      const settings = voiceSettings(target);
      const { jobName, opensAt, expiresAt } = target === 'demo_call_watch' ? settings.monitor : settings.terminal;
      // Reject a delayed scheduler wrapper for a different named visit
      // before consuming the current one. The worker verifies all scheduler
      // fields independently before it can perform any operation.
      const details = job.getJobDetails();
      const names = [details, details.job_meta_details, job.getJobMetaDetails?.()]
        .map(record => record?.job_name).filter(name => name !== undefined);
      check(names.every(name => name === jobName));
      const confirmVisit = () => consume(settings.selector.revision, settings.selector.visitKey, expiresAt, settings.now());
      // Catalyst can omit the name from every invocation surface. In that
      // case only the independent scheduler record can identify this visit.
      const options = { initialize: settings.initialize };
      if (names.length) confirmVisit();
      else options.confirmVisit = confirmVisit;
      const at = settings.now();
      const remaining = context.getRemainingExecutionTimeMs();
      check(Number.isSafeInteger(remaining) && at >= opensAt
        && settings.telnyx.watchdog.maxCallMs + RESERVE_MS < Math.min(remaining, expiresAt - at));
      handler = createJob(settings, options);
      check(typeof handler === 'function');
    } catch {
      return context.closeWithFailure();
    }
    return handler(job, context);
  };
}

module.exports = { voiceSettings, voiceJob };
