'use strict';

const { isDeepStrictEqual } = require('node:util');
const { isOfficeSnapshot } = require('./office-follow-through');
const { exact, records, reference } = require('./carrier-evidence');
const { isPilotSchedule } = require('./pilot-plan');
const { decidePilotCoverage } = require('./pilot-coverage');
const { rehearsalOfficeRefs } = require('./pilot-follow-up');
const { sameHandling } = require('./coverage-rules');
const { STOP_REASON_TO_CRM, ROLLBACK_CONTROL_REASON_TO_CRM } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/contracts');

const week = 168 * 3600000;
const instant = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const envelope = ['source', 'access', 'complete', 'scope', 'periodId', 'officeVersion', 'lineRef',
  'scheduleRef', 'routeRef', 'signedRef', 'activationRef', 'evidenceRevision', 'activeSince', 'stoppedAt', 'stopReason',
  'settledAt', 'originalRouteRef', 'restoredRouteRef', 'restoredAt', 'observedAt', 'validUntil',
  'returnCheck', 'baseline', 'capacity', 'connections', 'origins'];
const connection = ['callId', 'sourceEvidenceId', 'callRef', 'admissionDigest', 'conversationRef',
  'admittedAt', 'connectedAt', 'recordedAt', 'connectedMs', 'offer'];

function check(ok) {
  if (!ok) throw new Error('Call attribution requires reconciliation.');
}

function validate(office, plan, history, at) {
  check(isOfficeSnapshot(office) && isPilotSchedule(plan) && exact(history, envelope)
    && history.source === 'independent_readback' && history.access === 'approved' && history.complete === true
    && exact(history.scope, ['companyId', 'locationId', 'environment', 'profile'])
    && isDeepStrictEqual(history.scope, office.scope) && isDeepStrictEqual(history.scope, plan.scope)
    && history.periodId === office.periodId && history.officeVersion === office.version
    && history.lineRef === office.lineRef && history.scheduleRef === office.scheduleRef
    && history.lineRef === plan.mainRef && history.scheduleRef === plan.routeRef
    && history.routeRef === plan.routeRef && reference(history.signedRef) && reference(history.activationRef)
    && typeof history.evidenceRevision === 'string' && /^[a-f0-9]{40}$/.test(history.evidenceRevision)
    && history.signedRef !== history.activationRef && history.activeSince === office.startAt
    && history.stoppedAt === office.endAt && history.stoppedAt <= office.startAt + week
    && history.originalRouteRef === plan.answering.restoreRef && history.originalRouteRef === history.restoredRouteRef
    && [at, history.activeSince, history.stoppedAt, history.settledAt, history.restoredAt,
      history.observedAt, history.validUntil].every(instant)
    && history.stoppedAt <= history.settledAt && history.settledAt <= history.observedAt
    && history.stoppedAt <= history.restoredAt && history.restoredAt <= history.observedAt
    && office.asOf <= history.observedAt && history.observedAt <= at
    && at < history.validUntil && at < office.validUntil
    && ['available', 'none', 'unknown'].includes(history.capacity));
  // Line and activation identifiers can overlap between installations.
  // Pin the independently read first call to this exact signed switchback.
  const next = history.returnCheck;
  check(exact(next, ['source', 'scope', 'lineRef', 'routeRef', 'signedRef', 'activationRef', 'evidenceRevision',
    'restoredAt', 'sequence', 'callRef', 'receivedAt', 'recipientRef', 'outcome', 'observedAt'])
    && next.source === 'independent_readback' && exact(next.scope, Object.keys(plan.scope))
    && isDeepStrictEqual(next.scope, plan.scope) && next.routeRef === plan.routeRef
    && next.signedRef === history.signedRef && next.evidenceRevision === history.evidenceRevision
    && next.lineRef === plan.mainRef && next.activationRef === history.activationRef
    && next.restoredAt === history.restoredAt
    && next.sequence === 1 && reference(next.callRef) && next.recipientRef === history.originalRouteRef
    && ['answered', 'voicemail'].includes(next.outcome)
    && instant(next.receivedAt) && instant(next.observedAt)
    && next.restoredAt < next.receivedAt && next.receivedAt < next.observedAt && next.observedAt <= history.observedAt);
}

// Recheck the exact offer as it existed at admission. Coverage mode, a
// terminal label or an AI classification cannot establish a missed ring.
function reason(plan, history, entry) {
  const { offer, admittedAt, connectedAt } = entry;
  if (offer === null) return { window: 'unknown', pickup: 'unknown' };
  const decision = decidePilotCoverage(plan, offer, admittedAt);
  check(decision.disposition === 'admission_required' && offer.callRef === entry.callRef
    && offer.route.activationRef === history.activationRef && offer.route.signedRef === history.signedRef
    && offer.limit.startedAt === history.activeSince
    && sameHandling(plan, offer.call.receivedAt, connectedAt));
  return { window: decision.reason, pickup: offer.call.staff === 'not_rung' ? 'first' : offer.call.staff };
}

// A read can tie another connection at millisecond precision. Bound
// the counter by the strictly earlier and same-instant writes without
// ever letting the not-yet-admitted call count itself.
function checkCounters(times, offers, byReference) {
  let earlier = 0, through = 0;
  const snapshots = [];
  for (const entry of offers.sort((a, b) => a.offer.limit.observedAt - b.offer.limit.observedAt)) {
    const { limit, route } = entry.offer;
    while (earlier < times.length && times[earlier] < limit.observedAt) earlier++;
    while (through < times.length && times[through] <= limit.observedAt) through++;
    const other = through - Number(entry.recordedAt === limit.observedAt);
    check(earlier <= route.connectedCalls && route.connectedCalls <= other);
    // Equal totals can conceal a different caller or a fabricated tie.
    // The route and limit reads must describe the very same prior set.
    for (const prior of limit.connections) {
      const actual = byReference.get(prior.callRef);
      check(actual && actual !== entry && actual.conversationRef === prior.conversationRef
        && actual.connectedAt === prior.connectedAt && actual.recordedAt === prior.recordedAt
        && actual.recordedAt <= route.observedAt);
    }
    const required = limit.connections.filter(row => row.recordedAt < limit.observedAt);
    check(required.length === earlier);
    snapshots.push(new Set(limit.connections.map(row => row.callRef)));
  }
  // One append-only ledger can show equal counts to simultaneous offers,
  // but a larger count must retain every earlier member. Since an offer
  // cannot include itself, two tied calls cannot both precede each other.
  snapshots.sort((a, b) => a.size - b.size);
  for (let i = 1; i < snapshots.length; i++) {
    for (const ref of snapshots[i - 1]) check(snapshots[i].has(ref));
  }
}

// A resumed route may have a new observation time. Its original signed
// setup, rehearsal and approval must still identify one decision.
function originalDecision({ setup, route, followUp, office }) {
  return { signedAt: setup.signedAt, verifiedAt: setup.verifiedAt, stagedAt: setup.stagedAt,
    restoredAt: setup.restoredAt, afterHoursCheckAt: setup.afterHoursCheckAt,
    line: setup.line, probes: setup.probes, paths: followUp.paths, office,
    approvedAt: route.approvedAt, verifiedConcurrency: route.verifiedConcurrency };
}

function matchConnections(office, plan, history) {
  const remaining = new Map(office.calls.map(call => [call.callId, call]));
  // A static routing or approval reference cannot establish a new call.
  const routes = new Map(), used = new Set([plan.mainRef, plan.numberRef, plan.routeRef,
    plan.journeyRef, plan.dealRef, plan.setupRevision, history.signedRef, history.activationRef,
    plan.answering.restoreRef, plan.answering.safeRef, plan.answering.urgentRef,
    plan.answering.staff?.targetRef, plan.answering.onCall?.targetRef,
    plan.followUp.humanRef, plan.followUp.voicemailRef, plan.followUp.inboxRef]);
  const returned = history.returnCheck.callRef;
  check(!used.has(returned) && ![office.version, office.periodId, plan.scope.companyId, plan.scope.locationId,
    plan.followUp.ownerId, plan.followUp.backupOwnerId].includes(returned));
  for (const row of [...office.calls, ...office.requests]) {
    check(![row.callId, row.requestId, row.issueRef, row.contactRef, row.jobRef, row.sourceRevision,
      row.appointmentRef].includes(returned) && row.history.every(event => event.evidenceId !== returned));
  }
  used.add(returned);
  const byReference = new Map();
  const times = [], offers = [];
  for (const entry of records(history.connections, remaining.size, remaining.size)) {
    check(exact(entry, connection));
    const call = remaining.get(entry.callId);
    check(call && remaining.delete(entry.callId) && entry.sourceEvidenceId === call.history[0].evidenceId
      && entry.connectedAt === call.connectedAt && entry.connectedMs === call.connectedMs
      && instant(entry.admittedAt) && instant(entry.recordedAt) && history.activeSince <= entry.admittedAt
      && entry.admittedAt < history.stoppedAt && entry.admittedAt <= entry.connectedAt
      && entry.connectedAt <= entry.recordedAt && entry.recordedAt <= history.settledAt
      && entry.connectedAt + entry.connectedMs <= history.settledAt);
    for (const key of [entry.callRef, entry.admissionDigest, entry.conversationRef]) {
      check(reference(key) && !used.has(key));
      used.add(key);
    }
    times.push(entry.recordedAt);
    byReference.set(entry.callRef, entry);
    routes.set(entry.callId, reason(plan, history, entry));
    if (entry.offer !== null) offers.push(entry);
  }
  const original = offers.length && originalDecision(offers[0].offer);
  if (original) for (const id of rehearsalOfficeRefs(original.office)) check(!used.has(id));
  for (const { offer } of offers) {
    check(isDeepStrictEqual(originalDecision(offer), original));
    for (const sample of offer.setup.probes) check(!used.has((sample.trace ?? sample).callRef));
  }
  // The durable recording of the 25th connection closes admission.
  // Keep any real concurrent overshoot. Do not cut the list down to 25.
  times.sort((a, b) => a - b);
  checkCounters(times, offers, byReference);
  const limit = times[24];
  const stop = history.stopReason;
  const expiry = office.startAt + week;
  if (limit !== undefined && limit < expiry && limit <= office.endAt) {
    check(stop === 'call_limit_reached' && office.endAt === limit);
  } else {
    check(office.calls.every(call => call.connectedAt < office.endAt)
      && (office.endAt === expiry ? stop === 'seven_day_limit_reached'
        : stop !== 'seven_day_limit_reached' && stop !== 'call_limit_reached'
          && (STOP_REASON_TO_CRM.has(stop) || ROLLBACK_CONTROL_REASON_TO_CRM.has(stop))));
  }
  return routes;
}

function bucket() {
  return { connectedCalls: 0, connectedMs: 0, newRequests: 0, repeats: 0, bookedByOffice: 0,
    existingJobs: 0, flagged: 0, unsuitable: 0, unclassified: 0, unconfirmedOrigin: 0 };
}

/** Private Development projection. The trusted host supplies a complete,
 * independently authenticated history linked to this office revision.
 * Missing route observations remain unknown. Conflicting evidence blocks
 * the comparison. No addresses, destinations or source keys leave here.
 */
function summarizePilotTraffic(office, plan, history, at) {
  validate(office, plan, history, at);
  const routes = matchConnections(office, plan, history);
  const groups = { after_hours: bucket(), overflow: bucket(), always_on: bucket(), custom: bucket(), unknown: bucket() };
  // Window and pickup are separate dimensions. A 24-hour or on-call
  // miss is still a verified miss. A first answer never proves one.
  const pickup = { first: bucket(), busy: bucket(), no_answer: bucket(), unknown: bucket() };
  function buckets(id) {
    const route = routes.get(id);
    return [groups[route.window], pickup[route.pickup]];
  }
  const service = office.requests.filter(row => row.category === 'service_request');
  const requests = new Map(service.map(row => [row.requestId, row]));
  const calls = new Map(office.calls.map(row => [row.callId, row]));
  for (const call of office.calls) for (const group of buckets(call.callId)) {
    group.connectedCalls++;
    group.connectedMs += call.connectedMs;
    check(Number.isSafeInteger(group.connectedMs));
    if (call.category === 'existing_job') group.existingJobs++;
    else if (call.category === 'unsuitable') group.unsuitable++;
    else if (call.category === 'uncertain') group.unclassified++;
    else if (call.category !== 'service_request') group.flagged++;
  }
  // A later correction can reorder the request's members. Use explicit
  // issue lineage and the original connection time, never list position.
  let unknownOrigins = 0;
  for (const origin of records(history.origins, service.length, service.length)) {
    check(exact(origin, ['requestId', 'issueRef', 'originalCallId']));
    const request = requests.get(origin.requestId);
    check(request && requests.delete(origin.requestId) && request.issueRef === origin.issueRef);
    const original = calls.get(origin.originalCallId);
    if (origin.originalCallId === null) unknownOrigins++;
    else check(original && original.requestId === request.requestId && original.category === 'service_request');
    for (const id of request.callIds) for (const group of buckets(id)) {
      if (!original) group.unconfirmedOrigin++;
      else if (id === original.callId) {
        group.newRequests++;
        if (request.bookingStatus === 'office') group.bookedByOffice++;
      } else {
        check(original.connectedAt <= calls.get(id).connectedAt);
        group.repeats++;
      }
    }
  }
  for (const value of [...Object.values(groups), ...Object.values(pickup)]) Object.freeze(value);
  return Object.freeze({ groups: Object.freeze(groups), pickup: Object.freeze(pickup),
    verifiedMissedCalls: pickup.busy.connectedCalls + pickup.no_answer.connectedCalls,
    firstRequestsOnMissedCalls: pickup.busy.newRequests + pickup.no_answer.newRequests, unknownOrigins,
    returnOutcome: history.returnCheck.outcome,
    inFlightOvershoot: Math.max(0, office.calls.length - 25), incrementalRevenue: null });
}

module.exports = { summarizePilotTraffic };
