'use strict';

const { isPilotSchedule } = require('./pilot-plan');
const { exact, records, reference } = require('./carrier-evidence');
const { inWindow, localWindow, customWindow, sameHandling, callFields, traceHandling } = require('./coverage-rules');
const { verifiedPilotFollowUp } = require('./pilot-follow-up');

const week = 168 * 60 * 60 * 1000;
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const positive = value => Number.isSafeInteger(value) && value > 0;
const hold = reason => Object.freeze({ disposition: 'hold', reason });

const required = {
  AfterHoursOnly: ['staff', 'closed'],
  NoAnswerOverflowOnly: ['staff', 'missed', 'unchanged'],
  AfterHoursAndOverflow: ['staff', 'missed', 'closed'],
  AlwaysOn: ['first_open', 'first_closed'],
  CustomHours: ['before_start', 'inside_start', 'inside_end', 'after_end'],
};

// Derive each scenario from the time, call path and measured staff trace.
// A test label alone cannot establish that the intended route was exercised.
function probeKind(plan, call, capacity) {
  if (!sameHandling(plan, call.receivedAt, call.observedAt)) return null;
  const result = traceHandling(plan, call, capacity, call.observedAt);
  const open = inWindow(plan.businessHours, call.receivedAt);
  if (result.disposition === 'staff' && result.reason === 'answered'
    && open && call.path.length === 1) return 'staff';
  const outside = result.disposition === 'outside_window' && call.path.length === 1 && call.staff === 'not_rung';
  if (plan.coverageMode === 'CustomHours') {
    // Compare the four chronological positions below. A one-minute
    // window or gap can border a transition on both sides of a sample.
    if (outside) return 'outside';
    return result.disposition === 'admission_required' ? 'inside' : null;
  }
  if (outside) return 'unchanged';
  if (result.disposition !== 'admission_required') return null;
  if (result.reason === 'always_on') return open ? 'first_open' : 'first_closed';
  return { after_hours: 'closed', overflow: 'missed' }[result.reason];
}

function current(row, plan, now) {
  return row.routeRef === plan.routeRef && time(row.observedAt) && time(row.validUntil)
    && row.observedAt <= now && now < row.validUntil;
}

function validTrace(call, plan) {
  return exact(call, callFields) && call.routeRef === plan.routeRef && reference(call.callRef)
    && time(call.receivedAt) && call.state === 'offered' && time(call.observedAt)
    && call.receivedAt <= call.observedAt && time(call.validUntil) && call.observedAt < call.validUntil;
}

const setupFields = ['version', 'routeRef', 'signedRef', 'verifiedRef', 'signedAt', 'verifiedAt',
  'stagedAt', 'afterHoursCheckAt', 'probes', 'restoredAt', 'observedAt', 'validUntil'];
const activationFields = ['routeRef', 'signedRef', 'verifiedMode', 'activationRef', 'approvedAt',
  'activeSince', 'verifiedConcurrency', 'connectedCalls', 'permission', 'routing', 'stoppedAt',
  'observedAt', 'validUntil'];

function verifiedTests(plan, setup, route, call) {
  if (setup.version !== plan.version || !reference(setup.signedRef) || setup.signedRef !== route.signedRef
    || setup.signedRef !== setup.verifiedRef || !reference(route.activationRef)
    || setup.signedRef === route.activationRef || route.verifiedMode !== plan.coverageMode
    || ![setup.signedAt, setup.verifiedAt, setup.stagedAt, setup.afterHoursCheckAt,
      setup.restoredAt, route.approvedAt, route.activeSince].every(time)
    || !(setup.signedAt <= setup.verifiedAt && setup.verifiedAt <= setup.stagedAt
      && setup.restoredAt <= route.approvedAt && route.approvedAt < route.activeSince
      && setup.restoredAt <= setup.observedAt)) return false;

  const missing = new Set(required[plan.coverageMode]);
  const probes = records(setup.probes, missing.size);
  const seen = new Set([call.callRef]);
  const observed = new Map();
  const custom = [];
  for (const probe of probes) {
    if (!validTrace(probe, plan) || seen.has(probe.callRef) || !positive(probe.simultaneousCalls)
      || probe.simultaneousCalls > route.verifiedConcurrency || probe.receivedAt < setup.stagedAt
      || probe.receivedAt < setup.afterHoursCheckAt || probe.observedAt >= setup.restoredAt) return false;
    const kind = probeKind(plan, probe, route.verifiedConcurrency);
    if (plan.coverageMode === 'CustomHours') {
      custom.push({ kind, at: probe.receivedAt });
    } else {
      if (!missing.delete(kind)) return false;
      observed.set(kind, probe.receivedAt);
    }
    seen.add(probe.callRef);
  }
  if (custom.length) {
    custom.sort((a, b) => a.at - b.at);
    const positions = required.CustomHours;
    const expected = ['outside', 'inside', 'inside', 'outside'];
    for (const [index, sample] of custom.entries()) {
      if (sample.kind !== expected[index]) return false;
      observed.set(positions[index], sample.at);
      missing.delete(positions[index]);
    }
  }
  if (missing.size) return false;
  // The reader must supply the probes for this actual window. A Friday
  // evening trace cannot qualify a different Monday opening, even under
  // the same weekly revision. Exceptional hours have their own date key.
  if (plan.coverageMode === 'AlwaysOn') return true;
  if (plan.coverageMode !== 'CustomHours') {
    const offered = localWindow(plan.businessHours, call.receivedAt);
    const matching = kind => localWindow(plan.businessHours, observed.get(kind)).rule === offered.rule;
    if (offered.open) return matching('staff') && (!observed.has('missed') || matching('missed'));
    if (observed.has('unchanged')) return true; // Closed hours are not served in overflow-only mode.
    return matching('closed');
  }
  for (const [first, last] of [['before_start', 'inside_start'], ['inside_end', 'after_end']]) {
    if (Math.floor(observed.get(last) / 60000) !== Math.floor(observed.get(first) / 60000) + 1) return false;
  }
  const start = observed.get('inside_start'), end = observed.get('inside_end');
  if (!sameHandling(plan, start, end)) return false;
  const offered = localWindow(plan.customHours, call.receivedAt);
  if (!offered.open) return true; // traceHandling keeps the original routing outside the window.
  const key = customWindow(plan.customHours, call.receivedAt);
  return key !== null && key === customWindow(plan.customHours, start)
    && key === customWindow(plan.customHours, end);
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
  if (!isPilotSchedule(plan) || !time(nowMs) || !exact(evidence, ['callRef', 'call', 'setup', 'route', 'followUp'])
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
    if (!verifiedTests(plan, setup, route, call)) return hold('schedule_unverified');
    if (!verifiedPilotFollowUp(plan, followUp, nowMs) || followUp.observedAt > route.observedAt
      || followUp.paths.some(path => path.testedAt < setup.stagedAt || path.testedAt >= setup.restoredAt)) {
      return hold('follow_up_unverified');
    }
    return traceHandling(plan, call, route.verifiedConcurrency, nowMs);
  } catch {
    return hold('evidence_unavailable');
  }
}

module.exports = { decidePilotCoverage };
