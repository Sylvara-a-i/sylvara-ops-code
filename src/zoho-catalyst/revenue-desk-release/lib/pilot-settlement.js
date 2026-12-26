'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { isPilotActivation, independentEventRef } = require('./pilot-activation');
const { pickupWindow } = require('./pilot-admission');
const { exact, reference } = require('./carrier-evidence');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { createAssistedPilotConnections, assistedAdmissionDigest, assistedReservation } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/pilot-connections');

const iso = t => new Date(t).toISOString();
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const physical = row => /^[1-9][0-9]*$/.test(String(row?.ROWID));
const result = status => Object.freeze({ status, liveAuthority: false, deliveryEnabled: false,
  bookingEnabled: false, billingEnabled: false });

function check(ok) {
  if (!ok) throw new Error('Assisted call settlement requires reconciliation.');
}

function checkedEntry(input, activation, options) {
  const released = Object.hasOwn(input, 'pickup');
  check(exact(input, ['admission', 'admissionDigest', 'callKey', 'correlationId', ...(released ? ['pickup'] : [])])
    && (!released || exact(input.pickup, ['before', 'ref']))
    && exact(input.admission, ['scope', 'admissionRef', 'sessionRef', 'legRef', 'consentRef',
      'noticeRef', 'permissionRef', 'signedRef', 'observedRef']));
  const { admissionDigest, callKey, correlationId } = input;
  check(typeof callKey === 'string');
  // A cold reader may return the same fields in a different order. Keep
  // the nested terminal projection stable across those replays.
  const { scope, admissionRef, sessionRef, legRef, consentRef, noticeRef, permissionRef, signedRef, observedRef } =
    input.admission;
  const admission = Object.freeze({ scope, admissionRef, sessionRef, legRef, consentRef, noticeRef,
    permissionRef, signedRef, observedRef });
  const { binding } = activation;
  const callRef = callKey.slice(5);
  check(independentEventRef(activation, callRef) && callKey === 'call_' + callRef
    && correlationId === options.seal('correlation', callRef)
    && admission.admissionRef === options.seal('admission', binding.deploymentId, callRef)
    && admission.signedRef === activation.signedRef && admission.noticeRef === activation.noticeRef
    && reference(admission.observedRef) && reference(admission.permissionRef)
    && assistedAdmissionDigest(binding, admission) === admissionDigest);
  const pickup = released ? Object.freeze({ ...input.pickup }) : null;
  return Object.freeze({ admission, admissionDigest, callKey, correlationId, pickup });
}

// A stopped line can still owe settlement for an admitted call. A manual
// Stop wins a tie. The automatic count permits simultaneous in-flight calls.
function checkState(state, activation, permissionRef, since, at) {
  const { binding, version, reportRef, signedRef, noticeRef, readbackRef } = activation;
  const { scope, deploymentId, activationRef } = binding;
  const { deployment, stop, observedAt, validUntil } = state;
  check(same(state, { source: 'independent_readback', access: 'active', version, reportRef, signedRef,
    noticeRef, readbackRef, permissionRef, deployment, stop, observedAt, validUntil })
    && deployment.row.ROWID === activation.rowId && same(deployment.activation, binding)
    && (deployment.stoppedAt === null || Date.parse(deployment.stoppedAt) <= observedAt)
    && [observedAt, validUntil, stop.observedAt].every(time) && since <= stop.observedAt
    && stop.observedAt <= observedAt && observedAt <= at && at < validUntil
    && same(stop, { source: 'independent_stop_readback', complete: true, scope, deploymentId, activationRef,
      observedAt: stop.observedAt, at: stop.at, reason: stop.reason })
    && (stop.at === null ? stop.reason === null : time(stop.at) && binding.startedAt <= stop.at
      && stop.at <= stop.observedAt && ['client_requested_stop', 'sylvara_stopped', 'technical_failure'].includes(stop.reason)));
}

function checkCutoff({ deployment, stop }, seen, committedAt, connectedAt) {
  const expiry = Date.parse(deployment.expiresAt);
  const cutoff = Math.min(expiry, stop.at ?? Infinity, seen.reachedAt ?? Infinity);
  check(!seen.lateStart && committedAt < cutoff
    && (deployment.stoppedAt === null || deployment.stoppedAt === iso(cutoff))
    && (connectedAt === null || connectedAt < expiry && connectedAt < (stop.at ?? Infinity)
      && connectedAt <= (seen.reachedAt ?? Infinity)));
}

/**
 * Reviewed Development only. Observe pickup immediately. A later terminal
 * can account for an early disconnect, never invent a missed pickup.
 * The trusted writer must atomically match the state, original reservation,
 * observation and deadline, then append once. Only a positive terminal adds
 * its key to the deployment in that same transaction. No routing effects.
 */
function createPilotSettlement({ plan, activation, options, readState, readConnection, readTerminal, commit,
  timeoutMs = 5000 }) {
  const adapters = [readState, readConnection, readTerminal, commit];
  check(isPilotActivation(activation, plan) && adapters.every(fn => typeof fn === 'function')
    && new Set(adapters).size === adapters.length && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  const { binding } = activation;
  const { store, table, seal, scope, keyFor, receipt, immutable, find, findTerminal, now } = options;
  const history = createAssistedPilotConnections(options, binding);

  async function run(input, terminal) {
    const controller = new AbortController();
    const { signal } = controller;
    let attempted;
    try {
      return await bounded(async () => {
        const entry = checkedEntry(input, activation, options);
        const { admission, admissionDigest, callKey } = entry;
        const { admissionRef, sessionRef, legRef, permissionRef } = admission;
        const lookup = Object.freeze({ binding, callRef: callKey.slice(5) });
        let last = now(), deadline = last + timeoutMs;
        function clock() {
          const at = now();
          check(!signal.aborted && time(last) && time(at) && last <= at && at < deadline);
          return (last = at);
        }
        async function current() {
          const since = clock();
          const state = structuredClone(await readState(binding, signal));
          checkState(state, activation, permissionRef, since, clock());
          deadline = Math.min(deadline, state.validUntil);
          return state;
        }
        const before = await current();
        const owner = structuredClone(await find(admissionRef));
        const committedAt = Date.parse(owner.PROCESSED_AT);
        const { pickupBefore } = JSON.parse(owner.EVENT_DATA_JSON);
        check(physical(owner) && time(committedAt) && committedAt <= clock());
        immutable(owner, receipt(entry, 'admission', admissionRef,
          assistedReservation(entry, iso(committedAt), pickupBefore), iso(committedAt)));
        // A reservation without a final grant can account for an abandoned
        // call, but it cannot establish that a pickup was permitted.
        const { pickup } = entry;
        if (pickup) {
          check(time(pickup.before) && committedAt < pickup.before && pickup.before <= pickupBefore
            && same(pickup, pickupWindow(seal, entry, owner, pickup.before)));
        } else check(terminal);
        const admissionSeal = seal('committed', owner.ROWID, owner.PAYLOAD_FINGERPRINT);
        async function original() {
          check(same(owner, await find(admissionRef)));
          clock();
          return { committedAt, admissionSeal };
        }
        let facts;
        async function observe() {
          const since = clock();
          facts = structuredClone(await (terminal ? readTerminal : readConnection)(lookup, signal));
          const { connectedAt, conversationRef, observedAt, validUntil, endedAt, callId, sourceEvidenceId } = facts;
          const connected = connectedAt !== null;
          const status = terminal ? (connected ? 'completed' : 'disconnected') : 'connected';
          check(same(facts, { source: 'independent_readback', status, scope, admissionRef, admissionDigest, admissionSeal,
            sessionRef, legRef, connectedAt, conversationRef, observedAt, validUntil,
            ...(terminal ? { endedAt, callId, sourceEvidenceId } : {}) })
            && [observedAt, validUntil].every(time) && since <= observedAt && observedAt <= clock() && last < validUntil
            && (connected ? reference(conversationRef) && time(connectedAt) && committedAt <= connectedAt
              && connectedAt <= observedAt : terminal && conversationRef === null));
          deadline = Math.min(deadline, validUntil);
          if (terminal) check(time(endedAt) && endedAt >= (connectedAt ?? committedAt) && endedAt <= observedAt
            && (connected ? id(callId) && id(sourceEvidenceId) : callId === null && sourceEvidenceId === null));
          return facts;
        }

        function attemptFor(row, at) {
          return receipt(entry, 'settlement_attempt', keyFor('settlement_attempt', row.EVENT_KEY),
            { scope, admissionDigest, admissionSeal, target: row.EVENT_KEY,
              fingerprint: row.PAYLOAD_FINGERPRINT, recordedAt: row.RECEIVED_AT }, iso(at));
        }
        async function verifyAttempt(row) {
          const claim = await find(keyFor('settlement_attempt', row.EVENT_KEY));
          // The existing gateway can have witnessed pickup independently.
          if (claim === null && attempted !== row.EVENT_KEY && row.RECEIPT_KIND === options.kind) return;
          const at = Date.parse(claim.RECEIVED_AT);
          check(physical(claim) && Date.parse(row.RECEIVED_AT) <= at && at <= clock());
          immutable(claim, attemptFor(row, at));
        }

        // A lost reply may leave a durable winner or just the attempt.
        // Only the original winner can write. A cold replay reads it back.
        async function append(row, connection = null) {
          attempted = row.EVENT_KEY;
          if (await find(keyFor('settlement_attempt', attempted)) !== null) return;
          const attempt = attemptFor(row, clock());
          const claim = await store.insertUnique(table, 'EVENT_KEY', attempt, ['PAYLOAD_FINGERPRINT']);
          if (claim?.inserted !== true) return;
          const winner = await find(attempt.EVENT_KEY);
          check(physical(winner) && same(winner, claim.row));
          immutable(winner, attempt);
          const expected = await current();
          const seen = await history.read(expected.deployment);
          checkCutoff(expected, seen, committedAt, facts.connectedAt);
          check(!expected.deployment.countedCallKeys.includes(callKey) && await findTerminal(entry) === null);
          if (connection) check(same(connection, await find(connection.EVENT_KEY)));
          await original();
          try {
            await commit(structuredClone({ row, winner, expected, owner, facts, connection, deadline,
              countKey: connection && facts.connectedAt !== null ? callKey : null }), signal);
          } catch { /* Confirm the independently observed outcome below. Never submit again. */ }
        }

        const ledger = createAssistedPilotConnections({ ...options, now: clock, store: {
          queryBounded: (...args) => store.queryBounded(...args),
          insertUnique: (target, key, row) => {
            check(target === table && key === 'EVENT_KEY' && row.EVENT_KEY === keyFor('connection', callKey));
            return append(row);
          },
        } }, binding);
        const known = await history.read(before.deployment);
        checkCutoff(before, known, committedAt, null);
        const proof = await original();
        if (!terminal) {
          const observed = await ledger.confirm(entry, {
            original, approvedDeployment: async () => (await current()).deployment,
            observeConnection: observe, maxAgeMs: timeoutMs,
            readHold: async () => {
              const { stop } = await current();
              return stop.at === null ? null : { RECEIVED_AT: iso(stop.at) };
            },
          });
          check(observed);
        } else {
          await observe();
          if (facts.connectedAt === null) await ledger.disconnect(entry, proof, facts, known.rows);
        }

        const { connectedAt, conversationRef, endedAt, callId, sourceEvidenceId } = facts;
        const connected = connectedAt !== null;
        const state = await current();
        const seen = await history.read(state.deployment);
        checkCutoff(state, seen, committedAt, connectedAt);
        const marker = seen.rows.find(row => row.CALL_KEY === callKey);
        check(physical(marker) && same(marker, await find(marker.EVENT_KEY)));
        const recordedAt = ledger.matches(marker, entry, proof, facts);
        check(!connected || (pickup && connectedAt < pickup.before));
        await verifyAttempt(marker);
        await original();
        if (!terminal) return result('observed');

        const key = keyFor('terminal', admissionRef);
        const data = { scope, admission, admissionDigest, admissionSeal,
          connectedAt, conversationRef, endedAt, callId, sourceEvidenceId };
        const prior = await findTerminal(entry);
        if (prior === null) await append(receipt(entry, 'terminal', key, data, iso(clock())), marker);
        const saved = await findTerminal(entry);
        const at = Date.parse(saved.RECEIVED_AT);
        check(physical(saved) && (prior === null || same(saved, prior)) && same(saved, await find(key))
          && at >= Math.max(recordedAt, endedAt) && at <= clock());
        immutable(saved, receipt(entry, 'terminal', key, data, iso(at)));
        await verifyAttempt(saved);
        const latest = await current();
        const complete = await history.read(latest.deployment);
        checkCutoff(latest, complete, committedAt, connectedAt);
        check(latest.deployment.countedCallKeys.includes(callKey) === connected);
        await ledger.settled(entry, proof, data, saved, complete.rows);
        await original();
        return result('settled');
      }, timeoutMs);
    } catch { return result(attempted ? 'reconcile' : 'hold'); }
    finally { controller.abort(); }
  }

  return Object.freeze({ observe: entry => run(entry, false), settle: entry => run(entry, true) });
}

module.exports = { createPilotSettlement };
