'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { isPilotActivation, rehearsalReference, independentEventRef } = require('./pilot-activation');
const { decidePilotCoverage } = require('./pilot-coverage');
const { sameHandling } = require('./coverage-rules');
const { exact, records, reference } = require('./carrier-evidence');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { assistedPilotScope, assistedAdmissionDigest, assistedReservation, createAssistedPilotConnections } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/pilot-connections');

const week = 168 * 3600000;
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15;
const iso = t => new Date(t).toISOString();
const result = (status, reason, entry, pickupBefore) => Object.freeze({ status, reason, liveAuthority: false,
  bookingEnabled: false, billingEnabled: false, ...(entry ? { entry, pickupBefore } : {}) });

function check(ok) {
  if (!ok) throw new Error('Assisted admission requires reconciliation.');
}

function matchedState(snapshot, activation, since, now, expectedConnections) {
  const { binding } = activation;
  const { startedAt, deploymentId, coverageMode } = binding;
  check(exact(snapshot, ['source', 'access', 'version', 'permissionRef', 'reportRef', 'noticeRef',
    'signedRef', 'readbackRef', 'deployment', 'stop', 'observedAt', 'validUntil',
    ...(expectedConnections ? ['pickup'] : [])])
    && snapshot.source === 'independent_readback' && snapshot.access === 'active'
    && snapshot.reportRef === activation.reportRef && snapshot.noticeRef === activation.noticeRef
    && snapshot.signedRef === activation.signedRef && snapshot.readbackRef === activation.readbackRef
    && snapshot.version === activation.version && reference(snapshot.permissionRef)
    && time(snapshot.observedAt) && time(snapshot.validUntil) && startedAt <= snapshot.observedAt
    && snapshot.observedAt <= now && now < Math.min(snapshot.validUntil, startedAt + week));
  // A durable Stop can precede the deployment update. Require a complete
  // independent lookup on every pass, including after the winning claim.
  const { stop } = snapshot;
  check(time(stop?.observedAt) && since <= stop.observedAt && stop.observedAt <= snapshot.observedAt
    && same(stop, { source: 'independent_stop_readback', complete: true, scope: binding.scope,
      deploymentId, activationRef: binding.activationRef, observedAt: stop.observedAt, at: null, reason: null }));
  const { countedCallKeys } = snapshot.deployment;
  check(same(snapshot.deployment, { deploymentId, row: { ROWID: activation.rowId }, activation: binding,
    coverageMode, actualStartAt: iso(startedAt), expiresAt: iso(startedAt + week), callLimit: 25,
    countedCallKeys, stoppedAt: null }));
  if (expectedConnections) {
    // The settled count can lag pickup. Require the host's independent
    // current membership and unresolved attempts in the very same snapshot
    // as Stop and permission. Do not pass expected members to the reader.
    const { pickup } = snapshot;
    const keys = records(pickup.connectedCallKeys, 24, 0);
    check(stop.observedAt === snapshot.observedAt
      && same(pickup, { source: 'independent_pickup_readback', complete: true, scope: binding.scope,
        deploymentId, activationRef: binding.activationRef, observedAt: snapshot.observedAt,
        unresolved: 0, connectedCallKeys: keys })
      && same([...keys].sort(), expectedConnections.map(c => 'call_' + c.callRef).sort()));
  }
  return snapshot;
}

// matchedState pins the deployment and approval. A fresh page may list
// the same settled conversations in a different order.
function sameAccess(before, after) {
  const prior = before.deployment.countedCallKeys;
  const next = after.deployment.countedCallKeys;
  return before.permissionRef === after.permissionRef && Array.isArray(next)
    && prior.length === next.length && same(new Set(prior), new Set(next));
}

function checkedApproval(offer, activation) {
  const { setup, route, limit } = offer;
  const { startedAt, activationRef } = activation.binding;
  check(setup.signedRef === activation.signedRef && setup.signedAt === activation.signedAt
    && setup.verifiedAt === activation.verifiedAt && setup.stagedAt === activation.stagedAt
    && setup.restoredAt === activation.restoredAt && activation.evidenceRef === rehearsalReference(offer)
    && route.approvedAt === activation.approvedAt && route.activationRef === activationRef
    && route.activeSince === startedAt && limit.startedAt === startedAt);
}

// Compare actual members, including calls not yet settled. A disconnected
// leg is retained in the ledger but cannot consume one of the test calls.
function checkedCount(rollup, limit) {
  check(rollup.reachedAt === null && !rollup.lateStart && rollup.connected === limit.connections.length);
  const positive = new Map();
  for (const row of rollup.rows) {
    const facts = JSON.parse(row.EVENT_DATA_JSON);
    if (facts.connectedAt !== null) positive.set(row.CALL_KEY.slice(5), facts);
  }
  for (const row of records(limit.connections, 24, 0)) {
    const facts = positive.get(row.callRef);
    check(facts && positive.delete(row.callRef) && facts.connectedAt === row.connectedAt
      && facts.recordedAt === row.recordedAt && facts.conversationRef === row.conversationRef);
  }
  check(!positive.size);
}

function checkedConsent(row, activation, offer, now) {
  check(exact(row, ['source', 'scope', 'callRef', 'activationRef', 'noticeRef', 'consentRef', 'sessionRef',
    'legRef', 'decision', 'noticeEndedAt', 'chosenAt', 'observedAt', 'validUntil'])
    && row.source === 'independent_readback' && row.decision === 'accepted'
    && same(row.scope, activation.binding.scope) && row.callRef === offer.callRef
    && row.activationRef === activation.binding.activationRef && row.noticeRef === activation.noticeRef
    && [row.consentRef, row.sessionRef, row.legRef].every(reference)
    && new Set([row.consentRef, row.sessionRef, row.legRef, row.callRef]).size === 4
    && [row.noticeEndedAt, row.chosenAt, row.observedAt, row.validUntil].every(time)
    && row.noticeEndedAt > (offer.call.ringEndedAt ?? offer.call.receivedAt)
    && row.chosenAt > row.noticeEndedAt && row.chosenAt <= row.observedAt
    && row.observedAt <= now && now < row.validUntil);
}

// An independent reread after the reservation can shorten the pickup
// window. A later worker must not reconstruct it from the older receipt.
function pickupWindow(seal, entry, owner, before) {
  return Object.freeze({ before, ref: seal('pickup_window', entry.admissionDigest,
    entry.callKey, owner.ROWID, owner.PAYLOAD_FINGERPRINT, before) });
}

/**
 * Development only. The trusted adapter must serialize the admission with
 * Stop, exclusive consent, route version, the original expiry and connected
 * count. Enforce pickupBefore as an exclusive limit at the receiver, along
 * with all current conditions. A shorter refreshed grant always wins.
 * Only the independent physical winner can be reconciled after a lost
 * response. Neither a lookup nor an existing claim reopens a media path.
 */
function createPilotAdmission({ plan, activation, options, readState, readOffer, readConsent, claim, timeoutMs = 5000 }) {
  check(isPilotActivation(activation, plan) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000
    && [readState, readOffer, readConsent, claim, options.now].every(fn => typeof fn === 'function')
    && new Set([readState, readOffer, readConsent, claim]).size === 4);
  const { binding } = activation;
  const scope = assistedPilotScope(binding);
  const { now, seal, find, keyFor, receipt, immutable } = options;
  // Only the admission reader treats a missing connection this way. The
  // ledger looks up each reservation omitted from the marker page by its
  // exact key. A spent attempt with no result could be the final pickup.
  // Preserve ordinary in-flight reservations and let the original worker
  // independently settle a known pickup or disconnect.
  const ledger = createAssistedPilotConnections({ ...options, async find(key) {
    const row = await find(key);
    if (row === null) check(await find(keyFor('settlement_attempt', key)) === null);
    return row;
  } }, binding);

  return async function admit(callRef) {
    const controller = new AbortController();
    let attempted = false;
    try {
      return await bounded(async () => {
        const { signal } = controller;
        let last = now(), deadline = Math.min(last + timeoutMs, binding.startedAt + week);
        function clock() {
          const at = now();
          check(!signal.aborted && time(at) && time(last) && at >= last && at < deadline);
          return (last = at);
        }
        check(independentEventRef(activation, callRef));
        clock();
        const lookup = Object.freeze({ binding, callRef });
        const current = async expectedConnections => {
          const since = clock();
          const snapshot = await readState(binding, signal, expectedConnections ? 'pickup' : 'admission');
          const state = matchedState(snapshot, activation, since, clock(), expectedConnections);
          deadline = Math.min(deadline, state.validUntil);
          return structuredClone(state);
        };
        const before = await current();
        const offer = structuredClone(await readOffer(lookup, signal));
        check(offer?.callRef === callRef);
        const decision = decidePilotCoverage(plan, offer, clock());
        if (decision.disposition !== 'admission_required') return result(decision.disposition, decision.reason);
        checkedApproval(offer, activation);
        deadline = Math.min(deadline, offer.call.validUntil, offer.route.validUntil, offer.setup.validUntil,
          offer.followUp.validUntil, offer.limit.validUntil);
        const consent = structuredClone(await readConsent(lookup, signal));
        checkedConsent(consent, activation, offer, clock());
        deadline = Math.min(deadline, consent.validUntil);
        const { sessionRef, legRef, consentRef } = consent;
        const callKey = 'call_' + callRef;
        const admissionRef = seal('admission', binding.deploymentId, callRef);
        const admission = Object.freeze({ scope, admissionRef, sessionRef, legRef, consentRef,
          noticeRef: activation.noticeRef, permissionRef: before.permissionRef, signedRef: activation.signedRef,
          observedRef: seal('offer', callRef, offer.call.receivedAt, offer.call.staff, offer.call.ringEndedAt) });
        const admissionDigest = assistedAdmissionDigest(binding, admission);
        const entry = Object.freeze({ admission, admissionDigest, callKey, correlationId: seal('correlation', callRef) });
        const original = async () => {
          const row = await find(admissionRef);
          clock();
          if (row === null) return null;
          const committedAt = Date.parse(row.PROCESSED_AT);
          check(/^[1-9][0-9]*$/.test(String(row.ROWID)) && committedAt >= consent.chosenAt && committedAt <= last);
          const { pickupBefore } = JSON.parse(row.EVENT_DATA_JSON);
          check(time(pickupBefore) && pickupBefore > committedAt
            && pickupBefore <= Math.min(committedAt + 60000, binding.startedAt + week));
          const data = assistedReservation(entry, iso(committedAt), pickupBefore);
          immutable(row, receipt(entry, 'admission', admissionRef, data, data.committedAt));
          return row;
        };
        if (await original()) return result('duplicate', 'original_owner');
        const seen = await ledger.read(before.deployment);
        checkedCount(seen, offer.limit);
        // Consent belongs to one call, including an abandoned or disconnected
        // one. The conditional writer must also enforce this across races.
        const identifiers = new Set([admissionRef, sessionRef, legRef, consentRef]);
        check(identifiers.size === 4);
        for (const [key, item] of seen.reservations) {
          if (key !== admissionRef) {
            check(![key, item.sessionRef, item.legRef, item.consentRef].some(value => identifiers.has(value)));
          }
        }
        const active = await current(offer.limit.connections);
        check(sameAccess(before, active)
          && active.observedAt >= Math.max(before.observedAt, offer.limit.observedAt, consent.observedAt));
        const at = clock();
        check(decidePilotCoverage(plan, offer, at).disposition === 'admission_required');
        // A reservation can span at most one calendar minute boundary.
        // Stop before the first different rule, even if the line stays open.
        const next = at - at % 60000 + 60000;
        if (next < deadline && !sameHandling(plan, at, next)) deadline = next;
        const data = assistedReservation(entry, iso(at), deadline);
        const row = receipt(entry, 'admission', admissionRef, data, data.committedAt);
        attempted = true;
        let write;
        try {
          write = await claim({ row: structuredClone(row), expected: active, entry, deadline,
            expectedConnections: seen.connected, expectedConsent: structuredClone(consent),
            expectedOffer: structuredClone(offer) }, signal);
        } catch { /* Never resubmit. Read the exact original admission once. */ }
        const winner = await original();
        check(winner && write && same(write.row, winner) && typeof write.inserted === 'boolean');
        if (!write.inserted) return result('duplicate', 'original_owner');
        check(winner.PROCESSED_AT === data.committedAt);

        // A winning reservation is not permission to answer. Staff may
        // have picked up or another call may have reached the limit.
        const since = clock();
        const pickup = structuredClone(await readOffer(lookup, signal));
        check(decidePilotCoverage(plan, pickup, clock()).disposition === 'admission_required'
          && pickup.call.observedAt >= since && same(pickup.call, { ...offer.call,
            observedAt: pickup.call.observedAt, validUntil: pickup.call.validUntil }));
        checkedApproval(pickup, activation);
        deadline = Math.min(deadline, pickup.call.validUntil, pickup.route.validUntil, pickup.setup.validUntil,
          pickup.followUp.validUntil, pickup.limit.validUntil);
        const consentSince = clock();
        const refreshed = structuredClone(await readConsent(lookup, signal));
        checkedConsent(refreshed, activation, pickup, clock());
        check(refreshed.observedAt >= consentSince && same(refreshed, { ...consent, observedAt: refreshed.observedAt,
          validUntil: refreshed.validUntil }));
        deadline = Math.min(deadline, refreshed.validUntil);
        // A different call can spend a pickup attempt while the offer or
        // consent is refreshed. Reconcile the ledger after both reads.
        const latest = await ledger.read(active.deployment);
        check(same(latest.reservations.get(admissionRef), data));
        checkedCount(latest, pickup.limit);
        const final = await current(pickup.limit.connections);
        check(sameAccess(active, final)
          && decidePilotCoverage(plan, pickup, clock()).disposition === 'admission_required');
        const released = Object.freeze({ ...entry, pickup: pickupWindow(seal, entry, winner, deadline) });
        return result('admitted', decision.reason, released, deadline);
      }, timeoutMs);
    } catch {
      return attempted ? result('reconcile', 'admission_unconfirmed') : result('hold', 'evidence_unavailable');
    } finally { controller.abort(); }
  };
}

module.exports = { createPilotAdmission, checkedApproval, pickupWindow };
