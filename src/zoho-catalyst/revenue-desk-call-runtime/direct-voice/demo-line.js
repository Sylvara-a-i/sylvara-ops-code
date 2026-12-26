'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { linkFor, directVisits: { findLink, selectedStart } } = require('../sales-demo/tablet-binding');
const { HEX } = require('../sales-demo/visit-journal');
const { createOperatorReceiver } = require('./operator-link');
const { createWebhooks } = require('./webhooks');
const { refusal } = require('./twilio');

function channelProof(entry) {
  const { scope: { visit, journal }, channel, credential, operatorUrl, operatorCredential } = entry;
  const proof = { release: visit.release, credential };
  if (operatorUrl) {
    proof.liveChannel = journal.seal('line-live', channel, credential);
    proof.operatorChannel = journal.seal('line-operator', operatorUrl, operatorCredential);
  }
  return proof;
}

async function requireNoLink(entry, signal) {
  // Never backfill a missing channel decision from a prepared assignment.
  const { reader, scope: { guard, visit, timeoutMs } } = entry;
  const audit = { config: reader.config, zcql() { guard.current(signal); return reader.zcql(); } };
  check(await findLink(audit, visit.selection, timeoutMs) === null);
}

// The predecessor key is shared across competing replacements. An identical
// private reload can read back a lost acknowledgment without replacing it.
async function reserve(entry, kind, id, signal) {
  const { journal } = entry.scope;
  const proof = channelProof(entry);
  const existing = await journal.read(kind, id);
  // Reject a competing channel before inspecting the private Start.
  if (existing !== null) check(same(existing, proof));
  if (kind === 'line_initial') await firstStart(entry, signal, existing === null);
  else if (existing === null && entry.operatorUrl) {
    await requireNoLink(entry, signal);
    await entry.scope.guard.authority(signal, 'unassigned');
  }
  if (existing === null) {
    await journal.claim(kind, id, proof, signal);
    check(same(await journal.read(kind, id), proof));
  }
  if (entry.channels) entry.channels.confirmed = true;
}

async function checkChannel(entry, allowUnlinked = false) {
  const { journal, visit } = entry.scope;
  const prior = entry.previousRelease;
  const proof = prior ? await journal.read('line_successor', prior) : await journal.read('line_initial', visit.release);
  if (allowUnlinked && !prior && proof === null) return false;
  check(same(proof, channelProof(entry)));
  return true;
}

async function verifyChannel(entry) {
  await checkChannel(entry);
  entry.channels.confirmed = true;
}

async function firstStart(entry, signal, unassigned) {
  const { reader, scope: { visit, guard, now, timeoutMs } } = entry;
  check(!entry.previousRelease);
  await guard.authority(signal);
  // Both reads use the approved revision. Recheck authority after both
  // complete before permitting a new channel reservation.
  const [start] = await Promise.all([
    selectedStart(reader, visit.selection, now, timeoutMs, () => guard.current(signal), true),
    unassigned && requireNoLink(entry, signal),
  ]);
  linkFor(start, visit.plan, entry.keySecret);
  if (unassigned) await guard.authority(signal, 'unassigned');
}

// A cold authority has no reliable local state. Permit an unlinked first
// Start or the exact recorded channels, including a closed visit for Stop.
// Never reserve anything or renew an approval just to serve requests.
async function confirmMount(entry, external) {
  const { within } = entry.scope;
  check(external instanceof AbortSignal);
  return within(async signal => {
    if (await checkChannel(entry, true)) {
      entry.channels.confirmed = true;
    } else await firstStart(entry, signal, true);
    return true;
  }, false, external);
}

// Stop can close the tablet before the phone. Only a completed, independently
// reconciled call can be retired here. Keep interrupted visits on manual hold.
async function closed(previous, opensAt, signal, requireCurrent) {
  const { guard, journal, visit, intake } = previous.scope;
  if (previous.operatorHandle) await verifyChannel(previous);
  check(await journal.read('revoked', guard.permit) === true || opensAt >= visit.plan.route.expiresAt);
  await intake.confirmClosed(opensAt, signal, requireCurrent);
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
  const { scope, owner } = target;
  const { visit, journal, now, within, guard } = scope;
  const { projectId, operator, revision } = visit.selection;
  const selector = Object.freeze({ projectId, operator, revision });
  check(url !== target.channel && typeof credential === 'string');
  const operatorCredential = journal.seal('line-channel', credential);
  check(operatorCredential !== target.credential);
  // Two cold hosts can see the same unclaimed Start. Only the independently
  // observed channel winner may handle traffic or revoke this release.
  const channels = { confirmed: false, canceled: false };
  const configured = { ...target, operatorUrl: url, operatorCredential, previousRelease, channels };

  // A cold process cannot mount a successor as its first visit. Only a
  // verified advance supplies that grant. Stop remains independent of Start.
  const bound = Object.freeze({
    inspect(value, external, ...extra) {
      if (extra.length || !(external instanceof AbortSignal) || !same(value, selector)) return 'job_unconfirmed';
      return within(async signal => {
        // An inspection must never reserve, confirm or advance a channel.
        check(!channels.canceled);
        await checkChannel(configured);
        await scope.carrier.inspectSettlement(signal);
        check(!channels.canceled);
        return 'job_observed';
      }, 'job_unconfirmed', external);
    },
    assign(value, external, ...extra) {
      if (extra.length || !(external instanceof AbortSignal) || !same(value, selector)) return Promise.resolve('held');
      return within(async signal => {
        check(!channels.canceled);
        if (initial && !previousRelease) {
          await reserve(configured, 'line_initial', visit.release, signal);
        } else {
          await verifyChannel(configured);
          if (initial) {
            // A successor reservation can predate final predecessor checks.
            // A cold single-entry mount may only read a completed assignment.
            await guard.verify(signal);
            check(!channels.canceled);
            return 'verified';
          }
        }
        check(!channels.canceled);
        return owner.assign(value, signal);
      }, 'held', external);
    },
    async stop(value, external, ...extra) {
      if (extra.length || !(external instanceof AbortSignal) || external.aborted || !same(value, selector)) {
        return 'stop_unconfirmed';
      }
      channels.canceled = true;
      // Once confirmed, keep Stop independent of reader availability. An
      // unconfirmed replica cannot suspend the winner through the fallback.
      if (!channels.confirmed && !await within(async () => {
        await verifyChannel(configured);
        return true;
      }, false, external)) return 'stop_unconfirmed';
      return owner.stop(value, external);
    },
  });
  const operatorHandle = createOperatorReceiver({ url, credential, timeoutMs, now, release: visit.release },
    selector, bound);
  const closedCarrier = createWebhooks({ base: target.routing.base, stopped: () => true,
    timeoutMs: scope.timeoutMs, twilio: async (step, packet) => { await packet; return refusal(step); } });
  return { ...configured, owner: bound, operatorHandle, closedCarrier };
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
    ...(current.operatorHandle && { inspect: (...args) => current.owner.inspect(...args) }),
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
        // Check the new worker's clock against the old record window before
        // either reader can inspect its predecessor, including a cold Link.
        const requireCurrent = () => previous.scope.journal.requireRecords(guard.current(signal));
        const fresh = async () => {
          await guard.authority(signal);
          requireCurrent();
          const [start] = await Promise.all([
            selectedStart(next.reader, selection, now, timeoutMs, requireCurrent, false, prior),
            closed(previous, plan.route.opensAt, signal, requireCurrent),
          ]);
          linkFor(start, plan, next.keySecret);
          await guard.authority(signal);
          requireCurrent();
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
  // Select synchronously. An early keypad event must never acquire a later
  // timestamp by waiting for a channel check or a concurrent Link.
  const pending = () => current.channels && !current.channels.confirmed;
  return Object.freeze({ owner, advance,
    handle: request => pending() ? current.closedCarrier(request) : current.voice.handle(request),
    controlHandle: request => pending() ? new Response(null, { status: 403 }) : current.voice.controlHandle(request),
    ...(current.operatorHandle && { operatorHandle: request => current.operatorHandle(request),
      confirmMount: signal => confirmMount(current, signal) }) });
}

module.exports = { createDemoLine };
