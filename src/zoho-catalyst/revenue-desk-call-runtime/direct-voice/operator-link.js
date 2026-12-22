'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { HEX, ID } = require('../sales-demo/visit-journal');
const { createVisitSender, createVisitReceiver } = require('./host-link');

const clients = new WeakSet();

function pin(value) {
  exact(value, ['projectId', 'operator', 'revision']);
  const { projectId, operator, revision } = value;
  check(typeof projectId === 'string' && ID.test(projectId)
    && [operator, revision].every(v => typeof v === 'string' && HEX.test(v)));
  return Object.freeze({ projectId, operator, revision });
}

/** Resolve the original signed revision even after Stop has closed it.
 * The display reader and the browser cannot choose a service or operation. */
function createOperatorClient(options, dependencies) {
  if (options?.enabled !== true) return undefined;
  exact(options, ['enabled', 'resolve', 'now', 'timeoutMs']);
  const { resolve, now, timeoutMs } = options;
  check(typeof resolve === 'function' && typeof now === 'function'
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  if (dependencies !== undefined) {
    exact(dependencies, ['offline', 'fetchImpl']);
    check(dependencies.offline === true && !process.env.X_ZOHO_CATALYST_ENVIRONMENT
      && typeof dependencies.fetchImpl === 'function');
  }
  const fetchImpl = dependencies?.fetchImpl;

  function command(action, fallback) {
    return async function invoke(value, external) {
      const attempt = new AbortController();
      try {
        check(arguments.length === 2 && external instanceof AbortSignal);
        const selector = pin(value);
        const signal = AbortSignal.any([external, attempt.signal]);
        const deadline = performance.now() + timeoutMs;
        return await bounded(async () => {
          signal.throwIfAborted();
          const target = await resolve(selector, signal);
          signal.throwIfAborted();
          exact(target, ['selector', 'url', 'release', 'credential']);
          check(Object.isFrozen(target) && same(pin(target.selector), selector) && Object.isFrozen(target.selector));
          const { url, release, credential } = target;
          const send = createVisitSender({ url, release, credential, now, timeoutMs }, fetchImpl);
          if (fetchImpl) check(new URL(url).hostname.endsWith('.invalid'));
          check(performance.now() < deadline);
          const result = await send(action, selector, signal);
          signal.throwIfAborted();
          check(performance.now() < deadline);
          return result === 'held' || result === 'assignment_held' ? fallback : result;
        }, timeoutMs);
      } catch { return fallback; }
      finally { attempt.abort(); }
    };
  }

  const client = Object.freeze({ assign: command('assignVisit', 'held'),
    inspect: command('inspectVisit', 'job_unconfirmed'), stop: command('stopVisit', 'stop_unconfirmed') });
  clients.add(client);
  return client;
}

function isOperatorClient(value) {
  return clients.has(value);
}

/** The private authority supplies its original owner. An operator Stop
 * still targets that owner after the tablet journal has moved forward. */
function createOperatorReceiver(options, selector, owner) {
  const expected = pin(selector);
  exact(owner, Object.hasOwn(owner, 'inspect') ? ['assign', 'inspect', 'stop'] : ['assign', 'stop']);
  const { assign, inspect, stop } = owner;
  check(typeof assign === 'function' && typeof stop === 'function');
  return createVisitReceiver(options, async (action, payload, signal) => {
    check(same(pin(payload), expected));
    if (action === 'stopVisit') return stop(expected, signal);
    if (action === 'inspectVisit') return typeof inspect === 'function' ? inspect(expected, signal) : 'job_unconfirmed';
    check(action === 'assignVisit');
    const result = await assign(expected, signal);
    return result === 'held' ? 'assignment_held' : result;
  });
}

module.exports = { createOperatorClient, isOperatorClient, createOperatorReceiver };
