'use strict';

const { createHash } = require('node:crypto');
const { snapshotBinding } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { identifier } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation');
const { exact, records, reference } = require('./carrier-evidence');

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const overflow = ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow'];
const modes = ['AfterHoursOnly', ...overflow, 'AlwaysOn', 'CustomHours'];
const formatters = new WeakMap();
const reviewed = new WeakSet();
const instant = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const positive = value => Number.isSafeInteger(value) && value > 0;

function requirePlan(ok) {
  if (!ok) throw new Error('Reviewed Launch coverage required.');
}

function hours(value) {
  requirePlan(value === 'Closed' || (typeof value === 'string'
    && /^(?:[01]\d|2[0-3]):[0-5]\d-(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/.test(value)
    && value.slice(0, 5) < value.slice(6)));
  return value;
}

/** Preserve the reviewed weekly/exception format. End times are exclusive.
 * Split an overnight window across two days, using 24:00 for the first end. */
function reviewSchedule(input) {
  requirePlan(exact(input, ['timeZone', 'dstPolicy', 'weeklyHours', 'hoursExceptions']));
  const { timeZone, dstPolicy } = input;
  requirePlan(typeof timeZone === 'string' && timeZone.length <= 80 && dstPolicy === 'iana_time_zone'
    && /^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone) && exact(input.weeklyHours, days));
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', year: 'numeric',
    month: '2-digit', day: '2-digit', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const weeklyHours = Object.freeze(Object.fromEntries(days.map(day => [day, hours(input.weeklyHours[day])])));
  const dates = new Set();
  const hoursExceptions = records(input.hoursExceptions, 16, 0).map(row => {
    requirePlan(exact(row, ['date', 'hours']));
    const { date } = row;
    requirePlan(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date)
      && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date && !dates.has(date));
    dates.add(date);
    return Object.freeze({ date, hours: hours(row.hours) });
  });
  const schedule = Object.freeze({ timeZone, dstPolicy, weeklyHours, hoursExceptions: Object.freeze(hoursExceptions) });
  formatters.set(schedule, formatter);
  return schedule;
}

function inWindow(schedule, atMs) {
  requirePlan(instant(atMs));
  if (!formatters.has(schedule)) schedule = reviewSchedule(schedule);
  // Project each instant to the reviewed local clock. The spring gap has no
  // instants and each occurrence of a repeated fall minute uses the same rule.
  const parts = formatters.get(schedule).formatToParts(atMs);
  const { year, month, day, weekday, hour, minute } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const date = [year, month, day].join('-');
  const range = schedule.hoursExceptions.find(row => row.date === date)?.hours ?? schedule.weeklyHours[weekday];
  const wall = hour + ':' + minute;
  return range !== 'Closed' && range.slice(0, 5) <= wall && wall < range.slice(6);
}

/** Pin an approved paid configuration to one location and its exact line pair.
 * The digest correlates trusted readbacks. It does not authenticate the host. */
function reviewCoverage(input) {
  requirePlan(exact(input, ['binding', 'locationId', 'ruleVersion', 'coverageMode', 'businessHours',
    'customHours', 'mainRef', 'numberRef', 'ringSeconds'])
    && exact(input.binding, ['companyId', 'agentId', 'configurationVersion', 'destinationId', 'environment', 'profile']));
  const binding = snapshotBinding(input.binding);
  const locationId = identifier(input.locationId, 'locationId', 96);
  const ruleVersion = identifier(input.ruleVersion, 'ruleVersion', 96);
  const { coverageMode, mainRef, numberRef, ringSeconds } = input;
  requirePlan(modes.includes(coverageMode) && reference(mainRef) && reference(numberRef) && mainRef !== numberRef);
  requirePlan(overflow.includes(coverageMode)
    ? positive(ringSeconds) && Number.isSafeInteger(ringSeconds * 1000) : ringSeconds === 0);
  const businessHours = reviewSchedule(input.businessHours);
  const customHours = input.customHours === null ? null : reviewSchedule(input.customHours);
  requirePlan(coverageMode === 'CustomHours' ? customHours?.timeZone === businessHours.timeZone : customHours === null);
  const plan = { binding, locationId, ruleVersion, coverageMode, businessHours, customHours, mainRef, numberRef, ringSeconds };
  const routeRef = createHash('sha256').update(JSON.stringify(['launch-coverage/1', plan])).digest('hex');
  const snapshot = Object.freeze({ ...plan, routeRef });
  reviewed.add(snapshot);
  return snapshot;
}

const routeFields = ['routeRef', 'service', 'activationVerified', 'permission', 'activeSince', 'routing', 'restorationTested',
  'afterHoursVerifiedAt', 'verifiedMode', 'modeVerifiedAt', 'verifiedConcurrency', 'observedAt', 'validUntil'];
const callFields = ['routeRef', 'callRef', 'state', 'receivedAt', 'observedAt', 'validUntil', 'path', 'simultaneousCalls',
  'staff', 'ringStartedAt', 'ringEndedAt'];
const decision = (disposition, reason) => Object.freeze({ disposition, reason });
const hold = reason => decision('hold', reason);

function current(row, plan, now) {
  return row.routeRef === plan.routeRef && instant(row.observedAt) && instant(row.validUntil)
    && row.observedAt <= now && now < row.validUntil;
}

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
    || !reference(evidence.callRef) || !exact(evidence.call, callFields)
    || !exact(evidence.route, routeFields)) return hold('evidence_unavailable');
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
  if (mode !== handling(plan, nowMs)) return hold('schedule_changed');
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
  if (!positive(call.simultaneousCalls) || !positive(route.verifiedConcurrency)
    || call.simultaneousCalls > route.verifiedConcurrency) return hold('capacity_unverified');
  return decision('admission_required', mode);
}

module.exports = { reviewSchedule, inWindow, reviewCoverage, decideCoverage };
