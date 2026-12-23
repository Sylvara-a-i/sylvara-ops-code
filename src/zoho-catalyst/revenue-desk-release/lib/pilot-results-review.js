'use strict';

const { isDeepStrictEqual } = require('node:util');
const { isOfficeSnapshot, isCurrentOfficeSnapshot } = require('./office-follow-through');
const { exact, reference } = require('./carrier-evidence');
const { localWindow } = require('./coverage-rules');
const { summarizePilotTraffic } = require('./pilot-traffic-review');
const { validateSnapshot } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-delivery-control');
const { reviewCallOutcomes } = require('../../revenue-desk-analytics/tools/opportunity-value');
const { isReportAttemptBudget } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');
const { CONTRACT, CAPABILITY_PROFILES, STOP_REASON_TO_CRM, ROLLBACK_CONTROL_REASON_TO_CRM } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/contracts');
const freeTest = CAPABILITY_PROFILES.get(CONTRACT.capability_profile);

const count = value => Number.isSafeInteger(value) && value >= 0;
const week = 7 * 86400000;
function requireEvidence(ok) {
  if (!ok) throw new Error('Results Review requires reconciliation.');
}

/** Private point-in-time owner view for either a pilot or a paid service period.
 * Calls and outstanding actions have different denominators. A closed callback
 * alone is evidence of neither a booked appointment nor collected revenue.
 */
function summarizeOffice(snapshot) {
  requireEvidence(isOfficeSnapshot(snapshot));
  const { calls, requests, callbacks, issues } = snapshot;
  const byReason = new Map();
  let connectedMs = 0;
  for (const call of calls) {
    byReason.set(call.reason, (byReason.get(call.reason) ?? 0) + 1);
    connectedMs += call.connectedMs;
  }
  requireEvidence(count(connectedMs));
  const eligible = requests.filter(r => r.category === 'service_request');
  const bookedByOffice = eligible.filter(r => r.bookingStatus === 'office').length;
  const verifiedAiBookings = eligible.filter(r => r.bookingStatus === 'verified_ai').length;
  const cancelledAppointments = eligible.filter(r => r.bookingStatus === 'cancelled').length;
  const missedAppointments = eligible.filter(r => r.bookingStatus === 'missed').length;
  const closedWithoutBooking = eligible.filter(r =>
    r.state === 'closed' && r.nextStep === 'none' && r.bookingStatus === 'unconfirmed').length;
  return Object.freeze({
    asOf: snapshot.asOf, startAt: snapshot.startAt, endAt: snapshot.endAt,
    connectedCalls: calls.length, connectedMs,
    byReason: Object.freeze([...byReason].map(([reason, calls]) => Object.freeze({ reason, calls }))),
    eligibleRequests: eligible.length, repeatCalls: eligible.reduce((n, r) => n + r.callIds.length - 1, 0),
    existingJobCalls: calls.filter(c => c.category === 'existing_job').length,
    unsuitableCalls: calls.filter(c => c.category === 'unsuitable').length,
    flaggedCalls: snapshot.flagged.length,
    unclassifiedCalls: calls.filter(c => c.category === 'uncertain').length,
    bookedByOffice, verifiedAiBookings, cancelledAppointments, missedAppointments,
    closedWithoutBooking, openCallbacks: callbacks.length,
    unknownOutcomes: eligible.length - bookedByOffice - verifiedAiBookings - cancelledAppointments
      - missedAppointments - closedWithoutBooking - callbacks.length,
    overdue: issues.filter(issue => issue.kind === 'overdue').length,
    unassigned: issues.filter(issue => issue.kind === 'unassigned').length,
    acceptedTransfers: requests.filter(r => r.transferResult === 'accepted').length,
    failedTransfers: requests.filter(r => ['failed', 'blocked'].includes(r.transferResult)).length,
    unverifiedTransfers: requests.filter(r => ['uncertain', 'pending_readback'].includes(r.transferResult)).length,
    unverifiedSaves: issues.filter(issue => issue.kind === 'unverified_save').length,
    priorVisitsToRecheck: eligible.filter(r => r.bookingStatus === 'prior_link').length,
    paidJobs: null, collections: null,
  });
}

function comparableRecords(snapshot, baseline) {
  if (baseline === null) return null;
  const { scope, startAt, endAt, lineRef, scheduleRef, evidenceClass,
    connectedCalls, eligibleRequests, missedRequests } = baseline;
  requireEvidence(isDeepStrictEqual(scope, snapshot.scope) && [startAt, endAt, connectedCalls,
    eligibleRequests, missedRequests].every(count) && startAt < endAt
    && missedRequests <= eligibleRequests && eligibleRequests <= connectedCalls);
  // A CRM estimate, a different shift, or even a similar-length partial
  // week cannot establish what the office usually handled in this window.
  if (evidenceClass !== 'verified_business_records' || lineRef !== snapshot.lineRef
      || scheduleRef !== snapshot.scheduleRef || endAt > snapshot.startAt
      || endAt - startAt !== snapshot.endAt - snapshot.startAt) return null;
  return Object.freeze({ startAt, endAt, connectedCalls, eligibleRequests, missedRequests });
}

// Historical reports have no independently reviewed local calendar.
// Preserve their original whole-week offset requirement.
function compare(snapshot, baseline) {
  const prior = comparableRecords(snapshot, baseline);
  return prior && (snapshot.startAt - prior.startAt) % week === 0 ? prior : null;
}

function recommendation(totals, comparison, capacity) {
  if (!comparison?.eligibleRequests || !totals.eligibleRequests || totals.unclassifiedCalls
      || totals.cancelledAppointments || totals.missedAppointments
      || totals.unknownOutcomes || totals.overdue || totals.openCallbacks) return 'gather_more_evidence';
  if (capacity === 'none' || !comparison.missedRequests) return 'keep_current_setup';
  return capacity === 'available' ? 'consider_coverage' : 'gather_more_evidence';
}

// Equal totals can hide a swapped issue, a stale spam decision or a booking
// credited to the wrong person. Match each member of every reviewed group.
function matchReview(snapshot, review) {
  const members = new Map(snapshot.calls.map(row => [row.callId, row]));
  const requests = new Map(snapshot.requests.map(r => [r.requestId, r]));
  const pending = new Map(snapshot.callbacks.flatMap(r => r.callIds.map(callId => [callId, r])));
  const groupByRequest = new Map(), requestByGroup = new Map();
  for (const row of review.calls) {
    const call = members.get(row.callKey);
    requireEvidence(call && members.delete(row.callKey));
    const r = requests.get(call.requestId);
    if (call.category === 'service_request') {
      requireEvidence(['new_request', 'repeat'].includes(row.kind)
        && (!groupByRequest.has(r.requestId) || groupByRequest.get(r.requestId) === row.groupKey)
        && (!requestByGroup.has(row.groupKey) || requestByGroup.get(row.groupKey) === r.requestId));
      groupByRequest.set(r.requestId, row.groupKey);
      requestByGroup.set(row.groupKey, r.requestId);
    } else {
      const kind = { existing_job: 'existing_update', uncertain: 'unknown', unsuitable: 'unsuitable' }[call.category];
      requireEvidence(row.kind === (kind ?? 'spam'));
    }
  }
  requireEvidence(!members.size);
  // A withdrawn visit still needs the original record and an independently
  // approved reversal. Removing the booking from a later review is insufficient.
  const byAppointment = new Map(snapshot.requests.filter(r => r.appointmentRef)
    .map(r => [r.appointmentRef, r]));
  const reviewed = new Map(), callbacks = new Map();
  for (const row of review.confirmations) {
    if (row.kind === 'callback_completed') callbacks.set(row.recordKey, row);
    if (row.kind !== 'booked') continue;
    const r = byAppointment.get(row.recordKey);
    requireEvidence(r && r.callIds.includes(row.callKey) && row.source === r.appointmentSource);
    const action = row.status === 'confirmed' ? 'office_booking' : r.bookingStatus;
    const change = r.history.find(event => event.evidenceId === row.evidenceReference);
    requireEvidence(change && change.action === action && change.appointmentRef === row.recordKey
      && change.at <= Date.parse(row.observedAt));
    reviewed.set(row.recordKey, row.status);
  }
  for (const [reference, r] of byAppointment) {
    requireEvidence(reviewed.get(reference) === (r.bookingStatus === 'office' ? 'confirmed' : 'reversed'));
  }
  // The outcome reader verifies the ordered history, including reversals.
  // An open callback after completion needs a later explicit office decision.
  for (const row of callbacks.values()) {
    const request = pending.get(row.callKey);
    if (row.status === 'confirmed' && request) {
      requireEvidence(request.history.some(event => event.action === 'reopen'
        && event.source === 'office' && event.at > Date.parse(row.observedAt)));
    }
  }
}

// Use the gateway's reviewed immutable configuration vocabulary. Historical
// report fixtures with "disabled" billing do not describe this free profile.
function currentPilot(input, office) {
  const d = input.deployment;
  const expiry = Date.parse(d.EXPIRES_AT);
  requireEvidence(CONTRACT.contract_id === 'sylvara-revenue-desk-call-runtime-v1' && CONTRACT.schema_version === 2
    && d.SCHEMA_VERSION === 1 && d.METRIC_VERSION === 'revenue_desk_runtime_v1'
    && d.ENVIRONMENT === CONTRACT.environment && d.ENGAGEMENT_TYPE === CONTRACT.engagement_type
    && d.CAPABILITY_PROFILE === freeTest.id && d.PLAN_TIER === freeTest.plan_tier
    && d.LIMIT_POLICY === freeTest.limit_policy && d.BILLING_MODE === freeTest.billing_mode
    && d.BILLING_MODE === 'none' && d.CALL_LIMIT === CONTRACT.handled_call_limit
    && d.COVERAGE_MODE === 'after_hours_only' && d.GO_LIVE_APPROVAL_STATUS === 'approved'
    && d.DEPLOYMENT_STATUS === 'completed' && d.ENVIRONMENT === office.scope.environment
    && d.CONFIGURATION_VERSION === office.scheduleRef && d.DEPLOYMENT_KEY === office.periodId
    && d.SOURCE_REVISION === input.approval.approved_source_revision
    && Date.parse(d.ACTUAL_START_AT) === office.startAt && Date.parse(d.STOPPED_AT) === office.endAt
    && expiry - office.startAt === week && office.endAt <= expiry
    && d.HANDLED_COUNT === office.calls.length && d.HANDLED_COUNT === input.calls.length
    && (STOP_REASON_TO_CRM.has(d.STOP_REASON) || ROLLBACK_CONTROL_REASON_TO_CRM.has(d.STOP_REASON))
    && (d.STOP_REASON !== 'seven_day_limit_reached' || office.endAt === expiry)
    && (d.STOP_REASON === 'call_limit_reached' ? d.HANDLED_COUNT >= d.CALL_LIMIT && office.endAt < expiry
      : office.calls.every(row => row.connectedAt < office.endAt)));

  // Totals alone can hide a duration moved to a different caller or shift.
  // Count an in-flight connection against its original admission, even if it
  // finished after the cutoff. Settlement is checked independently below.
  const remaining = new Map(office.calls.map(call => [call.callId, call]));
  for (const fact of input.calls) {
    const call = remaining.get(fact.CALL_KEY);
    requireEvidence(call && remaining.delete(fact.CALL_KEY) && fact.HANDLED_RECORDED === true
      && ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION', 'ENGAGEMENT_TYPE', 'ENVIRONMENT',
        'SOURCE_REVISION', 'COVERAGE_MODE'].every(field => fact[field] === d[field])
      && Date.parse(fact.STARTED_AT) === call.connectedAt && fact.DURATION_MILLISECONDS === call.connectedMs);
  }
  requireEvidence(!remaining.size);
}

function closureMatches(closure, office, input, totals) {
  const d = input.deployment;
  requireEvidence(closure.access === 'approved' && isDeepStrictEqual(closure.scope, office.scope)
    && closure.periodId === office.periodId && closure.clientKey === d.CLIENT_KEY
    && closure.deploymentKey === d.DEPLOYMENT_KEY && closure.lineRef === office.lineRef
    && closure.scheduleRef === office.scheduleRef && closure.approvedInventory === input.approval.approved_scope_inventory_digest
    && reference(closure.originalRouteRef) && closure.restoredRouteRef === closure.originalRouteRef
    && reference(closure.originalRecipientDigest) && reference(closure.manifestSha256)
    && [closure.dealId, closure.deploymentId].every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(id))
    && closure.verifiedActivationAt === office.startAt && closure.stoppedAt === office.endAt
    && count(closure.settledAt) && count(closure.restorationVerifiedAt)
    && office.endAt <= closure.settledAt && closure.settledAt <= closure.observedAt
    && office.calls.every(row => row.connectedAt + row.connectedMs <= closure.settledAt)
    && office.endAt <= closure.restorationVerifiedAt && closure.restorationVerifiedAt <= closure.observedAt
    && closure.connectedMs === totals.connectedMs && ['available', 'none', 'unknown'].includes(closure.capacity));
}

// Use the original delivery reader for current suppression, recipient and
// report checks. No address, private receipt or CRM identifier leaves here.
function recipientExpiry(value, at, closure, office, input) {
  const { binding, recipient, report } = validateSnapshot(value, at);
  requireEvidence(binding.clientId === office.scope.companyId && binding.deploymentId === closure.deploymentId
    && binding.dealId === closure.dealId && binding.configurationVersion === closure.configurationVersion
    && binding.periodStart === input.deployment.ACTUAL_START_AT.slice(0, 10)
    && binding.periodEnd === input.deployment.STOPPED_AT.slice(0, 10)
    && recipient.verifiedAt <= office.startAt && recipient.verificationDigest === closure.originalRecipientDigest
    && report.manifestSha256 === closure.manifestSha256);
  return recipient.expiresAt;
}

/** Compose the existing canonical Analytics review with an independently
 * authenticated restoration and settlement read. The private host supplies
 * readers and the approved review digest. This operation cannot release a
 * report, convert the test or post usage. No ledger permission is requested.
 */
async function reviewPilotResults(office, report, { readClosure, readOutcomes, readSnapshot, reviewDigest, now = Date.now }) {
  try {
    const { budget, input } = report;
    requireEvidence(isOfficeSnapshot(office) && office.scope.profile === 'free_test'
      && isReportAttemptBudget(budget) && typeof readClosure === 'function'
      && typeof readOutcomes === 'function' && readClosure !== readOutcomes);
    currentPilot(input, office);
    const totals = summarizeOffice(office);
    const pinnedInput = structuredClone(input);
    let after = office.asOf, expires = office.validUntil;
    function clock() {
      budget.assertActive();
      const at = now();
      requireEvidence(count(at) && at >= after && at < expires);
      return (after = at);
    }
    async function sourceRead(reader, lookup = {}) {
      clock();
      budget.consume('source_read');
      const signal = budget.signal;
      let abort;
      try {
        const cancelled = new Promise((_, reject) => {
          abort = () => reject(new Error('Review expired.'));
          signal.addEventListener('abort', abort, { once: true });
        });
        return structuredClone(await Promise.race([reader({ ...lookup, signal }), cancelled]));
      } finally { signal.removeEventListener('abort', abort); }
    }
    async function read() {
      const since = clock();
      const closure = await sourceRead(readClosure);
      requireEvidence(count(closure.observedAt) && closure.observedAt >= since
        && closure.observedAt <= clock() && count(closure.validUntil));
      expires = Math.min(expires, closure.validUntil);
      clock();
      closureMatches(closure, office, input, totals);
      const { observedAt, validUntil, ...stable } = closure;
      return stable;
    }
    const closure = await read();
    requireEvidence(typeof readSnapshot === 'function' && ![readClosure, readOutcomes].includes(readSnapshot));
    let review;
    const outcomes = await reviewCallOutcomes(report, { reviewDigest, now: clock, readOutcomes: async options => {
      const source = structuredClone(await readOutcomes(options));
      review = source.review;
      return source;
    } });
    matchReview(office, review);
    requireEvidence(outcomes.capturedCalls === totals.connectedCalls
      && (outcomes.confirmedBookings ?? 0) === totals.bookedByOffice
      && outcomes.repeatCalls === totals.repeatCalls && outcomes.spamCalls === totals.flaggedCalls
      && outcomes.unsuitableCalls === totals.unsuitableCalls && outcomes.existingUpdates === totals.existingJobCalls
      && outcomes.unclassifiedCalls === totals.unclassifiedCalls
      && (outcomes.qualifiedOpportunities === null || outcomes.qualifiedOpportunities === totals.eligibleRequests));
    const expiresAt = recipientExpiry(await sourceRead(readSnapshot, { dealId: closure.dealId }),
      clock(), closure, office, input);
    expires = Math.min(expires, expiresAt);
    clock();
    // A dispatcher can resolve a callback while restoration is being read.
    // Check the office revision last so stale totals cannot leave this review.
    requireEvidence(isDeepStrictEqual(closure, await read()) && await isCurrentOfficeSnapshot(office)
      && isDeepStrictEqual(input, pinnedInput));
    const comparison = compare(office, closure.comparison);
    const result = { totals, comparison, stopReason: input.deployment.STOP_REASON,
      inFlightOvershoot: Math.max(0, totals.connectedCalls - input.deployment.CALL_LIMIT),
      completedCallbacks: outcomes.completedCallbacks, completedJobs: outcomes.recoveredJobs,
      recommendation: recommendation(totals, comparison, closure.capacity), revenueForecast: null };
    clock();
    return Object.freeze(result);
  } catch { throw new Error('Results Review requires reconciliation.'); }
}

// Equal elapsed time alone does not establish comparable shop hours.
// Require the same local clock and the same staffed and custom windows.
// Only the new Development review has this evidence. Historical reports
// retain their original scope. The test itself is bounded to one week.
function comparableWindow(office, plan, baseline) {
  if (baseline === null) return null;
  requireEvidence(exact(baseline, ['source', 'staffing', 'scope', 'startAt', 'endAt', 'lineRef',
    'scheduleRef', 'evidenceClass', 'connectedCalls', 'eligibleRequests', 'missedRequests']));
  const prior = comparableRecords(office, baseline);
  if (!prior || baseline.source !== 'independent_readback' || baseline.staffing !== 'comparable'
      || (office.startAt - prior.startAt) % 60000 !== 0) return null;
  for (const schedule of [plan.businessHours, plan.customHours].filter(Boolean)) {
    let at = office.startAt;
    while (at < office.endAt) {
      const current = localWindow(schedule, at);
      const former = localWindow(schedule, prior.startAt + (at - office.startAt));
      // Compare dates in the shop's calendar. The elapsed UTC offset between
      // two local Mondays can change across daylight saving time.
      const daysApartMs = Date.parse(current.date) - Date.parse(former.date);
      if (daysApartMs < week || daysApartMs % week !== 0
          || current.wall !== former.wall || current.rule !== former.rule) return null;
      at += 60000 - at % 60000;
    }
  }
  return prior;
}

// Internal schedule comparison only. Keep the historical after-hours
// report and its separate audience, suppression and delivery gates intact.
// Take the final office read after the connection and outcome join.
async function reviewPilotTraffic(office, plan, history, now = Date.now) {
  try {
    const at = now();
    const attribution = summarizePilotTraffic(office, plan, history, at);
    const pinnedHistory = structuredClone(history);
    const totals = summarizeOffice(office);
    const comparison = comparableWindow(office, plan, history.baseline);
    const complete = ['seven_day_limit_reached', 'call_limit_reached'].includes(history.stopReason)
      && !attribution.pickup.unknown.connectedCalls && !attribution.unknownOrigins && !attribution.inFlightOvershoot;
    const advice = complete ? recommendation(totals, comparison, history.capacity) : 'gather_more_evidence';
    const expiresAt = Math.min(office.validUntil, history.validUntil);
    requireEvidence(await isCurrentOfficeSnapshot(office));
    const checkedAt = now();
    requireEvidence(count(checkedAt) && checkedAt >= at && checkedAt < expiresAt
      && isDeepStrictEqual(history, pinnedHistory));
    return Object.freeze({ totals, ...attribution, comparison, stopReason: history.stopReason,
      recommendation: advice, revenueForecast: null });
  } catch { throw new Error('Call attribution requires reconciliation.'); }
}

module.exports = { summarizeOffice, reviewPilotResults, reviewPilotTraffic };
