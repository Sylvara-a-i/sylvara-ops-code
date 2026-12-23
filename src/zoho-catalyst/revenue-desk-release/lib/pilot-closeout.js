'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { isPilotActivation, independentCallRef } = require('./pilot-activation');
const { checkedApproval } = require('./pilot-admission');
const { isOfficeSnapshot, isCurrentOfficeSnapshot } = require('./office-follow-through');
const { exact, reference, records } = require('./carrier-evidence');
const { reviewPilotTraffic } = require('./pilot-results-review');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { createAssistedPilotConnections, assistedAdmissionDigest, assistedReservation } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/pilot-connections');

const time = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15;
const iso = t => new Date(t).toISOString();

function check(ok) {
  if (!ok) throw new Error('Assisted closeout requires reconciliation.');
}

// The scoped gateway lookup and the independently read office history
// must name the same physical admission and its one terminal observation.
// Include disconnected legs in settlement, never in the call allowance.
async function matchTerminal(options, ledger, activation, history, row, known, positives) {
  const { scope, seal, find, findTerminal, receipt, immutable } = options;
  const { binding } = activation;
  const callKey = row.CALL_KEY;
  const callRef = callKey.slice(5);
  check(independentCallRef(activation, callRef) && history.returnCheck.callRef !== callRef);
  const admissionRef = seal('admission', binding.deploymentId, callRef);
  const owner = await find(admissionRef);
  const { admissionDigest, admissionSeal, connectedAt, conversationRef, recordedAt } = JSON.parse(row.EVENT_DATA_JSON);
  const committedAt = Date.parse(owner.PROCESSED_AT);
  const correlationId = seal('correlation', callRef);
  const identity = { callKey, correlationId };
  const { pickupBefore } = JSON.parse(owner.EVENT_DATA_JSON);
  check(seal('committed', owner.ROWID, owner.PAYLOAD_FINGERPRINT) === admissionSeal);

  const terminal = await findTerminal({ ...identity, admission: { admissionRef } });
  const data = JSON.parse(terminal.EVENT_DATA_JSON);
  const { admission, endedAt, callId, sourceEvidenceId } = data;
  const at = Date.parse(terminal.RECEIVED_AT);
  check(admission.admissionRef === admissionRef && admission.signedRef === activation.signedRef
    && admission.noticeRef === activation.noticeRef && reference(admission.permissionRef)
    && assistedAdmissionDigest(binding, admission) === admissionDigest
    && time(endedAt) && endedAt >= (connectedAt ?? committedAt) && endedAt <= at && at <= history.settledAt);
  const first = assistedReservation({ admission, admissionDigest }, iso(committedAt), pickupBefore);
  immutable(owner, receipt(identity, 'admission', admissionRef, first, first.committedAt));
  const key = options.keyFor('terminal', admissionRef);
  immutable(terminal, receipt(identity, 'terminal', key, { scope, admission, admissionDigest, admissionSeal,
    connectedAt, conversationRef, endedAt, callId, sourceEvidenceId }, iso(at)));
  await ledger.settled({ ...identity, admission, admissionDigest }, { admissionSeal }, data, terminal, known);
  const stamp = { callKey, receiptId: terminal.ROWID, fingerprint: terminal.PAYLOAD_FINGERPRINT, observedAt: at };
  check(/^[1-9][0-9]*$/.test(String(stamp.receiptId)));
  if (connectedAt === null) {
    check(callId === null && sourceEvidenceId === null && !positives.has(callRef));
    return stamp;
  }
  const item = positives.get(callRef);
  check(item && positives.delete(callRef) && item.admissionDigest === admissionDigest
    && item.admittedAt === committedAt && item.connectedAt === connectedAt && item.recordedAt === recordedAt
    && item.conversationRef === conversationRef && item.connectedMs === endedAt - connectedAt
    && item.callId === callId && item.sourceEvidenceId === sourceEvidenceId);
  // A missing trace stays unknown in the comparison. Never use a different
  // caller's route observation to give this connection a more favorable origin.
  if (item.offer !== null) {
    checkedApproval(item.offer, activation);
    const { receivedAt, staff, ringEndedAt } = item.offer.call;
    check(admission.observedRef === seal('offer', callRef, receivedAt, staff, ringEndedAt));
  }
  return stamp;
}

async function matchedLedger(options, ledger, activation, closure, clock) {
  const { history, deployment, manualStop } = closure;
  check(independentCallRef(activation, history.returnCheck.callRef));
  // An earlier customer or operator Stop wins even if the installation
  // still advertises permission or a webhook arrives at the former limit.
  if (manualStop !== null) {
    check(time(manualStop.at) && manualStop.at >= history.stoppedAt && manualStop.at <= history.observedAt
      && same(manualStop, { source: 'independent_stop_readback', scope: activation.binding.scope,
        deploymentId: activation.binding.deploymentId, activationRef: activation.binding.activationRef,
        at: manualStop.at, reason: manualStop.reason })
      && ['client_requested_stop', 'sylvara_stopped', 'technical_failure'].includes(manualStop.reason)
      && history.connections.every(row => row.connectedAt < manualStop.at));
  }
  if (!['call_limit_reached', 'seven_day_limit_reached'].includes(history.stopReason)) {
    check(manualStop?.at === history.stoppedAt && manualStop.reason === history.stopReason);
  }
  check(deployment.row.ROWID === activation.rowId && deployment.stoppedAt === iso(history.stoppedAt)
    && history.signedRef === activation.signedRef && history.activationRef === activation.binding.activationRef
    && history.activeSince === activation.binding.startedAt);
  const seen = await ledger.read(deployment, undefined, history.stoppedAt);
  clock();
  check(!seen.lateStart && seen.connected === deployment.countedCallKeys.length
    && seen.connected === history.connections.length && seen.connected <= seen.rows.length);
  // A stale empty event page is not evidence of an idle test. Compare
  // every admission, including dropped calls, with the independent closure.
  const count = seen.reservations.size;
  const refs = new Set(records(closure.admissionRefs, count, count));
  check(refs.size === count && same(refs, new Set(seen.reservations.keys())));
  const positives = new Map(records(history.connections, seen.connected, seen.connected).map(item => [item.callRef, item]));
  check(positives.size === seen.connected);
  // Keep the read fan-out bounded even in an overrun.
  const stamps = [];
  for (let i = 0; i < seen.rows.length; i += 4) {
    stamps.push(...await Promise.all(seen.rows.slice(i, i + 4).map(row =>
      matchTerminal(options, ledger, activation, history, row, seen.rows, positives))));
    clock();
  }
  check(!positives.size);
  return { seen, stamps };
}

/**
 * A read-only Development Results Review. The trusted host supplies separate
 * closure and audience readers, never a send client. Recheck the original
 * partition after the office join to catch late settlement or revocation.
 */
async function reviewPilotCloseout(office, { plan, activation, options, readClosure, readAudience, timeoutMs = 5000 }) {
  const controller = new AbortController();
  try {
    check(isOfficeSnapshot(office) && isPilotActivation(activation, plan)
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000
      && typeof readClosure === 'function' && typeof readAudience === 'function' && readClosure !== readAudience);
    const { binding, signedRef, reportRef } = activation;
    const ledger = createAssistedPilotConnections(options, binding);
    const lookup = Object.freeze({ binding, periodId: office.periodId });
    const { signal } = controller;
    let last = options.now();
    let deadline = Math.min(last + timeoutMs, office.validUntil);
    function clock() {
      const t = options.now();
      check(!signal.aborted && time(t) && time(last) && last <= t && t < deadline);
      return (last = t);
    }
    async function read(reader) {
      const since = clock();
      const row = structuredClone(await reader(lookup, signal));
      const { observedAt, validUntil, ...value } = row;
      check(row.source === 'independent_readback' && time(observedAt) && since <= observedAt
        && observedAt <= clock() && time(validUntil) && last < validUntil);
      deadline = Math.min(deadline, validUntil);
      return value;
    }
    async function audience() {
      const record = await read(readAudience);
      check(reference(record.permissionRef) && same(record, { source: 'independent_readback',
        access: 'approved', permissionRef: record.permissionRef, scope: plan.scope, reportRef, signedRef,
        periodId: office.periodId, officeVersion: office.version, activationRef: binding.activationRef }));
      return record;
    }
    return await bounded(async () => {
      const approved = await audience();
      const closure = await read(readClosure);
      check(exact(closure, ['source', 'deployment', 'history', 'restoration', 'manualStop', 'admissionRefs'])
        && closure.restoration === 'verified' && time(closure.history.validUntil));
      deadline = Math.min(deadline, closure.history.validUntil);
      const before = await matchedLedger(options, ledger, activation, closure, clock);
      const result = await reviewPilotTraffic(office, plan, closure.history, clock);
      check(same(closure, await read(readClosure))
        && same(before, await matchedLedger(options, ledger, activation, closure, clock))
        && await isCurrentOfficeSnapshot(office) && same(approved, await audience()));
      clock();
      return Object.freeze({ ...result, liveAuthority: false, deliveryEnabled: false,
        bookingEnabled: false, billingEnabled: false });
    }, timeoutMs);
  } catch { return null; }
  finally { controller.abort(); }
}

module.exports = { reviewPilotCloseout };
