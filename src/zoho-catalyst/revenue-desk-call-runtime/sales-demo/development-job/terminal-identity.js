'use strict';

const { developmentSdkReady } = require('../catalyst-insert');
const { createJobIdentity, checkBinding, checkRuntime, development, exact } = require('./job-identity');

const MAX_JOB_MS = 900_000;
const MAX_READ_MS = 4500;

function check(ok) {
  if (!ok) throw new Error('Development settlement Job unconfirmed.');
}

// SDK 3.4.0 retries ordinary GETs on socket loss. Keep getJob's validation,
// authentication and response handling, but use its non-retrying raw transport
// for this single bodyless GET. Never mutate the shared SDK client.
async function readOnce(client, app, id, current, injected) {
  const { getJob, requester } = client;
  check(typeof getJob === 'function');
  // A bare test double has no SDK transport. The deployed path requires it.
  if (!requester && injected) return client.getJob(id);
  const send = requester.send;
  check(requester.app === app && typeof send === 'function');
  let sent = false;
  const result = await getJob.call({ requester: { send(request) {
    exact(request, ['method', 'path', 'catalyst', 'track', 'user']);
    check(!sent && request.method === 'GET' && request.path === '/job_scheduling/job/' + id
      && request.catalyst === true && request.track === true && request.user === 'admin'
      && client.requester === requester && requester.app === app && requester.send === send);
    current();
    sent = true;
    return send.call(requester, { ...request, type: 'raw' });
  } } }, id);
  check(sent);
  return result;
}

// This verifies one executing Function Job. Neither the scheduler receipt
// nor remaining time grants authority to settle a visit or send a message.
function bindTerminalIdentity(target, { job, context, binding, initialize, confirmVisit, env = process.env, now = Date.now,
  ready = developmentSdkReady, version = process.versions.node }) {
  checkRuntime(version);
  exact(binding, ['projectId', 'poolId', 'functionId', 'jobName', 'opensAt', 'expiresAt']);
  checkBinding(binding);
  const remaining = context.getRemainingExecutionTimeMs;
  check(Object.isFrozen(binding) && binding.expiresAt - binding.opensAt <= MAX_JOB_MS
    && typeof remaining === 'function' && typeof initialize === 'function');
  const identity = createJobIdentity(target, { job, context, binding, env, ready });
  let deadline = Infinity, previous = binding.opensAt, failed = false, reading = false;
  function budget() {
    const start = performance.now();
    identity.verify('terminal');
    check(!failed && context.getRemainingExecutionTimeMs === remaining);
    const ms = remaining.call(context);
    const at = now();
    check(Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_JOB_MS
      && Number.isSafeInteger(at) && at >= previous && at < binding.expiresAt);
    previous = at;
    // Neither a stalled wall clock nor an increased host estimate may
    // extend the smallest previously observed execution window.
    deadline = Math.min(deadline, start + ms, start + (binding.expiresAt - at));
    const left = Math.floor(deadline - performance.now());
    check(left > 0);
    return left;
  }
  budget();
  const app = initialize(identity.host, { scope: 'admin' });
  const config = Object.freeze(app.config);
  const { credential, jobScheduling } = app;
  function verify() {
    try {
      check(app.config === config && config.projectId === binding.projectId && development(config.environment)
        && app.credential === credential && credential.strictScope === true
        && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin'
        && typeof jobScheduling === 'function' && app.jobScheduling === jobScheduling);
      return budget();
    } catch {
      failed = true;
      check(false);
    }
  }
  verify();

  async function running() {
    let timer;
    let observed = false;
    try {
      check(!reading);
      reading = true;
      const end = performance.now() + MAX_READ_MS;
      function current() {
        const left = Math.min(verify(), Math.floor(end - performance.now()));
        check(reading && left > 0);
        return left;
      }
      current();
      const client = app.jobScheduling().job();
      const limit = current();
      const result = await Promise.race([
        new Promise((_, reject) => { timer = setTimeout(reject, limit); }),
        readOnce(client, app, identity.id, current, ready !== developmentSdkReady),
      ]);
      observed = true;
      current();
      identity.scheduled(result);
      if (confirmVisit !== undefined) {
        confirmVisit();
        confirmVisit = undefined;
      }
      const left = verify();
      check(reading && performance.now() < end);
      return left;
    } catch {
      // A missing scheduler reply cannot authorize another command. The
      // monitor may still have to contain an already bound leg. Explicit
      // contradictions and local identity failures remain terminal.
      if (observed || target !== 'demo_call_watch') failed = true;
      check(false);
    } finally {
      clearTimeout(timer);
      reading = false;
    }
  }
  return Object.freeze({ id: identity.id, verify, running });
}

function createIdentity(target, options) {
  try {
    const optional = ['env', 'now', 'ready', 'version', 'confirmVisit'].filter(name => Object.hasOwn(options, name));
    exact(options, ['job', 'context', 'binding', 'initialize', ...optional]);
    return bindTerminalIdentity(target, options);
  } catch { check(false); }
}

module.exports = {
  MAX_READ_MS,
  createAssignmentIdentity: options => createIdentity('demo_assign_visit', options),
  createTerminalIdentity: options => createIdentity('demo_terminal_check', options),
  createDirectSettlementIdentity: options => createIdentity('demo_direct_settle', options),
  createMonitorIdentity: options => createIdentity('demo_call_watch', options),
};
