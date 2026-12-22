'use strict';

const { types } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { createDirectAssignment } = require('./assignment');
const { deliveryVisit } = require('./visit');

function identity(selector) {
  const keys = ['projectId', 'operator', 'revision'];
  check(selector && !types.isProxy(selector) && Reflect.ownKeys(selector).length === keys.length);
  exact(selector, keys);
  return JSON.stringify(keys.map(key => {
    const { value } = Object.getOwnPropertyDescriptor(selector, key);
    check(typeof value === 'string');
    return value;
  }));
}

/**
 * Private operator dependency. The host registers reviewed assignments and
 * their original voice workers at startup. The authenticated operator handler
 * supplies only the exact journal revision and an attempt signal.
 */
function createVisitOwner(options = {}, releaseOf, dependencies) {
  if (options.enabled !== true) return undefined;
  exact(options, ['enabled', 'visits']);
  check(typeof releaseOf === 'function' && Array.isArray(options.visits) && options.visits.length > 0);
  const targets = new Map();
  for (const entry of options.visits) {
    exact(entry, ['assignment', 'voice']);
    const { assignment, voice } = entry;
    const worker = createDirectAssignment(assignment, dependencies);
    const key = identity(assignment.selector);
    check(worker && !targets.has(key) && releaseOf(voice) === deliveryVisit(assignment).release);
    targets.set(key, { bind: worker.bind, stop: voice.stop, canceled: new AbortController() });
  }

  function resolve(selector, signal, extra) {
    check(!extra.length && signal instanceof AbortSignal && !signal.aborted);
    const target = targets.get(identity(selector));
    check(target);
    return target;
  }

  async function assign(selector, signal, ...extra) {
    try {
      const target = resolve(selector, signal, extra);
      const active = AbortSignal.any([signal, target.canceled.signal]);
      const result = await target.bind(active);
      return active.aborted ? 'held' : result;
    } catch { return 'held'; }
  }

  async function stop(selector, signal, ...extra) {
    try {
      // The local Stop may already have superseded this visit. Never resolve
      // the latest active link or require an active grant to contain a call.
      const target = resolve(selector, signal, extra);
      target.canceled.abort();
      const wait = Promise.withResolvers();
      const cancel = () => wait.resolve('stop_unconfirmed');
      signal.addEventListener('abort', cancel, { once: true });
      try {
        // Cancellation ends only the wait. The voice worker owns its durable
        // veto, separate suspension fallback and single disconnect attempt.
        const result = await Promise.race([target.stop(), wait.promise]);
        return !signal.aborted && result === 'restoration_pending' ? result : 'stop_unconfirmed';
      } finally { signal.removeEventListener('abort', cancel); }
    } catch { return 'stop_unconfirmed'; }
  }

  return Object.freeze({ assign, stop });
}

module.exports = { createVisitOwner };
