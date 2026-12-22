'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { linkFor, directVisits: { selectedStart } } = require('../sales-demo/tablet-binding');
const { createOperatorReceiver } = require('./operator-link');

// Stop can close the tablet before the phone. Only a completed, independently
// reconciled call can be retired here. Keep interrupted visits on manual hold.
async function closed(previous, opensAt, signal) {
  const { guard, journal, visit, intake } = previous.scope;
  check(await journal.read('revoked', guard.permit) === true || opensAt >= visit.plan.route.expiresAt);
  await intake.confirmClosed(opensAt, signal);
}

function compatible(previous, next) {
  const a = previous.routing;
  const b = next.routing;
  check(['ledger', 'base', 'line', 'account', 'project', 'webhook'].every(key => a[key] === b[key])
    && ['permit', 'visit', 'journey'].every(key => a[key] !== b[key])
    && previous.scope.visit.selection.operator === next.scope.visit.selection.operator
    && previous.channel === next.channel && previous.credential !== next.credential
    && previous.operatorUrl === next.operatorUrl);
  if (previous.operatorHandle) {
    check(next.operatorCredential !== previous.operatorCredential
      && next.operatorCredential !== previous.credential && next.credential !== previous.operatorCredential);
  }
}

function bindEntry(entry, bind, initial) {
  if (!Object.hasOwn(entry, 'operatorLink')) return bind(entry);
  const { operatorLink, ...assignment } = entry;
  exact(operatorLink, ['url', 'credential', 'timeoutMs']);
  const { url, credential, timeoutMs } = operatorLink;
  const target = bind(assignment);
  const { scope, reader, owner } = target;
  const { visit, journal, now, guard, within } = scope;
  const { projectId, operator, revision } = visit.selection;
  const selector = Object.freeze({ projectId, operator, revision });
  check(url !== target.channel && typeof credential === 'string');
  const operatorCredential = journal.seal('line-channel', credential);
  check(operatorCredential !== target.credential);

  // A cold process cannot mount a successor as its first visit. Only a
  // verified advance supplies that grant. Stop remains independent of Start.
  const bound = initial ? Object.freeze({
    assign(value, external, ...extra) {
      if (extra.length || !(external instanceof AbortSignal) || !same(value, selector)) return Promise.resolve('held');
      return within(async signal => {
        await guard.authority(signal);
        await selectedStart(reader, visit.selection, now, scope.timeoutMs, () => guard.current(signal), true);
        return owner.assign(value, signal);
      }, 'held', external);
    },
    stop: owner.stop,
  }) : owner;
  const operatorHandle = createOperatorReceiver({ url, credential, timeoutMs, now, release: visit.release },
    selector, bound);
  return { ...target, owner: bound, operatorHandle, operatorUrl: url, operatorCredential };
}

/**
 * Keep the operator and both Catalyst listeners mounted across private
 * releases. Only the provisioning host receives advance(). Neither a caller
 * nor a request body can select a worker. Each request captures one worker
 * synchronously so the ingress clock and the original Stop stay intact.
 */
function createDemoLine(options, bind) {
  if (options?.enabled !== true) return undefined;
  exact(options, ['enabled', 'initial']);
  let current = bindEntry(options.initial, bind, true);
  const owner = Object.freeze({
    assign: (...args) => current.owner.assign(...args),
    stop: (...args) => current.owner.stop(...args),
  });

  async function advance(expected, entry, external) {
    const previous = current;
    try {
      check(arguments.length === 3 && expected === previous.voice && external instanceof AbortSignal);
      external.throwIfAborted();
      const next = bindEntry(entry, bind, false);
      compatible(previous, next);
      const { journal, guard, visit, within, now, timeoutMs } = next.scope;
      const { release, selection, plan } = visit;
      const predecessor = previous.scope.visit.release;
      const proof = { release, credential: next.credential };
      if (next.operatorHandle) {
        proof.operatorChannel = journal.seal('line-operator', next.operatorUrl, next.operatorCredential);
      }
      const accepted = await within(async signal => {
        const fresh = async () => {
          await guard.authority(signal);
          const [start] = await Promise.all([
            selectedStart(next.reader, selection, now, timeoutMs, () => guard.current(signal)),
            closed(previous, plan.route.opensAt, signal),
          ]);
          linkFor(start, plan, next.keySecret);
          await guard.authority(signal);
          check(current === previous);
        };
        await fresh();
        // The predecessor key is shared across competing replacements. An
        // identical private reload can read back a lost acknowledgment, but
        // cannot grant itself a different successor or repeat a Link.
        const key = 'line_successor';
        if (await journal.read(key, predecessor) === null) {
          await journal.claim(key, predecessor, proof, signal);
        }
        check(same(await journal.read(key, predecessor), proof));
        await fresh();
        return true;
      }, false, external);
      check(accepted && current === previous && !external.aborted);
      current = next;
      return 'selected';
    } catch { return 'held'; }
  }
  return Object.freeze({ owner, advance, handle: request => current.voice.handle(request),
    controlHandle: request => current.voice.controlHandle(request),
    ...(current.operatorHandle && { operatorHandle: request => current.operatorHandle(request) }) });
}

module.exports = { createDemoLine };
