'use strict';

const { isPilotSchedule } = require('./pilot-plan');
const { isDeepStrictEqual } = require('node:util');
const { exact, records, reference } = require('./carrier-evidence');
const { traceHandling } = require('./coverage-rules');
const { validTrace, verifiedLineChecks } = require('./coverage-verification');
const { verifiedPilotFollowUp, verifiedOfficeRehearsal } = require('./pilot-follow-up');
const { pilotCallbackDue } = require('./pilot-callback-clock');

const week = 168 * 60 * 60 * 1000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const positive = value => Number.isSafeInteger(value) && value > 0;
const hold = reason => Object.freeze({ disposition: 'hold', reason });

function current(row, plan, now) {
  return row.routeRef === plan.routeRef && time(row.observedAt) && time(row.validUntil)
    && row.observedAt <= now && now < row.validUntil;
}

const setupFields = ['version', 'routeRef', 'signedRef', 'verifiedRef', 'signedAt', 'verifiedAt',
  'stagedAt', 'afterHoursCheckAt', 'line', 'probes', 'restoredAt', 'observedAt', 'validUntil'];
const activationFields = ['routeRef', 'signedRef', 'verifiedMode', 'activationRef', 'approvedAt',
  'activeSince', 'verifiedConcurrency', 'connectedCalls', 'permission', 'routing', 'stoppedAt',
  'observedAt', 'validUntil'];

// A carrier activation can be newer than the original test. Reconcile its
// counter against the complete journey-level connection read, including
// earlier windows and revisions. The durable owner must recheck on claim.
function withinLimits(plan, limit, route, callRef, now) {
  if (!exact(limit, ['source', 'complete', 'scope', 'journeyRef', 'dealRef', 'activationRef', 'mainRef',
    'startedAt', 'stoppedAt', 'connections', 'observedAt', 'validUntil'])
    || limit.source !== 'independent_test_readback' || limit.complete !== true || limit.stoppedAt !== null
    || !isDeepStrictEqual(limit.scope, plan.scope) || limit.journeyRef !== plan.journeyRef
    || limit.dealRef !== plan.dealRef || limit.activationRef !== route.activationRef || limit.mainRef !== plan.mainRef
    || !time(limit.startedAt) || limit.startedAt > route.activeSince || now - limit.startedAt >= week
    || !time(limit.observedAt) || limit.observedAt < route.observedAt || limit.observedAt > now
    || !time(limit.validUntil) || now >= limit.validUntil) return false;
  const seen = new Set([callRef]);
  const connections = records(limit.connections, 24, 0);
  for (const row of connections) {
    if (!exact(row, ['callRef', 'conversationRef', 'connectedAt', 'recordedAt'])
      || !time(row.connectedAt) || !time(row.recordedAt) || row.connectedAt < limit.startedAt
      || row.connectedAt > row.recordedAt || row.recordedAt > limit.observedAt) return false;
    for (const key of [row.callRef, row.conversationRef]) {
      if (!reference(key) || seen.has(key)) return false;
      seen.add(key);
    }
  }
  return connections.length === route.connectedCalls;
}

function verifiedTests(plan, setup, route, call) {
  if (setup.version !== plan.version || !reference(setup.signedRef) || setup.signedRef !== route.signedRef
    || setup.signedRef !== setup.verifiedRef || !reference(route.activationRef)
    || setup.signedRef === route.activationRef || route.verifiedMode !== plan.coverageMode
    || ![setup.signedAt, setup.verifiedAt, setup.stagedAt, setup.afterHoursCheckAt,
      setup.restoredAt, route.approvedAt, route.activeSince].every(time)
    || !(setup.signedAt <= setup.verifiedAt && setup.verifiedAt <= setup.stagedAt
      && setup.restoredAt <= route.approvedAt && route.approvedAt < route.activeSince
      && setup.restoredAt <= setup.observedAt)) return false;

  return verifiedLineChecks(plan, setup, call, route.verifiedConcurrency);
}

/**
 * Read-only check for authenticated Development readers. A trusted host
 * must bind the signed submission to this proposal, verify the immutable
 * staging and restoration records, then take the final active-route read.
 * The after-hours engineering check confers no permission on a shop's line.
 * An eligible result still needs the existing durable admission owner and
 * consent, activation and stop rechecks. Never call a carrier here.
 */
function decidePilotCoverage(plan, evidence, nowMs) {
  if (!isPilotSchedule(plan) || !time(nowMs) || !exact(evidence, ['callRef', 'call', 'setup', 'route', 'followUp', 'limit', 'office'])
    || !reference(evidence.callRef) || !validTrace(evidence.call, plan)
    || !exact(evidence.setup, setupFields) || !exact(evidence.route, activationFields)) {
    return hold('evidence_unavailable');
  }
  const { callRef, call, setup, route, followUp } = evidence;
  if (![call, setup, route].every(item => current(item, plan, nowMs))
    || call.callRef !== callRef || route.observedAt < Math.max(call.observedAt, setup.observedAt)) {
    return hold('readback_unverified');
  }
  if (route.permission !== 'current' || route.routing !== 'active' || route.stoppedAt !== null
    || !positive(route.verifiedConcurrency) || !time(route.activeSince) || route.activeSince > call.receivedAt
    || !Number.isSafeInteger(route.connectedCalls) || route.connectedCalls < 0 || route.connectedCalls >= 25
    || nowMs - route.activeSince >= week) return hold('admission_closed');
  try {
    if (!withinLimits(plan, evidence.limit, route, callRef, nowMs)) return hold('admission_closed');
    if (!verifiedTests(plan, setup, route, call)) return hold('schedule_unverified');
    const stagedRefs = setup.probes.map(row => (row.trace ?? row).callRef);
    if (!verifiedOfficeRehearsal(plan, setup, evidence.office,
      new Set([callRef, setup.signedRef, plan.routeRef, route.activationRef, ...stagedRefs]))) {
      return hold('office_unverified');
    }
    if (!verifiedPilotFollowUp(plan, followUp, nowMs) || followUp.observedAt > route.observedAt
      || followUp.paths.some(path => path.testedAt < setup.stagedAt || path.testedAt >= setup.restoredAt)) {
      return hold('follow_up_unverified');
    }
    const decision = traceHandling(plan, call, route.verifiedConcurrency, nowMs);
    if (decision.disposition === 'admission_required'
      && pilotCallbackDue(plan, nowMs, followUp.staffedThrough) === null) return hold('staffing_unverified');
    return decision;
  } catch {
    return hold('evidence_unavailable');
  }
}

module.exports = { decidePilotCoverage };
