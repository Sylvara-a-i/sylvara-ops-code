'use strict';

const { exact, records, reference } = require('./carrier-evidence');

const days = Object.freeze(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
const overflow = ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow'];
const modes = ['AfterHoursOnly', ...overflow, 'AlwaysOn', 'CustomHours'];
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
  return { open, date, range, rule };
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

function reviewLine(input, { splitOvernight = false } = {}) {
  const { coverageMode, mainRef, numberRef, ringSeconds } = input;
  requirePlan(modes.includes(coverageMode) && reference(mainRef) && reference(numberRef) && mainRef !== numberRef);
  requirePlan(overflow.includes(coverageMode)
    ? positive(ringSeconds) && Number.isSafeInteger(ringSeconds * 1000) : ringSeconds === 0);
  const businessHours = reviewSchedule(input.businessHours);
  const customHours = input.customHours === null ? null : reviewSchedule(input.customHours, splitOvernight);
  requirePlan(coverageMode === 'CustomHours' ? customHours?.timeZone === businessHours.timeZone : customHours === null);
  return { coverageMode, businessHours, customHours, mainRef, numberRef, ringSeconds };
}

const callFields = Object.freeze(['routeRef', 'callRef', 'state', 'receivedAt', 'observedAt', 'validUntil', 'path', 'simultaneousCalls',
  'staff', 'ringStartedAt', 'ringEndedAt']);
const decision = (disposition, reason) => Object.freeze({ disposition, reason });
const hold = reason => decision('hold', reason);

function staffTrace({ receivedAt, staff, ringStartedAt, ringEndedAt, observedAt }) {
  if (staff === 'not_rung') return ringStartedAt === null && ringEndedAt === null;
  if (!instant(ringStartedAt) || ringStartedAt < receivedAt || ringStartedAt > observedAt) return false;
  if (staff === 'ringing') return ringEndedAt === null;
  return ['answered', 'no_answer'].includes(staff) && instant(ringEndedAt)
    && ringStartedAt <= ringEndedAt && ringEndedAt <= observedAt;
}

function handling(plan, at) {
  if (plan.coverageMode === 'AlwaysOn') return 'always_on';
  if (plan.coverageMode === 'CustomHours') return inWindow(plan.customHours, at) ? 'custom' : 'outside';
  if (inWindow(plan.businessHours, at)) return overflow.includes(plan.coverageMode) ? 'overflow' : 'staff';
  return plan.coverageMode === 'NoAnswerOverflowOnly' ? 'outside' : 'after_hours';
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
function traceHandling(plan, call, verifiedConcurrency, nowMs) {
  // The initial supported topology is one business line and one terminal.
  // Even a unique third hop needs a separate review before it is accepted.
  let path;
  try { path = records(call.path, 16); }
  catch { return hold('path_unverified'); }
  if (path[0] !== plan.mainRef || !path.every(reference)) return hold('path_unverified');
  if (new Set(path).size !== path.length) return hold('forwarding_loop');
  if (path.length > 2 || (path.length === 2 && path[1] !== plan.numberRef)) return hold('path_unverified');
  if (!staffTrace(call)) return hold('staff_unverified');
  if (call.staff === 'answered' || call.staff === 'ringing') return decision('staff', call.staff);

  const mode = handling(plan, call.receivedAt);
  if (!sameHandling(plan, call.receivedAt, nowMs)) return hold('schedule_changed');
  if (mode === 'outside') return decision('outside_window', 'not_scheduled');
  if (mode === 'staff' || (mode === 'overflow' && call.staff === 'not_rung')) return decision('staff', 'staff_first');
  if (mode === 'overflow') {
    // Use independent start/end evidence. Time elapsed since the inbound call
    // cannot establish that the dispatcher actually had time to answer.
    if (call.staff !== 'no_answer' || call.ringEndedAt - call.ringStartedAt < plan.ringSeconds * 1000) {
      return hold('timing_unverified');
    }
  } else if (call.staff !== 'not_rung') return hold('unexpected_staff_route');
  if (path.length !== 2) return hold('path_unverified');
  if (!positive(call.simultaneousCalls) || !positive(verifiedConcurrency)
    || call.simultaneousCalls > verifiedConcurrency) return hold('capacity_unverified');
  return decision('admission_required', mode);
}

module.exports = { days, reviewSchedule, inWindow, localWindow, customWindow, reviewLine, sameHandling, traceHandling, callFields };
