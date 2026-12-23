'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { checkBinding, directSettlementId, exact } = require('../sales-demo/development-job/job-identity');
const { HEX, ID } = require('../sales-demo/visit-journal');
const { createCatalystEffects, TABLE } = require('../sales-demo/catalyst-effects');
const { developmentSdkReady } = require('../sales-demo/catalyst-insert');
const { bindDirectReaders } = require('../sales-demo/direct-readers');
const { pinAdmin } = require('../sales-demo/development-invocation');
const { createDirectHost, createDemoLine, createAuthorityEndpoints } = require('./index');
const { directVisit } = require('./visit');
const { createOperatorReceiver } = require('./operator-link');
const { readReservedJob } = require('./settlement-reader');

function runtime() {
  const env = process.env;
  check(env.SYLVARA_DEMO_AUTHORITY === 'enabled' && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
    && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && developmentSdkReady());
}

function storage(binding, projectId, invocation) {
  const { reader, effectAuditor, assignmentWriter, effectWriter, keySecret, timeoutMs } = binding;
  const clients = [reader, effectAuditor, assignmentWriter, effectWriter];
  check(new Set(clients).size === clients.length
    && new Set(clients.map(app => app.credential)).size === clients.length);
  const environment = assignmentWriter.config.environment;
  const assignment = pinAdmin(assignmentWriter, projectId, 'datastore', environment);
  const effects = pinAdmin(effectWriter, projectId, 'datastore', environment);
  const reads = bindDirectReaders({ projectId, reader, effectAuditor }, () => {
    runtime();
    invocation?.requireCurrent();
    assignment();
    effects();
  });
  const store = createCatalystEffects({ environment: 'development', table: TABLE, keySecret, timeoutMs,
    writer: Object.freeze({ projectId, app: effectWriter }), auditor: reads.effectAuditor }, undefined, reads.current);
  return { reader: reads.reader, effects: store, current: reads.current };
}

// The suspension path must survive a broken journal reader. It can only
// suspend this release and the supervisor requires a separate fresh read.
function witnesses(binding, visit, current) {
  const { readApproval, readConfirmation, suspendVisit, settlementJob, readSettlement } = binding;
  const restricted = Object.hasOwn(binding, 'settlementAccess');
  const access = restricted ? binding.settlementAccess : null;
  if (restricted) {
    exact(access, ['organizationId', 'resolveExecution', 'getAccessToken']);
    check(Object.isFrozen(access) && typeof access.organizationId === 'string' && ID.test(access.organizationId));
  }
  const roles = [readApproval, readConfirmation, suspendVisit,
    ...(access ? [access.resolveExecution, access.getAccessToken] : [readSettlement])];
  check(roles.every(fn => typeof fn === 'function' && fn !== globalThis.fetch) && new Set(roles).size === roles.length);
  const { selection, release } = visit;
  exact(settlementJob, ['projectId', 'poolId', 'functionId', 'jobName', 'opensAt', 'expiresAt']);
  checkBinding(settlementJob);
  check(Object.isFrozen(settlementJob) && settlementJob.projectId === selection.projectId
    && settlementJob.opensAt === visit.plan.route.opensAt && settlementJob.expiresAt === visit.plan.route.expiresAt);
  function original(target, signal) {
    signal.throwIfAborted();
    runtime();
    check(same(target, selection));
  }
  return {
    async readRunningSettlement(signal, reserved) {
      current();
      signal.throwIfAborted();
      if (access) {
        return readReservedJob({ access, selection, release, job: settlementJob, current, reserved,
          external: signal, now: Date.now });
      }
      const since = Date.now();
      const rows = await readSettlement(selection, signal);
      current();
      signal.throwIfAborted();
      check(Array.isArray(rows) && rows.length === 1);
      const [observed] = rows;
      exact(observed, ['release', 'observedAt', 'record']);
      check(observed.release === release && Number.isSafeInteger(observed.observedAt)
        && observed.observedAt >= since && observed.observedAt <= Date.now());
      return directSettlementId(observed.record, settlementJob);
    },
    async readApproval(target, signal) {
      original(target, signal);
      const rows = await readApproval(selection, signal);
      original(target, signal);
      return rows;
    },
    async suspendVisit(target, expected, signal) {
      original(target, signal);
      check(expected === release);
      await suspendVisit(selection, release, signal);
    },
    async readConfirmation(target, signal) {
      current();
      signal.throwIfAborted();
      const rows = await readConfirmation(target, signal);
      current();
      signal.throwIfAborted();
      return rows;
    },
  };
}

function entry(binding, projectId, invocation) {
  runtime();
  exact(binding, ['release', 'selector', 'source', 'selected', 'policy', 'carrier', 'keySecret', 'webhookSecret',
    'keys', 'link', 'operatorLink', 'timeoutMs', 'reader', 'effectAuditor', 'assignmentWriter', 'effectWriter',
    'readApproval', 'suspendVisit', 'readConfirmation', 'settlementJob',
    Object.hasOwn(binding, 'settlementAccess') ? 'settlementAccess' : 'readSettlement',
    ...(binding?.mode === 'qualification' ? ['mode'] : []),
    ...(Object.hasOwn(binding, 'archive') ? ['archive'] : [])]);
  const { release, timeoutMs, keySecret, webhookSecret, keys, assignmentWriter } = binding;
  check(Object.isFrozen(binding) && binding.selector.projectId === projectId && Number.isSafeInteger(timeoutMs)
    && timeoutMs > 0 && timeoutMs <= 5000);
  exact(keys, ['reader', 'controller']);
  for (const key of [keys.reader, keys.controller]) exact(key, ['keySid', 'secret']);
  exact(binding.link, ['url', 'credential']);
  exact(binding.operatorLink, ['url', 'credential']);
  const link = Object.freeze({ ...binding.link });
  const operatorLink = Object.freeze({ ...binding.operatorLink, timeoutMs });
  const { selector, source, selected, policy, carrier } = structuredClone({
    selector: binding.selector, source: binding.source, selected: binding.selected,
    policy: binding.policy, carrier: binding.carrier,
  });
  const secrets = [keySecret, webhookSecret, carrier.webhookKey?.secret ?? carrier.authToken,
    link.credential, operatorLink.credential, keys.reader.secret, keys.controller.secret];
  check(new Set(secrets).size === secrets.length);
  const settings = { selector, source, selected, keySecret, mode: binding.mode ?? 'alias' };
  const visit = directVisit({ ...settings, policy, carrier });
  check(visit.release === release);
  const { reader, effects, current } = storage(binding, projectId, invocation);
  const evidence = witnesses(binding, visit, current);
  const common = { ...settings, reader, effects, enabled: true, timeoutMs, now: Date.now };
  const assignment = Object.freeze({ ...common, review: visit.review, writer: assignmentWriter,
    readApproval: evidence.readApproval, requireWorker: current });
  // A cold operator or carrier process must never receive the review key.
  if (Object.hasOwn(binding, 'archive')) {
    check(visit.review.conversation && (!invocation || invocation.channel === 'control'));
  }
  const voice = createDirectHost({ ...common, ...evidence, policy, carrier, webhookSecret,
    ...(binding.archive && { archive: binding.archive }),
    carrierReceivedAt: invocation?.receivedAt }, keys, link);
  current();
  return Object.freeze({ assignment, voice, operatorLink });
}

/**
 * Provision privately before admitting any HTTP traffic. Each endpoint is
 * bound to one role. Keep advance off all listeners and never resolve a visit
 * from a request, a caller number or the most recent record.
 */
function openDevelopmentAuthority(options, signal) {
  return mount(options, signal);
}

// The hosted callback gets one response. It cannot export the line owner,
// select a second role, switch releases or keep SDK clients across requests.
function handleDevelopmentInvocation(options, invocation) {
  return mount(options, invocation.request.signal, invocation);
}

// A cold replacement has no previous in-memory owner. Reconstruct that
// exact pair only for an authenticated Link. Reuse advance's checks on both
// sides of the reservation. A reservation alone never completes a Link.
function transitionReceiver(options, active, line, invocation) {
  const { initial, previousRelease, projectId } = options;
  check(invocation.channel === 'operator' && previousRelease);
  return createOperatorReceiver({ ...active.operatorLink, release: initial.release, now: Date.now }, initial.selector, {
    stop: line.owner.stop,
    inspect: line.owner.inspect,
    async assign(selector, signal) {
      invocation.requireCurrent();
      const prior = invocation.predecessor;
      exact(prior, ['initial', 'previousRelease']);
      check(Object.isFrozen(prior) && Object.isFrozen(prior.initial)
        && prior.initial.release === previousRelease && prior.initial.timeoutMs === initial.timeoutMs
        && !Object.hasOwn(prior.initial, 'assignmentWriter') && !Object.hasOwn(prior.initial, 'effectWriter')
        && (prior.previousRelease === null || (typeof prior.previousRelease === 'string' && HEX.test(prior.previousRelease))));
      const previous = entry(Object.freeze({ ...prior.initial, assignmentWriter: initial.assignmentWriter,
        effectWriter: initial.effectWriter }), projectId, invocation);
      const pair = createDemoLine({ enabled: true, initial: previous,
        ...(prior.previousRelease && { previousRelease: prior.previousRelease }) });
      check(await pair.confirmMount(signal) && await pair.advance(previous.voice, active, signal) === 'selected');
      invocation.requireCurrent();
      return pair.owner.assign(selector, signal);
    },
  });
}

async function mount(options, signal, invocation) {
  if (options?.enabled !== true || process.env.SYLVARA_DEMO_AUTHORITY !== 'enabled') return undefined;
  try {
    exact(options, ['enabled', 'projectId', 'initial', 'previousRelease']);
    const { projectId, initial, previousRelease } = options;
    check(typeof projectId === 'string' && ID.test(projectId) && signal instanceof AbortSignal
      && (previousRelease === null || (typeof previousRelease === 'string' && HEX.test(previousRelease))));
    signal.throwIfAborted();
    let active = entry(initial, projectId, invocation);
    let release = initial.release;
    const line = createDemoLine({ enabled: true, initial: active, ...(previousRelease && { previousRelease }) });
    if (invocation?.predecessor) {
      return transitionReceiver(options, active, line, invocation)(invocation.request);
    }
    // Each first-visit operator command already proves its own channel.
    // Only Link may reserve it. Repeating the unassigned Start here can
    // consume the response window before the Link is acknowledged.
    const firstOperator = invocation?.channel === 'operator' && previousRelease === null;
    if (!firstOperator) check(await line.confirmMount(signal));
    signal.throwIfAborted();
    runtime();

    if (invocation) {
      invocation.requireCurrent();
      const { channel, request } = invocation;
      if (channel === 'carrier') return line.handle(request);
      if (channel === 'control') return line.controlHandle(request);
      check(channel === 'operator');
      return line.operatorHandle(request);
    }

    async function advance(expected, candidate, external) {
      try {
        check(arguments.length === 3 && expected === release && external instanceof AbortSignal);
        external.throwIfAborted();
        const next = entry(candidate, projectId);
        check(active.assignment.timeoutMs === next.assignment.timeoutMs);
        if (await line.advance(active.voice, next, external) !== 'selected') return 'held';
        active = next;
        release = candidate.release;
        return 'selected';
      } catch { return 'held'; }
    }
    return Object.freeze({ endpoints: createAuthorityEndpoints({ enabled: true, line }), advance });
  } catch {
    // Never reflect SDK errors, private release data or credential material.
    throw new Error('Development call authority unavailable.');
  }
}

module.exports = { openDevelopmentAuthority, handleDevelopmentInvocation };
