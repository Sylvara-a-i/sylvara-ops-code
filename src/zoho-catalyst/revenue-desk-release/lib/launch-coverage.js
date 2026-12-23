'use strict';

const { createHash } = require('node:crypto');
const { snapshotBinding } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { identifier } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation');
const { exact, reference } = require('./carrier-evidence');
const { reviewSchedule, inWindow, reviewLine, traceHandling, callShape } = require('./coverage-rules');
const { verifiedLineChecks } = require('./coverage-verification');

const reviewed = new WeakSet();
const instant = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const positive = value => Number.isSafeInteger(value) && value > 0;

function requirePlan(ok) {
  if (!ok) throw new Error('Reviewed Launch coverage required.');
}

/** Pin an approved paid configuration to one location and its exact line pair.
 * The digest correlates trusted readbacks. It does not authenticate the host. */
function reviewCoverage(input) {
  const updated = exact(input, ['binding', 'locationId', 'ruleVersion', 'coverageMode', 'businessHours',
    'customHours', 'mainRef', 'numberRef', 'answering']);
  requirePlan((updated || exact(input, ['binding', 'locationId', 'ruleVersion', 'coverageMode', 'businessHours',
    'customHours', 'mainRef', 'numberRef', 'ringSeconds']))
    && exact(input.binding, ['companyId', 'agentId', 'configurationVersion', 'destinationId', 'environment', 'profile']));
  const binding = snapshotBinding(input.binding);
  const locationId = identifier(input.locationId, 'locationId', 96);
  const ruleVersion = identifier(input.ruleVersion, 'ruleVersion', 96);
  // Preserve the existing field order so issued Launch references remain stable.
  const plan = { binding, locationId, ruleVersion, ...reviewLine(input) };
  const revision = updated ? 'launch-coverage/2' : 'launch-coverage/1';
  const routeRef = createHash('sha256').update(JSON.stringify([revision, plan])).digest('hex');
  const snapshot = Object.freeze({ ...plan, routeRef });
  reviewed.add(snapshot);
  return snapshot;
}

const routeFields = ['routeRef', 'service', 'activationVerified', 'permission', 'activeSince', 'routing', 'restorationTested',
  'afterHoursVerifiedAt', 'verifiedMode', 'modeVerifiedAt', 'verifiedConcurrency', 'observedAt', 'validUntil'];
const hold = reason => Object.freeze({ disposition: 'hold', reason });

function current(row, plan, now) {
  return row.routeRef === plan.routeRef && instant(row.observedAt) && instant(row.validUntil)
    && row.observedAt <= now && now < row.validUntil;
}

/**
 * The trusted host supplies the incoming reference, independent call trace and
 * final paid permission/route readback. activeSince marks the uninterrupted
 * overlap of paid activation, permission and routing on the current revision.
 * Concurrency includes this incoming call.
 * Only launch-phone-admission can claim a call. This check never grants media,
 * reserves a slot, settles usage or treats a repeated check as a new call.
 */
function decideCoverage(plan, evidence, nowMs) {
  if (!reviewed.has(plan) || !instant(nowMs) || !exact(evidence, ['callRef', 'call', 'route'])
    || !reference(evidence.callRef) || !callShape(plan, evidence.call)
    || !exact(evidence.route, plan.answering ? [...routeFields, 'checks'] : routeFields)) return hold('evidence_unavailable');
  const { call, route } = evidence;
  if (!current(call, plan, nowMs) || call.callRef !== evidence.callRef || call.state !== 'offered'
    || !instant(call.receivedAt)
    || call.receivedAt > call.observedAt || !current(route, plan, nowMs)
    || route.observedAt < call.observedAt) return hold('readback_unverified');
  if (route.service !== 'active' || route.activationVerified !== true || route.permission !== 'current'
    || !positive(route.activeSince) || route.activeSince > call.receivedAt) {
    return hold('permission_unverified');
  }
  if (route.routing !== 'active' || route.restorationTested !== true) return hold('routing_unavailable');
  if (route.verifiedMode !== plan.coverageMode || !positive(route.afterHoursVerifiedAt)
    || !instant(route.modeVerifiedAt) || route.afterHoursVerifiedAt > route.modeVerifiedAt
    || (plan.coverageMode !== 'AfterHoursOnly' && route.afterHoursVerifiedAt === route.modeVerifiedAt)
    || route.modeVerifiedAt > call.receivedAt) return hold('mode_unverified');

  if (plan.answering) {
    const { checks } = route;
    if (!exact(checks, ['stagedAt', 'restoredAt', 'probes', 'line', 'afterHoursCheckAt'])
      || checks.afterHoursCheckAt !== route.afterHoursVerifiedAt
      || !verifiedLineChecks(plan, checks, call, route.verifiedConcurrency)
      || checks.restoredAt > route.modeVerifiedAt || route.modeVerifiedAt > route.activeSince) {
      return hold('mode_unverified');
    }
  }
  return traceHandling(plan, call, route.verifiedConcurrency, nowMs);
}

// Check the original admission, not today's hours. A route decision alone
// cannot establish that the accepted call owned this paid operation.
function matchesPaidAdmission(plan, admission, call, activeSince) {
  return exact(admission, ['callId', 'status', 'admittedAtMs', 'evidence'])
    && admission.callId === call.callId && admission.status === 'admitted'
    && instant(activeSince) && instant(admission.admittedAtMs) && admission.admittedAtMs <= call.connectedAtMs
    && admission.evidence?.callRef === call.callRef && admission.evidence?.route?.activeSince >= activeSince
    && decideCoverage(plan, admission.evidence, admission.admittedAtMs).disposition === 'admission_required';
}

module.exports = { reviewSchedule, inWindow, reviewCoverage, decideCoverage, matchesPaidAdmission };
