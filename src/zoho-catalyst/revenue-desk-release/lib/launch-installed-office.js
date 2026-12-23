'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { exact, records } = require('./carrier-evidence');
const { matchesPaidAdmission, inWindow } = require('./launch-coverage');
const { activePaidService, eligibleCall, id, snapshot, time } = require('./launch-appointment-policy');

function requireProof(ok) {
  if (!ok) throw new Error('Installed office evidence unavailable.');
}

// These independently observed facts apply to callbacks and completed
// transfers. A status flag or an accepted bridge cannot prove which paid
// service originally admitted this particular call.
function paidCallReader(setup, options, otherReaders, now) {
  requireProof(exact(options, ['owner', 'origin', 'entryEvidenceKey', 'paidAcceptanceId',
    'termsVersion', 'readPaid', 'readAdmission', 'readCall']));
  const { readPaid, readAdmission, readCall } = options;
  const all = [readPaid, readAdmission, readCall, ...otherReaders];
  requireProof(all.every(fn => typeof fn === 'function') && new Set(all).size === all.length);
  const { binding, locationId } = setup.coverage;
  const { origin, entryEvidenceKey, paidAcceptanceId, termsVersion } = options;
  const { activationReference } = setup;
  requireProof(['direct_paid', 'reviewed_free_test'].includes(origin)
    && [entryEvidenceKey, paidAcceptanceId, termsVersion].every(id)
    && new Set([entryEvidenceKey, paidAcceptanceId, activationReference]).size === 3);
  const owner = snapshot(options.owner);
  const scope = Object.freeze({ binding, locationId, origin, entryEvidenceKey, paidAcceptanceId,
    termsVersion, activationReference });
  const service = Object.freeze({ companyId: binding.companyId, locationId,
    configurationVersion: binding.configurationVersion });

  return async function source(key, signal, allowEnded) {
    const { callId } = key;
    requireProof(same(key.binding, binding) && key.ruleVersion === setup.revision.ruleVersion && id(callId));
    let last = setup.observedAt, deadline = setup.validUntil;
    function clock() {
      signal.throwIfAborted();
      const t = now();
      requireProof(time(t) && t >= last && t < deadline);
      return (last = t);
    }
    function fresh(row, since) {
      requireProof(time(row.observedAt) && since <= row.observedAt && row.observedAt <= clock()
        && time(row.validUntil) && last < row.validUntil);
      deadline = Math.min(deadline, row.validUntil, row.observedAt + 60000);
    }
    const lookup = Object.freeze({ ...key, locationId, activationReference, callId });
    async function read(reader) {
      const since = clock();
      const [row] = records(snapshot(await reader(lookup, signal)), 1);
      requireProof(exact(row, ['key', 'data', 'observedAt', 'validUntil']) && same(row.key, lookup));
      fresh(row, since);
      return row.data;
    }
    async function observe() {
      const admission = await read(readAdmission);
      const since = clock();
      const [proof] = records(snapshot(await readPaid(service, signal)), 1);
      fresh(proof, since);
      requireProof(activePaidService(proof, owner, scope));
      const activeSince = Math.max(setup.effectiveAt, proof.service.startedAtMs);
      const call = await read(readCall);
      requireProof(eligibleCall(call, callId, activeSince, clock(), allowEnded)
        && matchesPaidAdmission(setup.coverage, admission, call, activeSince));
      return { call, admission, entry: proof.entry, acceptance: proof.acceptance, service: proof.service };
    }
    // The office or bridge read may outlast a withdrawal or competing save.
    // Keep the underlying paid facts private and the earlier expiry binding.
    const original = await observe();
    async function recheck() {
      requireProof(same(original, await observe()));
      return deadline;
    }
    return { call: original.call, validUntil: deadline, recheck };
  };
}

// Re-read the office decision after checking the call. An intervening
// correction invalidates the original confirmation, even on the same line.
function installedOfficeReview(setup, options, readers, now) {
  const other = [readers.readApproval, readers.readRelease, readers.readReview];
  if (readers.readAcceptance !== undefined) other.push(readers.readAcceptance);
  const source = paidCallReader(setup, options, other, now);
  return async function decision(key, signal) {
    let last = setup.observedAt, deadline = setup.validUntil, reviewedAt;
    async function review() {
      const since = now();
      requireProof(!signal.aborted && time(since) && since >= last && since < deadline);
      const value = snapshot(await readers.readReview(key, signal));
      requireProof(exact(value, ['scope', 'hours', 'area', 'serviceName', 'callId', 'decision'])
        && value.scope === setup.revision.scope && id(value.callId));
      const { observedAt, validUntil, ...decision } = value.decision;
      last = now();
      deadline = Math.min(deadline, validUntil);
      requireProof(!signal.aborted && time(last) && time(observedAt) && time(validUntil)
        && since <= observedAt && observedAt <= last && last < deadline);
      reviewedAt = observedAt;
      return { ...value, decision };
    }
    const first = await review();
    const initial = first.decision;
    const fallback = initial.nextAction === 'warm_transfer' && initial.callbackFallbackApproved === true
      && ['unavailable', 'unattempted'].includes(initial.transfer);
    const allowEnded = initial.urgency === 'routine' && initial.callbackApproved === true
      && initial.callbackQueueMonitored === true && (initial.nextAction === 'callback' || fallback);
    const current = await source(Object.freeze({ ...key, callId: first.callId }), signal, allowEnded);
    deadline = Math.min(deadline, current.validUntil);
    const matched = await review();
    requireProof(same(first, matched));
    deadline = Math.min(deadline, await current.recheck());
    const at = now();
    requireProof(!signal.aborted && time(at) && last <= at && at < deadline);
    const { hours, area, serviceName, decision, scope } = matched;
    if (decision.nextAction === 'warm_transfer' && decision.urgency !== 'immediate_danger') {
      requireProof(setup.transfer);
      const open = at => inWindow(setup.transfer.transferHours, at);
      // An on-duty office is not necessarily an approved transfer target
      // at this hour. Only the preset's explicit callback fallback can apply.
      if (decision.transfer === 'unattempted') {
        // Do not turn a later office closure into a missed live transfer,
        // or suggest a live transfer after the caller has already left.
        const ended = current.call.endedAtMs;
        if (decision.office === 'available' && !open(ended ?? at)) decision.office = 'unavailable';
        if (ended !== null) requireProof(decision.office === 'unavailable');
      }
      if (decision.transfer === 'connected') {
        requireProof(time(decision.connectedAt) && decision.connectedAt >= current.call.connectedAtMs
          && open(decision.connectedAt) && open(at));
      }
    }
    return { scope, hours, area, serviceName,
      decision: { ...decision, observedAt: reviewedAt, validUntil: deadline } };
  };
}

module.exports = { installedOfficeReview, paidCallReader };
