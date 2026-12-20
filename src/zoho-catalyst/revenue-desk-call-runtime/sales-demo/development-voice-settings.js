'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');
const { developmentSdkReady } = require('./catalyst-insert');
const { HEX, ID, TTL } = require('./visit-journal');
const { visitAttempts } = require('./development-visit-attempt');
const { invocationAdmin } = require('./development-invocation');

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

function checkReaders({ auditor, permit, writer, telnyx }, managed = []) {
  const readers = [auditor, permit.auditor, telnyx.tablet.auditor];
  const clients = [...readers, ...managed];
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

// The private resolver has no invocation context. Bind each operation to
// a fresh SDK instance here, without giving the resolver the HTTP or Job
// headers. The signed permit and connection pins still decide authority.
function bindVoiceInvocation(settings, host, scheduler) {
  const { writer, mail, telnyx, initialize } = settings;
  const open = () => invocationAdmin(host, writer.projectId, initialize);
  const withClient = descriptor => Object.freeze({ ...descriptor, app: open() });
  const write = withClient(writer);
  const send = withClient(mail);
  const commands = withClient(telnyx.commands);
  const grant = withClient(telnyx.readback.grant);
  const readback = Object.freeze({ ...telnyx.readback, grant });
  const clients = [write.app, send.app, commands.app, grant.app];
  if (scheduler) clients.push(scheduler);
  checkReaders(settings, clients);
  return Object.freeze({ ...settings, writer: write, mail: send,
    telnyx: Object.freeze({ ...telnyx, commands, readback }) });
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
  // No privately initialized clients for these roles, even in a mixed
  // binding. A warm module must never retain a previous invocation's app.
  frozen(source.writer, ['projectId']);
  frozen(mail, ['approval']);
  frozen(telnyx, ['assistantId', 'assistantVersionId', 'connectionId', 'noticeMediaName',
    'noticeVersion', 'model', 'templateRevision', 'toolSecret', 'publicKey', 'tablet',
    'readback', 'readConsent', 'commands', 'callIndex', 'watchdog']);
  frozen(telnyx.commands, ['environment', 'accountRef', 'connectionId', 'retries', 'expiresAt', 'grantDigest']);
  frozen(telnyx.readback, ['accountRef', 'grant', 'readApproval', 'selector', 'readAccess']);
  frozen(telnyx.readback.grant, ['connectionId', 'expiresAt', 'grantDigest']);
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
      let host, scheduler;
      const options = {
        initialize(invocation, scope) {
          check(!host && scope.scope === 'admin');
          host = invocation;
          scheduler = invocationAdmin(host, settings.selector.projectId, settings.initialize);
          return scheduler;
        },
        bindInvocation() {
          check(host && scheduler);
          return bindVoiceInvocation(settings, host, scheduler);
        },
      };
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

module.exports = { voiceSettings, bindVoiceInvocation, voiceJob };
