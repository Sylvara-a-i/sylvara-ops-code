'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { exact } = require('./carrier-evidence');
const { currentSetupExpiry, installedPairingId, isVerifiedSetup, setupApproval } = require('./launch-setup');
const { localWindow } = require('./coverage-rules');
const { isBackupClaim, isCurrentOfficeSnapshot, isOfficeSnapshot } = require('./office-follow-through');
const { summarizeOffice } = require('./pilot-results-review');

const shifts = new WeakMap();
const changes = new WeakMap();
const reports = new WeakMap();
const minute = 60000;

function check(ok) {
  if (!ok) throw new Error('Managed office evidence requires review.');
}

async function current(plan, office, beforeMs) {
  const first = await currentSetupExpiry(plan);
  check(first !== null && await isCurrentOfficeSnapshot(office, Math.min(beforeMs, first)));
  const last = await currentSetupExpiry(plan);
  check(last !== null);
  return Math.min(first, last, beforeMs);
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
  beforeMs = await current(plan, office, beforeMs);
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
    && same(setupApproval(before.plan), setupApproval(after.plan))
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
    && same(setupApproval(revised), setupApproval(later.plan))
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
  beforeMs = await current(later.plan, later.office, beforeMs);
  const recurrence = missedAgain ? 'repeated' : reviewed ? 'none_in_reviewed_requests' : 'insufficient_evidence';
  const result = Object.freeze({ finding: 'unclaimed_at_deadline',
    recovery: original.bookingStatus === 'office' ? 'backup_claimed_dispatcher_booked' : 'backup_claimed_and_closed',
    change: Object.freeze({ priorMinutes: previous.backupMinutes, backupMinutes: revised.backupMinutes }),
    retest: 'backup_claimed_before_deadline', recurrence, reviewed, missedAgain, summary: next.summary,
    nextStep: missedAgain || next.attention.length ? 'investigate_with_office' : 'continue_business_day_review',
    deliveryAuthorized: false });
  // Keep the retest separate from customer totals. Only this exact later
  // observation may use the comparison, including its earlier refresh time.
  changes.set(result, { next, beforeMs, versions: history.map(step => step.office.version),
    priorApproval: setupApproval(previous), dueAt: first.deadlines.get(requestId).dueAt,
    claimedAt: original.history.at(-2).at, resolvedAt: original.history.at(-1).at,
    retestedAt: exercise.history.at(-1).at });
  return result;
}

function monthlySummary(shift, office, deadlines) {
  const totals = shift.summary;
  // Each connected call belongs to one group. Current-job calls are already
  // counted individually, so only new work contributes to repeatCalls.
  check(totals.byReason.reduce((n, row) => n + row.calls, 0) === totals.connectedCalls
    && totals.connectedCalls === totals.eligibleRequests + totals.repeatCalls + totals.existingJobCalls
      + totals.unsuitableCalls + totals.flaggedCalls + totals.unclassifiedCalls
    && totals.unknownOutcomes >= 0);
  const flags = category => office.flagged.filter(call => call.category === category).length;
  let backupInterventions = 0, requestsWithBackup = 0, observed = 0, elapsed = 0;
  for (const request of office.requests) {
    const claims = request.history.filter(isBackupClaim).length;
    backupInterventions += claims;
    if (claims) requestsWithBackup++;
    if (request.category !== 'service_request') continue;
    const first = request.history.find(event => event.source === 'office' || event.action === 'office_booking');
    if (first) {
      elapsed += first.at - deadlines.get(request.requestId).start;
      observed++;
    }
  }
  check(Number.isSafeInteger(elapsed) && elapsed >= 0);
  return Object.freeze({ ...totals, likelySpamCalls: flags('likely_spam'), wrongNumberCalls: flags('wrong_number'),
    salesPitchCalls: flags('sales_pitch'), visitsBooked: totals.bookedByOffice + totals.verifiedAiBookings,
    backupInterventions, requestsWithBackup, backupNotificationDelivery: null,
    firstOfficeAction: Object.freeze({ observed, unknown: totals.eligibleRequests - observed,
      averageMs: observed ? elapsed / observed : null }) });
}

function matchesPeriod(period, expected) {
  return exact(period, Object.keys(expected)) && exact(period.scope, Object.keys(expected.scope))
    && same(period, expected);
}

async function currentReport(plan, office, beforeMs) {
  const deadline = await current(plan, office, beforeMs);
  // A claim, a correction or an alert threshold can arrive during the
  // last installation read. Never reuse an earlier office observation.
  check(await isCurrentOfficeSnapshot(office, deadline));
  return deadline;
}

// The shift clock can change without an edit to the underlying record.
// Require the actual view reviewed by this operator, including its cutoff.
async function currentShiftExpiry(shift, office) {
  const saved = shifts.get(shift);
  check(saved && saved.office === office && office.scope.profile === 'launch_v1');
  return currentReport(saved.plan, office, saved.beforeMs);
}

/** A read-only owner view. The trusted host pins the agreed period and
 * destination independently. Neither a claim nor this report proves delivery.
 */
async function reviewMonthlyPerformance(input) {
  check(exact(input, ['shift', 'period']) || exact(input, ['shift', 'period', 'change']));
  const { shift, period, change = null } = input;
  const evidence = shifts.get(shift);
  check(evidence);
  const { plan, office, deadlines } = evidence;
  const { scope, periodId, startAt, endAt } = office;
  const pin = Object.freeze({ scope, periodId, startAt, endAt, reportDestinationId: plan.reportDestinationId });
  check(scope.profile === 'launch_v1' && office.observedAt >= endAt && matchesPeriod(period, pin));
  const approved = setupApproval(plan);
  const comparison = changes.get(change);
  check(change === null || comparison?.next === shift);
  const managed = comparison ? Object.freeze({ finding: change.finding, dueAt: comparison.dueAt,
    backupClaimedAt: comparison.claimedAt, recovery: change.recovery, resolvedAt: comparison.resolvedAt,
    ...change.change, approvedBy: approved.approvedBy, approvedAt: approved.approvedAt,
    retest: change.retest, retestedAt: comparison.retestedAt, recurrence: change.recurrence,
    reviewed: change.reviewed, missedAgain: change.missedAgain }) : null;
  const summary = monthlySummary(shift, office, deadlines);
  const nextStep = managed?.missedAgain || shift.attention.length || summary.unknownOutcomes || summary.unclassifiedCalls
    ? 'investigate_with_office' : summary.openCallbacks ? 'check_open_callbacks' : 'continue_business_day_review';
  const beforeMs = await currentReport(plan, office, comparison?.beforeMs ?? evidence.beforeMs);
  check(input.shift === shift && input.period === period && matchesPeriod(period, pin) && (input.change ?? null) === change);
  // A fresh read of identical facts keeps its revision. Replaced source
  // records or a different approval must change it even at equal counts.
  const { asOf, ...facts } = summary;
  const revision = createHash('sha256').update(JSON.stringify(['managed-month/1', pin,
    plan.activationReference, plan.revision.ruleVersion, plan.effectiveAt, approved,
    office.version, facts, managed, comparison?.versions, comparison?.priorApproval, nextStep])).digest('hex');
  const report = Object.freeze({ period: pin, revision, summary, change: managed, nextStep, deliveryAuthorized: false });
  reports.set(report, { plan, office, beforeMs });
  return report;
}

async function isCurrentMonthlyPerformance(report) {
  const evidence = reports.get(report);
  if (!evidence) return false;
  const { plan, office, beforeMs } = evidence;
  try {
    await currentReport(plan, office, beforeMs);
    return true;
  } catch { return false; }
}

// Private join for an already checked, closed usage batch. A report can
// describe another agreed window. Only identical windows can be compared.
// Use the whole carrier interval for this office projection. Never use
// office duration, rounded carrier time or a request count as AI usage.
async function compareMonthlyCalls(report, closed) {
  const evidence = reports.get(report);
  check(evidence);
  const { plan, office, beforeMs } = evidence;
  const { scope, startAt, endAt } = office;
  const { service, voice } = closed.snapshot;
  const owner = service.scope;
  check(scope.companyId === owner.clientId && scope.locationId === owner.locationKey
    && scope.environment === owner.environment && plan.coverage.binding.configurationVersion === owner.configurationVersion
    && plan.activationReference === service.activationReference && closed.scenario.period.startMs === startAt
    && closed.scenario.period.endMs === endAt && voice.complete === true);
  const members = new Map(office.calls.map(call => [call.callId, call]));
  const sessions = new Map();
  let connectedAiMs = 0;
  for (const session of voice.sessions) {
    const { callKey, carrierConnectedAtMs, carrierEndedAtMs, connectedAtMs, closedAtMs, handoffAtMs } = session;
    if (sessions.has(callKey)) {
      check(same(sessions.get(callKey), session));
      continue;
    }
    const call = members.get(callKey);
    // The ledger can settle an in-period AI interval while the carrier
    // leg continues. Keep that month intact and reconcile the overlap.
    check(carrierConnectedAtMs >= startAt && carrierEndedAtMs <= endAt
      && call && members.delete(callKey) && call.connectedAt === carrierConnectedAtMs
      && call.connectedMs === carrierEndedAtMs - carrierConnectedAtMs);
    sessions.set(callKey, session);
    connectedAiMs += Math.min(closedAtMs, handoffAtMs ?? closedAtMs) - connectedAtMs;
  }
  check(!members.size && sessions.size === report.summary.connectedCalls && Number.isSafeInteger(connectedAiMs));
  const until = await currentReport(plan, office, beforeMs);
  return { setup: { lineRef: office.lineRef, pairRef: installedPairingId(plan) },
    connectedCalls: sessions.size, connectedAiMs, until: Math.min(until, office.validUntil) };
}

module.exports = { reviewOfficeShift, currentShiftExpiry, reviewBackupChange, reviewMonthlyPerformance,
  isCurrentMonthlyPerformance, compareMonthlyCalls };
