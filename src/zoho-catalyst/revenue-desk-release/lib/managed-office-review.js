'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { isCurrentSetup, isVerifiedSetup } = require('./launch-setup');
const { localWindow } = require('./coverage-rules');
const { isCurrentOfficeSnapshot, isOfficeSnapshot } = require('./office-follow-through');
const { summarizeOffice } = require('./pilot-results-review');

const shifts = new WeakMap();
const minute = 60000;

function check(ok) {
  if (!ok) throw new Error('Managed office evidence requires review.');
}

async function current(plan, office, beforeMs) {
  check(await isCurrentSetup(plan) && await isCurrentOfficeSnapshot(office, beforeMs) && await isCurrentSetup(plan));
}

// The office keeps the contact and the work. This read-only list directs a
// human reviewer to one original record per exception, never to a new send.
async function reviewOfficeShift(plan, office) {
  check(isVerifiedSetup(plan) && isOfficeSnapshot(office) && same(plan.scope, office.scope)
    && office.lineRef === plan.coverage.mainRef && office.scheduleRef === plan.coverage.routeRef);
  const groups = new Map();
  const calls = new Map(office.calls.map(c => [c.callId, c.connectedAt]));
  const attention = [];
  const deadlines = new Map();
  let beforeMs = Infinity;
  for (const issue of office.issues) {
    if (!groups.has(issue.requestId)) groups.set(issue.requestId, new Set());
    groups.get(issue.requestId).add(issue.kind);
  }
  for (const r of office.requests) {
    const { requestId, ownerId, backupOwnerId, claimedBy, backupAt } = r;
    const start = Math.min(...r.callIds.map(id => calls.get(id)));
    check(Number.isSafeInteger(backupAt) && backupAt >= 0);
    const dueAt = Math.min(r.dueAt, start + plan.dueMinutes * minute);
    // The first call fixes the backup deadline. A preset is prospective:
    // applying a temporary faster rule to older work would let its reversal
    // silently remove an alert. A shorter due time still wins.
    let alertAt = Math.min(backupAt, dueAt);
    if (start >= plan.effectiveAt) alertAt = Math.min(alertAt, start + plan.backupMinutes * minute);
    deadlines.set(requestId, { start, dueAt, backupAt, alertAt });
    const flags = groups.get(requestId) ?? new Set();
    // The source revision can stay unchanged when the managed clock
    // crosses a backup threshold or a shorter local response deadline.
    if (r.nextStep !== 'none') {
      if (dueAt <= office.asOf) flags.add('overdue');
      else beforeMs = Math.min(beforeMs, dueAt);
      if (ownerId && !claimedBy) {
        if (alertAt <= office.asOf) flags.add('unclaimed');
        else beforeMs = Math.min(beforeMs, alertAt);
      }
    }
    if (!flags.size) continue;
    const escalate = !ownerId || flags.has('unclaimed') || flags.has('overdue');
    attention.push(Object.freeze({ requestId, dueAt, flags: Object.freeze([...flags].sort()),
      reviewer: escalate ? backupOwnerId : (claimedBy ?? ownerId) }));
  }
  await current(plan, office, beforeMs);
  attention.sort((a, b) => a.dueAt - b.dueAt || a.requestId.localeCompare(b.requestId));
  const flagged = new Set(attention.map(row => row.requestId));
  const sample = office.calls.find(c => c.category === 'service_request' && !flagged.has(c.requestId));
  const summary = Object.freeze({ ...summarizeOffice(office),
    overdue: attention.filter(row => row.flags.includes('overdue')).length });
  const shift = Object.freeze({ attention: Object.freeze(attention), sampleCallId: sample?.callId ?? null,
    summary, deliveryAuthorized: false });
  shifts.set(shift, { plan, office, deadlines, beforeMs });
  return shift;
}

function followThrough(start, end, id, late) {
  const before = shifts.get(start), after = shifts.get(end);
  const request = before.office.requests.find(r => r.requestId === id);
  const updated = after.office.requests.find(r => r.requestId === id);
  const item = start.attention.find(row => row.requestId === id);
  const deadline = before.deadlines.get(id);
  // The conservative display cap alone cannot prove that the tested rule
  // was installed on this request or that its deadline survived the claim.
  check(request && updated && item && item.flags.includes('unclaimed') && item.flags.includes('overdue') === late
    && request.ownerId === before.plan.ownerId && item.reviewer === before.plan.backupOwnerId
    && before.office.periodId === after.office.periodId && before.office.asOf < after.office.asOf
    && before.plan.revision.ruleVersion === after.plan.revision.ruleVersion
    && before.plan.activationReference === after.plan.activationReference
    && before.plan.effectiveAt === after.plan.effectiveAt && before.plan.effectiveAt <= deadline.start
    && deadline.backupAt === Math.min(deadline.dueAt, deadline.start + before.plan.backupMinutes * minute)
    && same(request.callIds, updated.callIds) && request.issueRef === updated.issueRef
    && request.sourceRevision === updated.sourceRevision && request.contactRef === updated.contactRef
    && request.reason === updated.reason && request.intent === updated.intent
    && request.ownerId === updated.ownerId && request.backupOwnerId === updated.backupOwnerId
    && same(deadline, after.deadlines.get(id))
    && same(request.history, updated.history.slice(0, request.history.length)));
  // A resolution or assignment alone cannot prove that the backup saw it.
  const [claim, outcome, ...other] = updated.history.slice(request.history.length);
  check(claim?.action === 'claim' && claim.actorId === item.reviewer && claim.at >= before.office.asOf
    && updated.claimedBy === item.reviewer && other.length === 0);
  if (!late) {
    check(!outcome && claim.at < item.dueAt && !end.attention.some(row => row.requestId === id));
  } else if (outcome?.action === 'office_booking') {
    // The backup owns the acknowledgment. Only the original dispatcher's
    // separate office system can establish the subsequent staff booking.
    check(request.nextStep === 'office_callback' && outcome.actorId === request.ownerId
      && outcome.at > claim.at && ['customer_crm', 'customer_fsm'].includes(outcome.source)
      && updated.state === 'booked' && updated.bookingStatus === 'office' && updated.nextStep === 'none'
      && updated.appointmentRef === outcome.appointmentRef && updated.appointmentSource === outcome.source);
  } else {
    check(outcome?.action === 'close' && outcome.actorId === item.reviewer && outcome.source === 'office'
      && updated.state === 'closed' && updated.nextStep === 'none');
  }
  return updated;
}

// Compare like assignment windows in the approved local calendar. A later
// evening, holiday or shortened shift cannot clear a missed opening check.
function comparableWindow(previous, original, current) {
  function windowAt(schedule, { start, dueAt }) {
    const arrival = localWindow(schedule, start);
    const due = localWindow(schedule, dueAt);
    if (!due.open) return null;
    return [schedule.timeZone, arrival.rule, arrival.wall, due.rule, due.wall, dueAt - start];
  }
  const reference = windowAt(previous, original);
  return deadline => reference !== null && same(reference, windowAt(current, deadline));
}

// Historical snapshots establish sequence only. Only the newly read
// observation supplies counts for the owner's period. Never add the rehearsal
// to the totals or infer success from an empty or not-yet-due queue.
async function reviewBackupChange({ missed, resolved, requestId, retest, acknowledged, trialRequestId, next }) {
  const history = [missed, resolved, retest, acknowledged, next].map(value => shifts.get(value));
  const [first, recovery, trial, receipt, later] = history;
  check(history.every(step => step && same(first.plan.scope, step.plan.scope)
    && first.plan.revision.catalog === step.plan.revision.catalog
    && first.plan.activationReference === step.plan.activationReference));
  const previous = first.plan, revised = trial.plan;
  const original = followThrough(missed, resolved, requestId, true);
  const exercise = followThrough(retest, acknowledged, trialRequestId, false);
  const timing = trial.deadlines.get(trialRequestId);
  // The rehearsal and the later owner period must reproduce the same
  // staffed callback window. The weekday itself need not be identical.
  const comparable = comparableWindow(previous.coverage.businessHours, first.deadlines.get(requestId),
    revised.coverage.businessHours);
  check(original.category === 'service_request' && exercise.category === original.category && comparable(timing));
  // An acknowledgment at the old threshold would have happened under
  // either rule and cannot demonstrate the earlier handoff.
  check(original.requestId !== exercise.requestId && original.issueRef !== exercise.issueRef
    && revised.revision.previous === previous.revision.ruleVersion && revised.backupMinutes < previous.backupMinutes
    && revised.revision.at >= recovery.office.asOf
    && exercise.history.at(-1).at < timing.start + previous.backupMinutes * minute
    && revised.revision.ruleVersion === later.plan.revision.ruleVersion
    && revised.approvedAt === later.plan.approvedAt && revised.effectiveAt === later.plan.effectiveAt
    && later.office.asOf > receipt.office.asOf
    && trial.office.requests.length === 1 && new Set([first, trial, later].map(step => step.office.periodId)).size === 3);
  // Include flagged calls without a request. A rehearsal can never be
  // counted in the subsequent owner review, even after reclassification.
  const rehearsal = [...trial.office.calls, ...receipt.office.calls].map(c => c.callId);
  const priorCalls = new Set([...original.callIds, ...rehearsal]);
  check(!rehearsal.some(call => original.callIds.includes(call))
    && later.office.calls.every(c => !priorCalls.has(c.callId))
    && later.office.requests.every(r => r.requestId !== requestId && r.requestId !== trialRequestId
      && r.issueRef !== original.issueRef && r.issueRef !== exercise.issueRef));
  let reviewed = 0, missedAgain = 0;
  let beforeMs = later.beforeMs;
  for (const request of later.office.requests) {
    const deadline = later.deadlines.get(request.requestId);
    const { start, dueAt } = deadline;
    if (start <= receipt.office.asOf || request.category !== 'service_request'
      || request.bookingStatus === 'verified_ai' || request.transferResult === 'accepted' || !comparable(deadline)) continue;
    // An already closed request also becomes comparable at its original deadline.
    if (dueAt > later.office.asOf) {
      beforeMs = Math.min(beforeMs, dueAt);
      continue;
    }
    // A display cap can alert the office even when the source still carries
    // the old preset. It cannot prove that this later intake used the fix.
    check(deadline.backupAt === Math.min(dueAt, start + revised.backupMinutes * minute));
    reviewed++;
    // Assignment, reopening and a new call after closure release the old
    // claim. The first acknowledgment in the history can belong to a prior
    // shift. Only the current claim or a still-effective resolution qualifies.
    const claim = request.claimedBy && request.history.findLast(row => row.action === 'claim');
    const action = request.history.findLast(row => ['close', 'assign', 'reopen', 'office_booking'].includes(row.action));
    const received = claim && claim.actorId === request.claimedBy && claim.at < dueAt;
    const resolvedInTime = request.state === 'closed' && action?.action === 'close'
      && action.source === 'office' && action.at < dueAt
      && [request.ownerId, request.backupOwnerId].includes(action.actorId);
    // A later staff booking can resolve the job without meeting the original
    // response deadline. A subsequent cancellation keeps its own outcome.
    const bookedInTime = action?.action === 'office_booking' && action.at < dueAt;
    if (!received && !resolvedInTime && !bookedInTime) missedAgain++;
  }
  await current(later.plan, later.office, beforeMs);
  const recurrence = missedAgain ? 'repeated' : reviewed ? 'none_in_reviewed_requests' : 'insufficient_evidence';
  return Object.freeze({ finding: 'unclaimed_at_deadline',
    recovery: original.bookingStatus === 'office' ? 'backup_claimed_dispatcher_booked' : 'backup_claimed_and_closed',
    change: Object.freeze({ priorMinutes: previous.backupMinutes, backupMinutes: revised.backupMinutes }),
    retest: 'backup_claimed_before_deadline', recurrence, reviewed, missedAgain, summary: next.summary,
    nextStep: missedAgain || next.attention.length ? 'investigate_with_office' : 'continue_business_day_review',
    deliveryAuthorized: false });
}

module.exports = { reviewOfficeShift, reviewBackupChange };
