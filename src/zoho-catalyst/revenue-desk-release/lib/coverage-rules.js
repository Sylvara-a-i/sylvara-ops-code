'use strict';

const { exact, records, reference } = require('./carrier-evidence');

const days = Object.freeze(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
const overflow = ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow'];
const modes = ['AfterHoursOnly', ...overflow, 'AlwaysOn', 'CustomHours'];
// Intl also accepts offsets and legacy aliases. Only the canonical regional
// names listed by the runtime can identify an approved business time zone.
const zones = new Set(Intl.supportedValuesOf('timeZone').filter(name => name.includes('/') && !name.startsWith('Etc/')));
const isRegionalZone = zone => zones.has(zone);
const formatters = new WeakMap();
const instant = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const positive = value => Number.isSafeInteger(value) && value > 0;

function requirePlan(ok) {
  if (!ok) throw new Error('Reviewed schedule required.');
}

function hours(value) {
  requirePlan(value === 'Closed' || (typeof value === 'string'
    && /^(?:[01]\d|2[0-3]):[0-5]\d-(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/.test(value)
    && value.slice(0, 5) < value.slice(6)));
  return value;
}

function dayHours(value, splitOvernight) {
  if (!splitOvernight || !Array.isArray(value)) return hours(value);
  // The only split supported is the end of one overnight window and
  // the start of another, with a real gap between the two segments.
  const [early, late] = records(value, 2, 2).map(hours);
  requirePlan(early.startsWith('00:00-') && late.endsWith('-24:00') && early.slice(6) < late.slice(0, 5));
  return Object.freeze([early, late]);
}

/** Preserve the reviewed weekly/exception format. End times are exclusive.
 * Split an overnight window across two days, using 24:00 for the first end. */
function reviewSchedule(input, splitOvernight = false) {
  requirePlan(exact(input, ['timeZone', 'dstPolicy', 'weeklyHours', 'hoursExceptions']));
  const { timeZone, dstPolicy } = input;
  requirePlan(typeof timeZone === 'string' && timeZone.length <= 80 && dstPolicy === 'iana_time_zone'
    && /^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone) && exact(input.weeklyHours, days));
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', year: 'numeric',
    month: '2-digit', day: '2-digit', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const weeklyHours = Object.freeze(Object.fromEntries(days.map(day => [day, dayHours(input.weeklyHours[day], splitOvernight)])));
  const dates = new Set();
  const hoursExceptions = records(input.hoursExceptions, 16, 0).map(row => {
    requirePlan(exact(row, ['date', 'hours']));
    const { date } = row;
    requirePlan(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date)
      && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date && !dates.has(date));
    dates.add(date);
    return Object.freeze({ date, hours: dayHours(row.hours, splitOvernight) });
  });
  const schedule = Object.freeze({ timeZone, dstPolicy, weeklyHours, hoursExceptions: Object.freeze(hoursExceptions) });
  formatters.set(schedule, formatter);
  return schedule;
}

function ruleForDate(schedule, date, weekday, wall) {
  const exception = schedule.hoursExceptions.find(row => row.date === date);
  const ranges = exception?.hours ?? schedule.weeklyHours[weekday];
  const range = Array.isArray(ranges)
    ? ranges.find(item => item.slice(0, 5) <= wall && wall < item.slice(6)) ?? 'Closed' : ranges;
  return { range, rule: exception ? date + '/' + range : range };
}

function localWindow(schedule, atMs) {
  requirePlan(instant(atMs));
  if (!formatters.has(schedule)) schedule = reviewSchedule(schedule);
  // Project each instant to the reviewed local clock. The spring gap has no
  // instants and each occurrence of a repeated fall minute uses the same rule.
  const parts = formatters.get(schedule).formatToParts(atMs);
  const { year, month, day, weekday, hour, minute } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const date = [year, month, day].join('-');
  const wall = hour + ':' + minute;
  const { range, rule } = ruleForDate(schedule, date, weekday, wall);
  const open = range !== 'Closed' && range.slice(0, 5) <= wall && wall < range.slice(6);
  return { open, date, range, rule, wall };
}

// An overnight window is stored as two local days. Match the complete
// contiguous window on each side of midnight, including dated exceptions.
// A weekly schedule without an edge belongs to all-hours coverage.
function customWindow(schedule, at) {
  const { open, date, rule, range } = localWindow(schedule, at);
  if (!open) return null;
  const segments = [rule];
  for (const direction of [-1, 1]) {
    let day = date, part = range;
    const boundary = (hours, side) => side === 1 ? hours.endsWith('-24:00') : hours.startsWith('00:00-');
    while (boundary(part, direction)) {
      const adjacent = new Date(Date.parse(day) + direction * 86400000);
      day = adjacent.toISOString().slice(0, 10);
      const next = ruleForDate(schedule, day, days[(adjacent.getUTCDay() + 6) % 7],
        direction === 1 ? '00:00' : '23:59');
      if (!boundary(next.range, -direction)) break;
      if (segments.length >= 8) return null;
      if (direction === 1) segments.push(next.rule);
      else segments.unshift(next.rule);
      part = next.range;
    }
  }
  return segments.join('|');
}

function inWindow(schedule, atMs) {
  return localWindow(schedule, atMs).open;
}

// The priority applies to the chosen window. A combined schedule always
// offers daytime calls to staff first and uses the choice only after closing.
// "off" is an explicit voicemail decision. Missing timing is never proof.
function overflowRule(input, needed, line) {
  if (!needed) {
    requirePlan(input === null);
    return null;
  }
  requirePlan(exact(input, ['targetRef', 'condition', 'ringSeconds', 'voicemailSeconds']));
  const { targetRef, condition, ringSeconds, voicemailSeconds } = input;
  requirePlan(reference(targetRef) && targetRef !== line.numberRef
    && ['busy', 'no_answer', 'either'].includes(condition)
    && (condition === 'busy' ? ringSeconds === 0 : positive(ringSeconds) && Number.isSafeInteger(ringSeconds * 1000))
    && (voicemailSeconds === 'off' || (positive(voicemailSeconds) && voicemailSeconds > ringSeconds
      && Number.isSafeInteger(voicemailSeconds * 1000))));
  return Object.freeze({ targetRef, condition, ringSeconds, voicemailSeconds });
}

function reviewAnswering(line) {
  const { coverageMode: mode, answering } = line;
  requirePlan(exact(answering, ['priority', 'staff', 'onCall', 'restoreRef', 'safeRef', 'urgentRef',
    'displacementAcknowledged']));
  const { priority, restoreRef, safeRef, urgentRef, displacementAcknowledged } = answering;
  const afterClosing = mode === 'AfterHoursOnly' || mode === 'AfterHoursAndOverflow';
  requirePlan(['first', 'unanswered'].includes(priority)
    && (mode !== 'NoAnswerOverflowOnly' || priority === 'unanswered')
    && [restoreRef, safeRef, urgentRef].every(value => reference(value) && value !== line.numberRef)
    && safeRef !== line.mainRef && urgentRef !== line.mainRef
    && typeof displacementAcknowledged === 'boolean'
    && (mode !== 'AlwaysOn' || priority !== 'first' || displacementAcknowledged));
  const staff = overflowRule(answering.staff, overflow.includes(mode)
    || (!afterClosing && priority === 'unanswered'), line);
  const onCall = overflowRule(answering.onCall, afterClosing && priority === 'unanswered', line);
  return Object.freeze({ priority, staff, onCall, restoreRef, safeRef, urgentRef, displacementAcknowledged });
}

function reviewLine(input) {
  const { coverageMode, mainRef, numberRef, ringSeconds } = input;
  requirePlan(modes.includes(coverageMode) && reference(mainRef) && reference(numberRef) && mainRef !== numberRef);
  const updated = Object.hasOwn(input, 'answering');
  const businessHours = reviewSchedule(input.businessHours);
  const customHours = input.customHours === null ? null : reviewSchedule(input.customHours, updated);
  requirePlan(coverageMode === 'CustomHours' ? customHours?.timeZone === businessHours.timeZone : customHours === null);
  const line = { coverageMode, businessHours, customHours, mainRef, numberRef };
  if (updated) {
    requirePlan(!Object.hasOwn(input, 'ringSeconds') && isRegionalZone(businessHours.timeZone));
    return { ...line, answering: reviewAnswering(input) };
  }
  // Preserve the shape and digest of an earlier paid configuration.
  requirePlan(overflow.includes(coverageMode)
    ? positive(ringSeconds) && Number.isSafeInteger(ringSeconds * 1000) : ringSeconds === 0);
  return { ...line, ringSeconds };
}

const callFields = Object.freeze(['routeRef', 'callRef', 'state', 'receivedAt', 'observedAt', 'validUntil', 'path', 'simultaneousCalls',
  'staff', 'ringStartedAt', 'ringEndedAt']);
const decision = (disposition, reason) => Object.freeze({ disposition, reason });
const hold = reason => decision('hold', reason);

function staffTrace({ receivedAt, staff, ringStartedAt, ringEndedAt, observedAt }) {
  if (staff === 'not_rung') return ringStartedAt === null && ringEndedAt === null;
  if (!instant(ringStartedAt) || ringStartedAt < receivedAt || ringStartedAt > observedAt) return false;
  if (staff === 'ringing') return ringEndedAt === null;
  return ['answered', 'no_answer', 'busy'].includes(staff) && instant(ringEndedAt)
    && ringStartedAt <= ringEndedAt && ringEndedAt <= observedAt;
}

function handling(plan, at) {
  if (plan.coverageMode === 'AlwaysOn') return 'always_on';
  if (plan.coverageMode === 'CustomHours') return inWindow(plan.customHours, at) ? 'custom' : 'outside';
  if (inWindow(plan.businessHours, at)) return overflow.includes(plan.coverageMode) ? 'overflow' : 'staff';
  return plan.coverageMode === 'NoAnswerOverflowOnly' ? 'outside' : 'after_hours';
}

function missRule(plan, mode) {
  if (!plan.answering) return mode === 'overflow' ? {
    condition: 'no_answer', ringSeconds: plan.ringSeconds, voicemailSeconds: 'off',
  } : null;
  if (mode === 'after_hours') return plan.answering.onCall;
  return ['always_on', 'custom', 'overflow'].includes(mode) ? plan.answering.staff : null;
}

function callShape(plan, call) {
  return exact(call, plan.answering ? [...callFields, 'staffRef'] : callFields);
}

// Only an independently observed outcome for the selected target qualifies.
// A timeout, elapsed wall time or a busy destination on a different leg
// cannot establish that an office or its on-call team missed this call.
function missedCondition(rule, call) {
  if (call.staff !== rule.condition && rule.condition !== 'either') return false;
  const elapsed = call.ringEndedAt - call.ringStartedAt;
  if (rule.voicemailSeconds !== 'off' && elapsed >= rule.voicemailSeconds * 1000) return false;
  return call.staff === 'busy' || (call.staff === 'no_answer' && elapsed >= rule.ringSeconds * 1000);
}

// A real staff pickup always excludes AI. A rehearsal only proves office
// precedence if the pickup beat every enabled timeout and voicemail.
function timelyPickup(plan, trace, at) {
  const rule = missRule(plan, handling(plan, at));
  if (!rule) return true;
  const elapsed = trace.ringEndedAt - trace.ringStartedAt;
  return elapsed > 0 && (rule.condition === 'busy' || elapsed < rule.ringSeconds * 1000)
    && (rule.voicemailSeconds === 'off' || elapsed < rule.voicemailSeconds * 1000);
}

// Check the entire observed offer. A late read can land in the same
// weekly slot after crossing a closed period or daylight-saving transition.
// The schedule has minute precision. Never perform an unbounded time scan.
function sameHandling(plan, start, end) {
  if (end < start || end - start >= 7 * 86400000) return false;
  const mode = handling(plan, start);
  if (handling(plan, end) !== mode) return false;
  for (let at = start - start % 60000 + 60000; at < end; at += 60000) {
    if (handling(plan, at) !== mode) return false;
  }
  return true;
}

// A route trace says how the call reached this line. The separate free and
// paid policies must validate their own binding, authority and time limits.
function traceHandling(plan, call, verifiedConcurrency, nowMs, windowAt = call.receivedAt) {
  // The initial supported topology is one business line and one terminal.
  // Even a unique third hop needs a separate review before it is accepted.
  let path;
  try { path = records(call.path, 16); }
  catch { return hold('path_unverified'); }
  if (path[0] !== plan.mainRef || !path.every(reference)) return hold('path_unverified');
  if (new Set(path).size !== path.length) return hold('forwarding_loop');
  if (path.length > 2 || (path.length === 2 && path[1] !== plan.numberRef)) return hold('path_unverified');
  if (!staffTrace(call) || (!plan.answering && call.staff === 'busy')) return hold('staff_unverified');
  const mode = handling(plan, windowAt);
  const rule = missRule(plan, mode);
  if (plan.answering) {
    const expected = call.staff === 'not_rung' ? null : rule?.targetRef ?? plan.mainRef;
    if (call.staffRef !== expected) return hold('staff_unverified');
  }
  if (call.staff === 'answered' || call.staff === 'ringing') return decision('staff', call.staff);
  const windowEnd = windowAt + (nowMs - call.receivedAt);
  if (!instant(windowEnd) || !sameHandling(plan, windowAt, windowEnd)) return hold('schedule_changed');
  if (mode === 'outside') return decision('outside_window', 'not_scheduled');
  if (mode === 'staff' || (rule && call.staff === 'not_rung')) return decision('staff', 'staff_first');
  if (rule) {
    if (!missedCondition(rule, call)) return hold('timing_unverified');
  } else if (call.staff !== 'not_rung') return hold('unexpected_staff_route');
  if (path.length !== 2) return hold('path_unverified');
  if (!positive(call.simultaneousCalls) || !positive(verifiedConcurrency)
    || call.simultaneousCalls > verifiedConcurrency) return hold('capacity_unverified');
  return decision('admission_required', mode);
}

module.exports = { days, reviewSchedule, inWindow, localWindow, customWindow, reviewLine, sameHandling,
  traceHandling, timelyPickup, callShape, isRegionalZone, handling };
