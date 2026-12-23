'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { proposal } = require('./helpers/pilot-coverage');
const { reviewPilotSchedule } = require('../lib/pilot-plan');
const { pilotCallbackDue } = require('../lib/pilot-callback-clock');

const minute = 60000;
const day = 24 * 60 * minute;

function schedule(deadline, adjust = () => {}) {
  const input = proposal('CustomHours');
  input.followUp.deadline = deadline;
  adjust(input.businessHours);
  return reviewPilotSchedule(input);
}

function due(plan, when, expected) {
  const start = Date.parse(when);
  assert.equal(pilotCallbackDue(plan, start, start + 8 * day), Date.parse(expected));
}

test('next opening means immediate review when already staffed, including a special Saturday', () => {
  const plan = schedule('next_opening');
  due(plan, '2027-01-08T16:59:17.041-06:00', '2027-01-08T16:59:17.041-06:00');
  due(plan, '2027-01-08T17:00:00-06:00', '2027-01-09T09:00:00-06:00');
  due(plan, '2027-01-09T12:00:00-06:00', '2027-01-11T08:00:00-06:00');
  due(plan, '2027-01-01T10:00:00-06:00', '2027-01-04T08:00:00-06:00');
});

test('elapsed staffed time pauses at closing and retains partial minutes across a holiday', () => {
  const plan = schedule('staffed_30');
  due(plan, '2026-12-31T16:55:20.123-06:00', '2027-01-04T08:25:20.123-06:00');
  due(plan, '2027-01-08T16:30:00-06:00', '2027-01-08T17:00:00-06:00');
  due(plan, '2027-01-08T16:50:00-06:00', '2027-01-09T09:20:00-06:00');
  due(schedule('staffed_60'), '2027-01-11T20:00:00-06:00', '2027-01-12T09:00:00-06:00');
});

test('never count a nonexistent hour or skip real staffed time during a repeated hour', () => {
  const plan = schedule('staffed_30', hours => { hours.weeklyHours.Sunday = '01:00-04:00'; });
  due(plan, '2027-03-14T01:50:00-06:00', '2027-03-14T03:20:00-05:00');
  due(plan, '2027-11-07T01:50:00-05:00', '2027-11-07T01:20:00-06:00');
});

test('uncertain staffing, partial proof, malformed instants and unreviewed plans have no deadline', () => {
  const plan = schedule('staffed_30');
  const start = Date.parse('2027-01-04T08:00:00-06:00');
  const end = start + 30 * minute;
  assert.equal(pilotCallbackDue(plan, start, end), end);
  for (const invalid of [null, NaN, 0, start, end - 1, String(end), Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.equal(pilotCallbackDue(plan, start, invalid), null);
  }
  assert.equal(pilotCallbackDue(plan, NaN, end), null);
  assert.equal(pilotCallbackDue({ ...plan }, start, end), null);
  const closed = schedule('next_opening', hours => {
    hours.hoursExceptions = [];
    for (const key of Object.keys(hours.weeklyHours)) hours.weeklyHours[key] = 'Closed';
  });
  assert.equal(pilotCallbackDue(closed, start, start + 30 * day), null);
});
