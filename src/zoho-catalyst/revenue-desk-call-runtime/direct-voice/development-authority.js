'use strict';

const { isDeepStrictEqual: same, types } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { HEX, ID } = require('../sales-demo/visit-journal');
const { createCatalystEffects, TABLE } = require('../sales-demo/catalyst-effects');
const { developmentSdkReady } = require('../sales-demo/catalyst-insert');
const { bindDirectReaders } = require('../sales-demo/direct-readers');
const { createDirectHost, createDemoLine, createAuthorityEndpoints } = require('./index');
const { directVisit } = require('./visit');

function runtime() {
  const env = process.env;
  check(env.SYLVARA_DEMO_AUTHORITY === 'enabled' && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
    && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && developmentSdkReady());
}

// SDK configuration is mutable unless frozen by the private host. Pin both
// identities as well as the methods that choose their actual authority.
function writerPin(app, projectId) {
  check(!types.isProxy(app) && !types.isProxy(app.credential));
  const { config, credential, datastore, authenticateRequest } = app;
  const { getCurrentUser, getCurrentUserType } = credential;
  check(Object.isFrozen(config) && typeof datastore === 'function' && typeof authenticateRequest === 'function');
  return function current() {
    check(app.config === config && config.projectId === projectId && config.environment === 'Development'
      && app.credential === credential && app.datastore === datastore
      && app.authenticateRequest === authenticateRequest && credential.strictScope === true
      && credential.getCurrentUser === getCurrentUser && credential.getCurrentUserType === getCurrentUserType
      && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin');
  };
}

function storage(binding, projectId) {
  const { reader, effectAuditor, assignmentWriter, effectWriter, keySecret, timeoutMs } = binding;
  const clients = [reader, effectAuditor, assignmentWriter, effectWriter];
  check(new Set(clients).size === clients.length
    && new Set(clients.map(app => app.credential)).size === clients.length);
  const assignment = writerPin(assignmentWriter, projectId);
  const effects = writerPin(effectWriter, projectId);
  const reads = bindDirectReaders({ projectId, reader, effectAuditor }, () => {
    runtime();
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
  const { readApproval, readConfirmation, suspendVisit } = binding;
  const roles = [readApproval, readConfirmation, suspendVisit];
  check(roles.every(fn => typeof fn === 'function' && fn !== globalThis.fetch) && new Set(roles).size === roles.length);
  const { selection, release } = visit;
  function original(target, signal) {
    signal.throwIfAborted();
    runtime();
    check(same(target, selection));
  }
  return {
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

function entry(binding, projectId) {
  runtime();
  exact(binding, ['release', 'selector', 'source', 'selected', 'policy', 'carrier', 'keySecret', 'webhookSecret',
    'keys', 'link', 'operatorLink', 'timeoutMs', 'reader', 'effectAuditor', 'assignmentWriter', 'effectWriter',
    'readApproval', 'suspendVisit', 'readConfirmation']);
  const { release, timeoutMs, keySecret, webhookSecret, keys, assignmentWriter } = binding;
  check(Object.isFrozen(binding) && binding.selector.projectId === projectId && Number.isSafeInteger(timeoutMs)
    && timeoutMs > 0 && timeoutMs <= 5000);
  exact(keys, ['reader', 'controller']);
  for (const key of [keys.reader, keys.controller]) exact(key, ['keySid', 'secret']);
  exact(binding.link, ['url', 'credential']);
  exact(binding.operatorLink, ['url', 'credential']);
  const link = Object.freeze({ ...binding.link });
  const operatorLink = Object.freeze({ ...binding.operatorLink, timeoutMs });
  const secrets = [keySecret, webhookSecret, binding.carrier.authToken, link.credential, operatorLink.credential,
    keys.reader.secret, keys.controller.secret];
  check(new Set(secrets).size === secrets.length);

  const { selector, source, selected, policy, carrier } = structuredClone({
    selector: binding.selector, source: binding.source, selected: binding.selected,
    policy: binding.policy, carrier: binding.carrier,
  });
  const settings = { selector, source, selected, keySecret, mode: 'alias' };
  const visit = directVisit({ ...settings, policy, carrier });
  check(visit.release === release);
  const { reader, effects, current } = storage(binding, projectId);
  const evidence = witnesses(binding, visit, current);
  const common = { ...settings, reader, effects, enabled: true, timeoutMs, now: Date.now };
  const assignment = Object.freeze({ ...common, review: visit.review, writer: assignmentWriter,
    readApproval: evidence.readApproval, requireWorker: current });
  const voice = createDirectHost({ ...common, ...evidence, policy, carrier, webhookSecret }, keys, link);
  current();
  return Object.freeze({ assignment, voice, operatorLink });
}

/**
 * Provision privately before admitting any HTTP traffic. Each endpoint is
 * bound to one role. Keep advance off all listeners and never resolve a visit
 * from a request, a caller number or the most recent record.
 */
async function openDevelopmentAuthority(options, signal) {
  if (options?.enabled !== true || process.env.SYLVARA_DEMO_AUTHORITY !== 'enabled') return undefined;
  try {
    exact(options, ['enabled', 'projectId', 'initial', 'previousRelease']);
    const { projectId, initial, previousRelease } = options;
    check(typeof projectId === 'string' && ID.test(projectId) && signal instanceof AbortSignal
      && (previousRelease === null || (typeof previousRelease === 'string' && HEX.test(previousRelease))));
    signal.throwIfAborted();
    let active = entry(initial, projectId);
    let release = initial.release;
    const line = createDemoLine({ enabled: true, initial: active, ...(previousRelease && { previousRelease }) });
    const endpoints = createAuthorityEndpoints({ enabled: true, line });
    check(await line.confirmMount(signal));
    signal.throwIfAborted();
    runtime();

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
    return Object.freeze({ endpoints, advance });
  } catch {
    // Never reflect SDK errors, private release data or credential material.
    throw new Error('Development call authority unavailable.');
  }
}

module.exports = { openDevelopmentAuthority };
