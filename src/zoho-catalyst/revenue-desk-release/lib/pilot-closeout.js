'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { canonicalJson, hashBytes } = require('./release-manifest');
const { validReviewOwner } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { isPilotActivation, independentEventRef } = require('./pilot-activation');
const { checkedApproval } = require('./pilot-admission');
const { pilotCallbackDue, missedShift } = require('./pilot-callback-clock');
const { isOfficeSnapshot, isCurrentOfficeSnapshot, matchesPilotAssignment } = require('./office-follow-through');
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
async function matchTerminal(options, ledger, activation, history, row, known, positives, receipts) {
  const { scope, seal, find, findTerminal, receipt, immutable } = options;
  const { binding } = activation;
  const callKey = row.CALL_KEY;
  const callRef = callKey.slice(5);
  check(independentEventRef(activation, callRef));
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
  // A dropped leg still owns its reservation. Its identifiers cannot
  // establish a new call, independent handoff or attended meeting.
  for (const ref of [callRef, admissionRef, admissionDigest, admissionSeal, admission.sessionRef, admission.legRef,
    admission.consentRef, admission.permissionRef, admission.observedRef]) receipts.add(ref);
  for (const prior of [owner, row, terminal]) {
    receipts.add(prior.EVENT_KEY).add(prior.CORRELATION_ID).add(prior.PAYLOAD_FINGERPRINT);
  }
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
  check(independentEventRef(activation, history.returnCheck.callRef));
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
    && history.evidenceRevision === activation.evidenceRevision && history.signedRef === activation.signedRef
    && history.activationRef === activation.binding.activationRef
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
  const receipts = new Set([options.scope]);
  for (let i = 0; i < seen.rows.length; i += 4) {
    stamps.push(...await Promise.all(seen.rows.slice(i, i + 4).map(row =>
      matchTerminal(options, ledger, activation, history, row, seen.rows, positives, receipts))));
    clock();
  }
  check(!positives.size && !receipts.has(history.returnCheck.callRef));
  return { seen, stamps, receipts };
}

// An office projection can be internally consistent and still disagree
// with the signed assignment. Match the first queue entry per issue,
// independently of the editable office snapshot and later human claims.
function reviewHandoffs(plan, office, activation, handoffs, observedAt, evidence) {
  const { ownerId, backupOwnerId, inboxRef } = plan.followUp;
  const { activationRef } = activation.binding;
  const calls = new Map(office.calls.map(call => [call.callId, call]));
  const pending = new Map(office.requests.map(r => [r.requestId, r]));
  const attention = [];
  for (const id of calls.keys()) evidence.add(id);
  for (const r of pending.values()) {
    evidence.add(r.requestId);
    for (const event of r.history) evidence.add(event.evidenceId);
  }
  const summary = { requests: pending.size, queueDelayed: 0, queueUnknown: 0, inboxFailed: 0, inboxUnknown: 0 };
  for (const row of records(handoffs, pending.size, pending.size)) {
    const { requestId, callId, sourceEvidenceId, firstSavedAt, staffedThrough, dueAt, visibleAt, inbox } = row;
    const r = pending.get(requestId);
    const call = calls.get(callId);
    const original = call?.history.find(event => event.action === r?.category);
    check(r && pending.delete(requestId) && r.callIds[0] === callId && call.requestId === requestId
      && original.evidenceId === sourceEvidenceId && independentEventRef(activation, row.assignmentRef)
      && !evidence.has(row.assignmentRef) && same(row, { source: 'independent_assignment_readback',
        assignmentRef: row.assignmentRef, routeRef: plan.routeRef, activationRef, requestId, callId, sourceEvidenceId,
        ownerId, backupOwnerId, firstSavedAt, staffedThrough, dueAt, visibleAt, inbox })
      && time(firstSavedAt) && original.at <= firstSavedAt && firstSavedAt <= observedAt
      && time(dueAt) && dueAt === pilotCallbackDue(plan, firstSavedAt, staffedThrough));
    evidence.add(row.assignmentRef);
    // Only the original active call can supply a live save. A later
    // reclassification is an approved office event with its own clock.
    check((original.source === 'call' ? firstSavedAt <= call.connectedAt + call.connectedMs : firstSavedAt === original.at)
      && matchesPilotAssignment(r, plan.followUp, firstSavedAt, dueAt));
    const flags = [];
    if (visibleAt === null) flags.push('queueUnknown');
    else {
      check(time(visibleAt) && firstSavedAt <= visibleAt && visibleAt <= observedAt);
      if (visibleAt > r.dueAt || missedShift(plan.businessHours, original.at, visibleAt)) flags.push('queueDelayed');
    }
    if (!inboxRef) check(inbox === null);
    else if (inbox === null) flags.push('inboxUnknown');
    else {
      // A later delivery timestamp alone cannot establish that the
      // original alert waited for verified storage.
      const { receiptRef, outcome, saveVerifiedAt, submittedAt, at } = inbox;
      check(independentEventRef(activation, receiptRef) && !evidence.has(receiptRef) && ['delivered', 'failed'].includes(outcome)
        && time(saveVerifiedAt) && time(submittedAt) && time(at)
        && firstSavedAt <= saveVerifiedAt && saveVerifiedAt < submittedAt && submittedAt <= at && at <= observedAt
        && same(inbox, { inboxRef, receiptRef, outcome, saveVerifiedAt, submittedAt, at }));
      evidence.add(receiptRef);
      if (outcome === 'failed') flags.push('inboxFailed');
    }
    for (const name of flags) summary[name]++;
    if (flags.length) attention.push(Object.freeze({ requestId, ownerId: r.ownerId,
      backupOwnerId: r.backupOwnerId, dueAt: r.dueAt, flags: Object.freeze(flags) }));
  }
  return { totals: Object.freeze(summary), attention: Object.freeze(attention) };
}

// Both reviews expire with the shortest permission or office read. Never
// reuse the signed plan with a different location, line or start.
async function readPilotOffice(office, plan, activation, now, timeoutMs, verify) {
  const controller = new AbortController();
  try {
    check(isOfficeSnapshot(office) && isPilotActivation(activation, plan)
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
    const { binding } = activation;
    check(same(office.scope, plan.scope) && office.startAt === binding.startedAt
      && office.lineRef === plan.mainRef && office.scheduleRef === plan.routeRef);
    const lookup = Object.freeze({ binding, periodId: office.periodId });
    const { signal } = controller;
    let last = now();
    let deadline = Math.min(last + timeoutMs, office.validUntil);
    function clock() {
      const t = now();
      check(!signal.aborted && time(t) && time(last) && last <= t && t < deadline);
      return (last = t);
    }
    function limit(until) {
      check(time(until) && last < until);
      deadline = Math.min(deadline, until);
    }
    async function read(reader) {
      const since = clock();
      const row = structuredClone(await reader(lookup, signal));
      const { observedAt, validUntil, ...value } = row;
      check(row.source === 'independent_readback' && time(observedAt) && since <= observedAt && observedAt <= clock());
      limit(validUntil);
      return { value, observedAt };
    }
    return await bounded(async () => {
      const result = await verify({ read, clock, limit });
      clock();
      return Object.freeze({ ...result, liveAuthority: false, deliveryEnabled: false,
        bookingEnabled: false, billingEnabled: false });
    }, timeoutMs);
  } catch { return null; }
  finally { controller.abort(); }
}

// Check the office after each capture, without waiting for restoration.
// This returns private follow-up references only. Do not resend an alert
// on an uncertain receipt or expose these references in Results Review.
function reviewPilotQueue(office, { plan, activation, readAssignments, now, timeoutMs = 5000 }) {
  return readPilotOffice(office, plan, activation, now, timeoutMs, async ({ read }) => {
    const { signedRef, binding: { activationRef } } = activation;
    const { value: record, observedAt } = await read(readAssignments);
    const { handoffs, permissionRef } = record;
    check(independentEventRef(activation, permissionRef) && same(record, { source: 'independent_readback', access: 'approved',
      scope: plan.scope, signedRef, activationRef, permissionRef, handoffs,
      periodId: office.periodId, officeVersion: office.version }));
    const { totals, attention } = reviewHandoffs(plan, office, activation, handoffs, observedAt, new Set([permissionRef]));
    // The office can correct a contact while the assignment reader is in flight.
    check(same(record, (await read(readAssignments)).value) && await isCurrentOfficeSnapshot(office));
    return { handoffs: totals, attention };
  });
}

// Keep the private attendance reference off the office report, including
// its serialized and copied forms. A reference alone grants no authority.
const reviewedReports = new WeakMap();
function pilotCloseoutReference(report) {
  return reviewedReports.get(report) ?? null;
}

/** A read-only Development Results Review. The independent closure and
 * audience checks also cover a late settlement or withdrawn grant. */
async function reviewPilotCloseout(office, readers) {
  const checked = await readCloseout(office, readers, null);
  if (!checked) return null;
  const { closeoutRef, ...report } = checked;
  reviewedReports.set(report, closeoutRef);
  return Object.freeze(report);
}

// Commit the individual receipts even when swapping two outcomes would
// leave all report totals unchanged. Reader refresh times are transient.
function reviewReference(office, plan, reportRef, closure, stamps, report) {
  const { history, handoffs, manualStop } = closure;
  const { asOf, ...totals } = report.totals;
  return hashBytes(canonicalJson({
    schema: 'pilot-closeout/2', journeyRef: plan.journeyRef, dealRef: plan.dealRef, reportRef,
    periodId: office.periodId, officeVersion: office.version, stoppedAt: history.stoppedAt, manualStop,
    settledAt: history.settledAt, returnCheck: history.returnCheck, capacity: history.capacity,
    terminals: [...stamps].sort((a, b) => a.callKey.localeCompare(b.callKey)),
    assignments: [...handoffs].sort((a, b) => a.assignmentRef.localeCompare(b.assignmentRef)),
    report: { ...report, totals },
  }));
}

// A later permission read can verify the same historical fact. A later
// correction or delivery changes what could have been seen at attendance.
function lastEvidenceAt(office, { history, handoffs, manualStop }) {
  let last = Math.max(history.settledAt, history.returnCheck.observedAt, manualStop?.at ?? 0);
  for (const row of handoffs) {
    last = Math.max(last, row.firstSavedAt, row.visibleAt ?? 0, row.inbox?.at ?? 0);
  }
  for (const row of [...office.calls, ...office.requests]) {
    for (const event of row.history) last = Math.max(last, event.at);
  }
  return last;
}

/** Private comparison only. A prepared report is not evidence of attendance.
 * Preserve the exact restored test and office revision without adding any
 * paid references or conversion capabilities to the customer report. */
function reviewPilotConversion(office, readers, owner, readMeeting) {
  if (!validReviewOwner(owner) || typeof readMeeting !== 'function') return null;
  return readCloseout(office, readers, { owner: Object.freeze({ ...owner }), readMeeting });
}

function readCloseout(office, { plan, activation, options, readClosure, readAudience, timeoutMs = 5000 }, conversion) {
  return readPilotOffice(office, plan, activation, () => options.now(), timeoutMs, async ({ read, clock, limit }) => {
    check(typeof readClosure === 'function' && typeof readAudience === 'function' && readClosure !== readAudience);
    const { binding, signedRef, reportRef } = activation;
    const ledger = createAssistedPilotConnections(options, binding);
    async function audience() {
      const { value: record } = await read(readAudience);
      check(independentEventRef(activation, record.permissionRef) && same(record, { source: 'independent_readback',
        access: 'approved', permissionRef: record.permissionRef, scope: plan.scope, reportRef, signedRef,
        periodId: office.periodId, officeVersion: office.version, activationRef: binding.activationRef }));
      return record;
    }
    const approved = await audience();
    let meeting;
    if (conversion) {
      const { owner, readMeeting } = conversion;
      check(owner.clientId === plan.scope.companyId && owner.locationKey === plan.scope.locationId
        && readMeeting !== readClosure && readMeeting !== readAudience);
      const { value, observedAt } = await read(readMeeting);
      const { evidenceKey, reviewedAtMs, closeoutRef } = value;
      check(time(reviewedAtMs) && reviewedAtMs <= observedAt && independentEventRef(activation, evidenceKey)
        && reference(closeoutRef) && closeoutRef !== evidenceKey
        && same(value, { source: 'independent_readback', access: 'approved', owner, status: 'attended',
          evidenceKey, reviewedAtMs, closeoutRef, journeyRef: plan.journeyRef, dealRef: plan.dealRef, signedRef, reportRef,
          activationRef: binding.activationRef, periodId: office.periodId, officeVersion: office.version }));
      meeting = value;
    }
    const { value: closure, observedAt } = await read(readClosure);
    check(exact(closure, ['source', 'deployment', 'history', 'restoration', 'manualStop', 'admissionRefs', 'handoffs'])
      && closure.restoration === 'verified');
    const { history } = closure;
    check(history.observedAt <= observedAt && history.returnCheck.callRef !== approved.permissionRef);
    limit(history.validUntil);
    const before = await matchedLedger(options, ledger, activation, closure, clock);
    const result = await reviewPilotTraffic(office, plan, history, clock);
    const evidence = new Set([history.returnCheck.callRef, approved.permissionRef, office.version, office.periodId,
      ...before.receipts]);
    for (const item of history.connections) {
      evidence.add(item.conversationRef).add(item.sourceEvidenceId);
    }
    const { totals, attention } = reviewHandoffs(plan, office, activation, closure.handoffs, history.observedAt, evidence);
    if (conversion) check(!evidence.has(meeting.evidenceKey) && same(meeting, (await read(conversion.readMeeting)).value));
    check(same(closure, (await read(readClosure)).value)
      && same(before, await matchedLedger(options, ledger, activation, closure, clock))
      && same(approved, await audience()) && await isCurrentOfficeSnapshot(office));
    const report = { ...result, handoffs: totals,
      recommendation: attention.length ? 'gather_more_evidence' : result.recommendation };
    const closeoutRef = reviewReference(office, plan, reportRef, closure, before.stamps, report);
    if (conversion) {
      const { clientId, locationKey, crmAccountId, crmDealId, billingOrganizationId } = conversion.owner;
      const { evidenceKey, reviewedAtMs } = meeting;
      const verifiedAtMs = lastEvidenceAt(office, closure);
      check(meeting.closeoutRef === closeoutRef && verifiedAtMs <= reviewedAtMs);
      return { reviewedTest: Object.freeze({ source: 'independent_readback', clientId, locationKey, crmAccountId,
        crmDealId, billingOrganizationId, testRef: plan.journeyRef, closeoutRef, evidenceKey,
        completedAtMs: history.stoppedAt, verifiedAtMs, reviewedAtMs }) };
    }
    return { ...report, closeoutRef };
  });
}

module.exports = { reviewPilotCloseout, pilotCloseoutReference, reviewPilotConversion, reviewPilotQueue };
