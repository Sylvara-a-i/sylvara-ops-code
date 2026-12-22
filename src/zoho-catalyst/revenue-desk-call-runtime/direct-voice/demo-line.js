'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { linkFor, directVisits: { findLink, selectedStart } } = require('../sales-demo/tablet-binding');
const { HEX } = require('../sales-demo/visit-journal');
const { createOperatorReceiver } = require('./operator-link');

function channelProof(entry) {
  const { scope: { visit, journal }, channel, credential, operatorUrl, operatorCredential } = entry;
  const proof = { release: visit.release, credential };
  if (operatorUrl) {
    proof.liveChannel = journal.seal('line-live', channel, credential);
    proof.operatorChannel = journal.seal('line-operator', operatorUrl, operatorCredential);
  }
  return proof;
}

// The predecessor key is shared across competing replacements. An identical
// private reload can read back a lost acknowledgment without replacing it.
async function reserve(entry, kind, id, signal) {
  const { journal, guard, visit, timeoutMs } = entry.scope;
  const proof = channelProof(entry);
  if (await journal.read(kind, id) === null) {
    if (entry.operatorUrl) {
      // Never backfill a missing channel decision from a prepared assignment.
      const { reader } = entry;
      const audit = { config: reader.config, zcql() { guard.current(signal); return reader.zcql(); } };
      const [claims, link] = await Promise.all([
        journal.batch([['prepare_owner', guard.permit], ['prepared', guard.permit]]),
        findLink(audit, visit.selection, timeoutMs),
      ]);
      check(claims.every(value => value === null) && link === null);
      await guard.authority(signal);
    }
    await journal.claim(kind, id, proof, signal);
  }
  check(same(await journal.read(kind, id), proof));
}

async function verifyChannel(entry) {
  const { journal, visit } = entry.scope;
  const prior = entry.previousRelease;
  const proof = prior ? await journal.read('line_successor', prior) : await journal.read('line_initial', visit.release);
  check(same(proof, channelProof(entry)));
}

// Stop can close the tablet before the phone. Only a completed, independently
// reconciled call can be retired here. Keep interrupted visits on manual hold.
async function closed(previous, opensAt, signal) {
  const { guard, journal, visit, intake } = previous.scope;
  if (previous.operatorHandle) await verifyChannel(previous);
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

function bindEntry(entry, bind, initial, previousRelease) {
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
  const configured = { ...target, operatorUrl: url, operatorCredential, previousRelease };

  // A cold process cannot mount a successor as its first visit. Only a
  // verified advance supplies that grant. Stop remains independent of Start.
  const bound = Object.freeze({
    assign(value, external, ...extra) {
      if (extra.length || !(external instanceof AbortSignal) || !same(value, selector)) return Promise.resolve('held');
      return within(async signal => {
        if (initial) {
          check(!previousRelease);
          await guard.authority(signal);
          const start = await selectedStart(reader, visit.selection, now, scope.timeoutMs, () => guard.current(signal), true);
          linkFor(start, visit.plan, target.keySecret);
          await reserve(configured, 'line_initial', visit.release, signal);
        } else await verifyChannel(configured);
        return owner.assign(value, signal);
      }, 'held', external);
    },
    stop: owner.stop,
  });
  const operatorHandle = createOperatorReceiver({ url, credential, timeoutMs, now, release: visit.release },
    selector, bound);
  return { ...configured, owner: bound, operatorHandle };
}

/**
 * Keep the operator and both Catalyst listeners mounted across private
 * releases. Only the provisioning host receives advance(). Neither a caller
 * nor a request body can select a worker. Each request captures one worker
 * synchronously so the ingress clock and the original Stop stay intact.
 */
function createDemoLine(options, bind) {
  if (options?.enabled !== true) return undefined;
  const pinned = Object.hasOwn(options, 'previousRelease');
  exact(options, pinned ? ['enabled', 'initial', 'previousRelease'] : ['enabled', 'initial']);
  let current = bindEntry(options.initial, bind, true, options.previousRelease);
  if (pinned) {
    const { previousRelease } = options;
    check(current.operatorHandle && typeof previousRelease === 'string' && HEX.test(previousRelease)
      && previousRelease !== current.scope.visit.release);
  }
  const owner = Object.freeze({
    assign: (...args) => current.owner.assign(...args),
    stop: (...args) => current.owner.stop(...args),
  });

  async function advance(expected, entry, external) {
    const previous = current;
    try {
      check(arguments.length === 3 && expected === previous.voice && external instanceof AbortSignal);
      external.throwIfAborted();
      const predecessor = previous.scope.visit.release;
      const next = bindEntry(entry, bind, false, predecessor);
      compatible(previous, next);
      const { guard, visit, within, now, timeoutMs } = next.scope;
      const { selection, plan } = visit;
      const prior = previous.operatorHandle ? { selection: previous.scope.visit.selection,
        plan: previous.scope.visit.plan, keySecret: previous.keySecret } : undefined;
      const accepted = await within(async signal => {
        const fresh = async () => {
          await guard.authority(signal);
          const [start] = await Promise.all([
            selectedStart(next.reader, selection, now, timeoutMs, () => guard.current(signal), false, prior),
            closed(previous, plan.route.opensAt, signal),
          ]);
          linkFor(start, plan, next.keySecret);
          await guard.authority(signal);
          check(current === previous);
        };
        await fresh();
        await reserve(next, 'line_successor', predecessor, signal);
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
