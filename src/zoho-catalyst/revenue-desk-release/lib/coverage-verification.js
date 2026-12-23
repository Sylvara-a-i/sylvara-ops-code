'use strict';

const { isDeepStrictEqual } = require('node:util');
const { exact, records, reference } = require('./carrier-evidence');
const { callShape, localWindow, customWindow, sameHandling, traceHandling, timelyPickup, handling } = require('./coverage-rules');

const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const minute = at => Math.floor(at / 60000);

function validTrace(call, plan) {
  return callShape(plan, call) && call.routeRef === plan.routeRef && reference(call.callRef)
    && time(call.receivedAt) && call.state === 'offered' && time(call.observedAt)
    && call.receivedAt <= call.observedAt && time(call.validUntil) && call.observedAt < call.validUntil;
}

function outcomes(rule) {
  if (!rule) return ['not_rung'];
  const conditions = rule.condition === 'either' ? ['busy', 'no_answer'] : [rule.condition];
  return ['answered', ...conditions];
}

// In a custom window, prove original handling on both sides and the selected
// rule at both edges. A staff pickup is a separate successful rehearsal.
function customChecks(plan, samples, at) {
  const rule = plan.answering.staff;
  const outside = samples.filter(s => s.result === 'outside_window');
  const inside = samples.filter(s => s.result === 'admission_required');
  const staff = samples.filter(s => s.result === 'staff');
  if (outside.length !== 2 || inside.length !== 2 || staff.length !== Number(Boolean(rule))) return false;
  const [first, last] = inside.map(s => s.at);
  if (first >= last || minute(first) !== minute(outside[0].at) + 1
    || minute(outside[1].at) !== minute(last) + 1 || !sameHandling(plan, first, last)) return false;
  const key = customWindow(plan.customHours, first);
  if (!key || key !== customWindow(plan.customHours, last)
    || staff.some(s => s.at < first || s.at > last || customWindow(plan.customHours, s.at) !== key)) return false;
  const seen = new Set([...staff, ...inside].map(s => s.outcome));
  if (outcomes(rule).some(expected => !seen.has(expected))) return false;
  return !localWindow(plan.customHours, at).open || key === customWindow(plan.customHours, at);
}

function regularChecks(plan, samples, at) {
  const { coverageMode: mode, answering: { staff, onCall } } = plan;
  const expected = new Set();
  const add = (window, values) => values.forEach(value => expected.add(window + '/' + value));
  // A continuously staffed (or never staffed) weekly calendar has only
  // one ordinary regime. Require separate day and night checks instead
  // of asking for a closed (or open) sample that cannot exist.
  const ordinary = Object.values(plan.businessHours.weeklyHours);
  const continuous = mode === 'AlwaysOn' && ['Closed', '00:00-24:00'].some(value => ordinary.every(r => r === value));
  add('open', mode === 'AfterHoursOnly' ? ['answered'] : outcomes(staff));
  add('closed', mode === 'NoAnswerOverflowOnly' ? ['unchanged'] : outcomes(mode === 'AlwaysOn' ? staff : onCall));
  const offered = localWindow(plan.businessHours, at);
  for (const sample of samples) {
    const { open, rule, wall } = localWindow(plan.businessHours, sample.at);
    // A special opening or different shift needs matching evidence. Around
    // the clock the same policy applies across both staffed and closed time.
    if (mode !== 'AlwaysOn' && open === offered.open && rule !== offered.rule
      && sample.result !== 'outside_window') return false;
    const outcome = sample.result === 'outside_window' ? 'unchanged' : sample.outcome;
    const day = continuous ? wall >= '06:00' && wall < '18:00' : open;
    if (!expected.delete((day ? 'open/' : 'closed/') + outcome)) return false;
  }
  return expected.size === 0;
}

// A future holiday cannot be qualified by waiting for it to end. If a
// provider supports a clock override on an isolated staged line, require
// independent readback for that exact leg and its return to real time.
// Never shift the physical call, ring, permission or activation timestamps.
function stagedWindow(sample, probe, setup) {
  if (sample === probe) return probe.receivedAt;
  const { trace, clock } = sample;
  if (!exact(clock, ['source', 'routeRef', 'callRef', 'appliedAt', 'effectiveAt', 'resetAt', 'verifiedAt'])
    || clock.source !== 'independent_staging_clock' || clock.routeRef !== trace.routeRef
    || clock.callRef !== trace.callRef || ![clock.appliedAt, clock.effectiveAt, clock.resetAt, clock.verifiedAt].every(time)
    || clock.appliedAt < setup.stagedAt || clock.appliedAt > trace.receivedAt
    || clock.resetAt < trace.observedAt || clock.verifiedAt < clock.resetAt || clock.verifiedAt >= setup.restoredAt) {
    throw new Error('Staged schedule requires independent review.');
  }
  return clock.effectiveAt;
}

// Staging evidence is scoped to one route revision. It cannot establish the
// later return to normal service after a real stop. That needs a separate
// observation of the original recipient and the next call's outcome.
function verifiedLineChecks(plan, setup, call, capacity) {
  return verifiedStagingChecks(plan, setup, call?.receivedAt, capacity, [call?.callRef]);
}

// Check the actual rehearsals at the proposed start without inventing an
// incoming call. Repeat the same checks for the specific window on pickup.
function verifiedStagingChecks(plan, setup, at, capacity, reserved) {
  try {
    const { line, probes, stagedAt, restoredAt, afterHoursCheckAt } = setup;
    if (![stagedAt, restoredAt, afterHoursCheckAt].every(time) || !Number.isSafeInteger(capacity) || capacity < 1
      || !time(at) || restoredAt > at
      || !exact(line, ['source', 'ownerVerified', 'routeRef', 'mainRef', 'numberRef', 'answering',
        'safeRecipient', 'urgentRecipient', 'restoredRecipient', 'stopVerified', 'voicemailPrecedence'])
      || line.source !== 'independent_readback' || line.ownerVerified !== true || line.routeRef !== plan.routeRef
      || line.mainRef !== plan.mainRef || line.numberRef !== plan.numberRef
      || line.safeRecipient !== plan.answering.safeRef || line.urgentRecipient !== plan.answering.urgentRef
      || line.restoredRecipient !== plan.answering.restoreRef || line.stopVerified !== true
      || line.voicemailPrecedence !== 'verified' || !isDeepStrictEqual(line.answering, plan.answering)) return false;
    const seen = new Set(reserved);
    const samples = [];
    for (const sample of records(probes, 6)) {
      const probe = exact(sample, ['trace', 'clock']) ? sample.trace : sample;
      if (!validTrace(probe, plan) || seen.has(probe.callRef)
        || !Number.isSafeInteger(probe.simultaneousCalls) || probe.simultaneousCalls < 1
        || probe.simultaneousCalls > capacity || probe.receivedAt < Math.max(stagedAt, afterHoursCheckAt)
        || probe.observedAt >= restoredAt) return false;
      const windowAt = stagedWindow(sample, probe, setup);
      const windowEnd = windowAt + (probe.observedAt - probe.receivedAt);
      if (!time(windowEnd) || !sameHandling(plan, windowAt, windowEnd)) return false;
      seen.add(probe.callRef);
      const { disposition: result, reason } = traceHandling(plan, probe, capacity, probe.observedAt, windowAt);
      if (result === 'hold' || (result !== 'admission_required' && probe.path.length !== 1)
        || (result === 'staff' && (reason !== 'answered' || !timelyPickup(plan, probe, windowAt)))
        || (result === 'outside_window' && probe.staff !== 'not_rung')) return false;
      const unchanged = result === 'staff' && handling(plan, windowAt) === 'outside';
      samples.push({ result: unchanged ? 'outside_window' : result, outcome: probe.staff, at: windowAt });
    }
    return plan.coverageMode === 'CustomHours'
      ? customChecks(plan, samples.sort((a, b) => a.at - b.at), at)
      : regularChecks(plan, samples, at);
  } catch {
    return false;
  }
}

module.exports = { validTrace, verifiedLineChecks, verifiedStagingChecks };
