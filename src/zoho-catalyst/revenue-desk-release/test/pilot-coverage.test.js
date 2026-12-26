'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { proposal, trial, ref, stagedOffice } = require('./helpers/pilot-coverage');
const { coveragePlan, coverageEvidence } = require('./helpers/launch-coverage');
const { reviewCoverage, decideCoverage } = require('../lib/launch-coverage');
const { reviewPilotSchedule, customTestWeek } = require('../lib/pilot-plan');
const { decidePilotCoverage } = require('../lib/pilot-coverage');
const policy = require('../../../../docs/product/free-revenue-leak-test-release-contract.json').release_acceptance['v0.5'];

const combined = 'AfterHoursAndOverflow';
const overflow = () => trial(combined, 10, 'missed');

test('all five approved schedules distinguish staff pickup, no answer and ordinary first answers', () => {
  const scenarios = {
    AfterHoursOnly: [[10, 'answered', 'staff', 'answered'], [19, 'direct', 'admission_required', 'after_hours']],
    NoAnswerOverflowOnly: [[10, 'missed', 'admission_required', 'overflow'],
      [19, 'outside', 'outside_window', 'not_scheduled']],
    AfterHoursAndOverflow: [[10, 'missed', 'admission_required', 'overflow'],
      [19, 'direct', 'admission_required', 'after_hours']],
    AlwaysOn: [[10, 'direct', 'admission_required', 'always_on'], [19, 'direct', 'admission_required', 'always_on']],
    CustomHours: [[18, 'direct', 'admission_required', 'custom'], [21, 'outside', 'outside_window', 'not_scheduled']],
  };
  assert.deepEqual(Object.keys(scenarios), policy.authorized_coverage);
  for (const [mode, cases] of Object.entries(scenarios)) for (const [at, kind, disposition, reason] of cases) {
    const result = trial(mode, at, kind).decide();
    assert.deepEqual(result, { disposition, reason }, mode);
    assert.ok(Object.isFrozen(result));
  }
});

test('a missed ring requires a measured interval, unchanged schedule and a separate admission', () => {
  const f = overflow();
  assert.equal(f.decide().reason, 'overflow');
  f.call.ringEndedAt--;
  assert.equal(f.decide().reason, 'timing_unverified');
  f.call.staff = 'ringing';
  f.call.ringEndedAt = null;
  assert.equal(f.decide().disposition, 'staff');
  assert.equal(trial(combined, 10, 'direct').decide().reason, 'staff_first');
  assert.equal(trial(combined, 17 - 1 / 180, 'missed').decide().reason, 'schedule_changed');
  assert.equal(trial(combined, 19, 'missed').decide().reason, 'unexpected_staff_route');
  assert.equal(trial(combined, 10, 'answered').decide().reason, 'answered');
});

test('signed scope covers both routing and office policy without accepting a paid or historical configuration', () => {
  const f = overflow();
  const input = proposal();
  const reviewed = reviewPilotSchedule(input);
  assert.ok(Object.isFrozen(reviewed.scope) && Object.isFrozen(reviewed.followUp));
  assert.deepEqual(reviewed, f.plan);
  input.followUp.ownerId = 'new';
  input.businessHours.weeklyHours.Monday = 'Closed';
  assert.equal(reviewed.routeRef, f.plan.routeRef);
  assert.notEqual(reviewPilotSchedule(input).routeRef, f.plan.routeRef);
  assert.throws(() => reviewPilotSchedule({ ...proposal(), booking: true }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), preferredTestRoute: 'Both' }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), scope: { ...f.plan.scope, profile: 'launch_v1' } }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), scope: { ...f.plan.scope, environment: 'production' } }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), ringSeconds: 0 }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), coverageMode: 'AfterHoursOnly' }));
  assert.throws(() => reviewPilotSchedule({ ...proposal(), followUp: { ...proposal().followUp, humanRef: f.plan.mainRef } }));
  const launch = reviewCoverage(coveragePlan(combined));
  const read = coverageEvidence(launch, f.now);
  assert.equal(decidePilotCoverage(launch, f.evidence, f.now).disposition, 'hold');
  assert.equal(decidePilotCoverage(f.plan, read, f.now).disposition, 'hold');
  assert.equal(decideCoverage(f.plan, read, f.now).disposition, 'hold');
  assert.equal(decidePilotCoverage({ ...f.plan }, f.evidence, f.now).disposition, 'hold');
});

test('a new company, location, journey, revision, line, window, timer or destination invalidates all prior proof', () => {
  const f = overflow();
  const { scope, followUp } = proposal();
  for (const change of [{ scope: { ...scope, companyId: 'shop-B' } }, { scope: { ...scope, locationId: 'new' } },
    { journeyRef: ref(50) }, { dealRef: ref(50) }, { setupRevision: ref(50) }, { mainRef: ref(50) },
    { numberRef: ref(50) }, { answering: { ...proposal().answering,
      staff: { ...proposal().answering.staff, ringSeconds: 25 } } },
    { coverageMode: 'NoAnswerOverflowOnly', answering: proposal('NoAnswerOverflowOnly').answering },
    { followUp: { ...followUp, inboxRef: null } }, { followUp: { ...followUp, backupOwnerId: 'new' } }]) {
    const other = reviewPilotSchedule({ ...proposal(), ...change });
    assert.notEqual(other.routeRef, f.plan.routeRef);
    assert.equal(decidePilotCoverage(other, f.evidence, f.now).disposition, 'hold');
  }
});

test('rehearsal evidence cannot double as a live offer, substitute a label or skip a combined branch', () => {
  for (const alter of [
    s => { s.version = 'free-test-scope-v1.0'; }, s => { s.verifiedRef = ref(70); },
    s => { s.stagedAt = s.signedAt; }, s => { s.afterHoursCheckAt = s.restoredAt; },
    s => { s.restoredAt = s.probes.at(-1).observedAt; }, s => s.probes.pop(), s => s.probes.shift(),
    s => { s.probes[1].ringEndedAt--; }, s => { s.probes[1].path.reverse(); },
    s => { s.probes[0].callRef = s.probes[1].callRef; }, s => { s.probes[2].callRef = ref(7); },
    s => { s.probes[1].routeRef = ref(95); }, s => { s.probes[2].state = 'ended'; },
    s => { s.probes[0].staff = 'no_answer'; }, s => { s.probes[2].label = 'after_hours'; },
    s => { s.probes[1].path.push(s.probes[1].path[0]); }, s => { delete s.probes[2]; },
  ]) {
    const f = overflow();
    alter(f.evidence.setup);
    assert.equal(f.decide().disposition, 'hold', String(alter));
  }
});

test('a Friday check does not prove a new Monday window or special opening', () => {
  for (const [mode, key, kind] of [['CustomHours', 'customHours', 'direct'],
    ['AfterHoursAndOverflow', 'businessHours', 'missed']]) {
    for (const exception of [true, false]) {
      const input = proposal(mode);
      if (exception) input[key].hoursExceptions.push({ date: '2027-01-11', hours: '09:00-11:00' });
      else input[key].weeklyHours.Monday = '09:00-11:00';
      const f = trial(mode, 10, kind, ref(7), input);
      assert.equal(f.decide().disposition, 'hold');
    }
  }
});

test('a stale offer cannot skip the intervening closed period even when both endpoints are open', () => {
  const f = trial(combined, 34, 'missed');
  Object.assign(f.call, { receivedAt: f.start + 17 * 3600000 - 60000, ringStartedAt: f.start + 19 * 3600000,
    ringEndedAt: f.start + 19 * 3600000 + 20000 });
  assert.equal(f.decide().reason, 'schedule_changed');
  const g = trial(combined, 34, 'missed');
  g.call.receivedAt -= 86400000;
  assert.equal(g.decide().reason, 'schedule_changed');
  const h = overflow();
  const staff = h.evidence.setup.probes[0];
  staff.observedAt = staff.receivedAt + 9 * 3600000;
  staff.validUntil = staff.observedAt + 1000;
  assert.equal(h.decide().disposition, 'hold');
});

test('custom coverage verifies adjacent samples on both sides of the actual boundaries', () => {
  for (const shift of [-60000, 60000, -86400000]) {
    const f = trial('CustomHours', 19, 'direct');
    const probe = f.evidence.setup.probes[1];
    for (const key of ['receivedAt', 'observedAt', 'validUntil']) probe[key] += shift;
    assert.equal(f.decide().disposition, 'hold');
  }
  const f = trial('AlwaysOn', 19, 'direct');
  f.evidence.setup.probes[1] = { ...f.evidence.setup.probes[0], callRef: ref(33) };
  assert.equal(f.decide().reason, 'schedule_unverified');
});

test('overnight custom hours require proof of the matching next-day close', () => {
  const f = ends => {
    const input = proposal('CustomHours');
    const schedule = input.customHours;
    schedule.hoursExceptions = [];
    Object.assign(schedule.weeklyHours, { Friday: '19:00-24:00', Saturday: '00:00-07:00',
      Monday: '19:00-24:00', Tuesday: '00:00-' + ends });
    const record = trial('CustomHours', 20, 'direct', ref(7), input);
    record.evidence.setup.restoredAt = record.start - 38 * 3600000;
    record.evidence.setup.probes.forEach((probe, i) => {
      for (const time of ['receivedAt', 'observedAt', 'validUntil']) probe[time] += (i < 2 ? 1 : 10) * 3600000;
    });
    assert.equal(record.decide().reason, ends === '07:00' ? 'office_unverified' : 'schedule_unverified');
    record.evidence.office = stagedOffice(record.plan, record.evidence.setup);
    return record.decide();
  };
  assert.equal(f('07:00').reason, 'custom');
  assert.equal(f('06:00').reason, 'schedule_unverified');
});

function customTrial(days, from, until, localHour, kind, probeHours) {
  const input = proposal('CustomHours');
  input.customHours.weeklyHours = customTestWeek(days, from, until);
  input.customHours.hoursExceptions = [];
  const f = trial('CustomHours', localHour, kind, ref(7), input);
  f.evidence.setup.restoredAt = f.start - 38 * 3600000;
  f.evidence.setup.probes.forEach((probe, i) => {
    const move = f.start - 72 * 3600000 + Math.round(probeHours[i] * 3600000) - probe.receivedAt;
    for (const time of ['receivedAt', 'observedAt', 'validUntil']) probe[time] += move;
  });
  f.evidence.office = stagedOffice(f.plan, f.evidence.setup);
  return f;
}

test('consecutive overnight starts preserve the daytime gap and wrap Sunday into Monday', () => {
  const days = ['Friday', 'Sunday', 'Monday', 'Tuesday'];
  const sample = (hour, kind) => customTrial(days, '18:00', '03:00', hour, kind,
    [18 - 1 / 60, 18, 27 - 1 / 60, 27]);
  const f = sample(2, 'direct');
  assert.deepEqual(f.plan.customHours.weeklyHours.Monday, ['00:00-03:00', '18:00-24:00']);
  assert.ok(Object.isFrozen(f.plan.customHours.weeklyHours.Monday));
  assert.equal(f.decide().reason, 'custom');
  assert.equal(sample(3, 'outside').decide().disposition, 'outside_window');
  assert.equal(sample(17, 'outside').decide().disposition, 'outside_window');
  assert.equal(sample(18, 'direct').decide().reason, 'custom');
  assert.equal(sample(26, 'direct').decide().reason, 'custom');
  assert.equal(sample(27, 'outside').decide().disposition, 'outside_window');
  assert.equal(sample(43, 'direct').decide().reason, 'custom');
  assert.equal(sample(51, 'outside').decide().disposition, 'outside_window');
  const midnight = customTestWeek(days, '18:00', '00:00');
  assert.equal(midnight.Monday, '18:00-24:00');
  assert.equal(midnight.Wednesday, 'Closed');
});

test('a short custom window needs separate calls on each side, including a one-minute gap', () => {
  const days = ['Thursday', 'Friday', 'Saturday', 'Sunday', 'Monday', 'Tuesday'];
  const one = customTrial(days, '09:00', '09:01', 9, 'direct', [9 - 1 / 60, 9, 9 + 1 / 120, 9 + 1 / 60]);
  assert.equal(one.decide().reason, 'custom');
  one.evidence.setup.probes[2].callRef = one.evidence.setup.probes[1].callRef;
  assert.equal(one.decide().disposition, 'hold');
  const gap = customTrial(days, '00:00', '23:59', 1, 'direct', [-1 / 60, 0, 24 - 2 / 60, 24 - 1 / 60]);
  assert.equal(gap.decide().reason, 'custom');
});

test('reject bad selections and malformed or overlapping split hours without widening paid policy', () => {
  for (const args of [[[], '09:00', '10:00'], [['Unknown'], '09:00', '10:00'],
    [['Monday', 'Monday'], '18:00', '03:00'], [['Sunday'], '12:00', '12:00'],
    [['Friday'], '24:00', '03:00'], [['Friday'], '6', '03:00'], [['Friday'], '10:00', '00:70']]) {
    assert.throws(() => customTestWeek(...args));
  }
  for (const ranges of [['00:00-12:00', '11:00-24:00'], ['00:00-12:00', '12:00-24:00'],
    ['00:00-06:00', '16:00-23:00'], ['00:00-04:00', 'Closed'], ['Closed'], ['10:00-11:00', '12:00-24:00']]) {
    const plan = proposal('CustomHours');
    plan.customHours.weeklyHours.Monday = ranges;
    assert.throws(() => reviewPilotSchedule(plan));
  }
  const paid = coveragePlan('CustomHours');
  paid.customHours.weeklyHours.Monday = ['00:00-03:00', '18:00-24:00'];
  assert.throws(() => reviewCoverage(paid));
});

test('Stop, both automatic boundaries, stale observations and failed backup checks close admission', () => {
  const f = overflow();
  for (const change of [{ connectedCalls: 25 }, { connectedCalls: 26 }, { connectedCalls: -1 },
    { connectedCalls: '1' }, { stoppedAt: f.now }, { permission: 'withdrawn' }, { routing: 'pending' },
    { verifiedMode: 'AfterHoursOnly' }, { activeSince: f.now }, { approvedAt: f.start },
    { validUntil: f.now }, { observedAt: f.now - 1 }, { verifiedConcurrency: 0 }, { signedRef: ref(73) }]) {
    const proof = { ...f.evidence, route: { ...f.evidence.route, ...change } };
    assert.equal(decidePilotCoverage(f.plan, proof, f.now).disposition, 'hold');
  }
  f.evidence.route.connectedCalls = 24;
  f.evidence.limit.connections = Array.from({ length: 24 }, (_, i) => ({
    callRef: ref(i + 100), conversationRef: ref(i + 200), connectedAt: f.start + i, recordedAt: f.start + i + 1,
  }));
  assert.equal(f.decide().disposition, 'admission_required');
  f.evidence.followUp.paths[1].path[1] = f.plan.mainRef;
  assert.equal(f.decide().reason, 'follow_up_unverified');
  const closed = trial('AfterHoursOnly', 19, 'direct');
  closed.evidence.followUp.staffedThrough = closed.now + 3600000;
  assert.equal(closed.decide().reason, 'staffing_unverified');
  const near = trial('AlwaysOn', 168 - 25101 / 3600000, 'direct');
  assert.equal(near.now, near.start + 604800000 - 1);
  assert.equal(near.decide().disposition, 'admission_required');
  assert.equal(trial('AlwaysOn', 168 - 25100 / 3600000, 'direct').decide().reason, 'admission_closed');
});

test('untrusted extensions, accessors and copied event traces supply no route authority', () => {
  const f = overflow();
  f.evidence.callRef = ref(88);
  assert.equal(f.decide().reason, 'readback_unverified');
  let reads = 0;
  const sound = overflow();
  const broken = Object.defineProperty({ ...sound.evidence.setup }, 'probes', {
    enumerable: true, get() { reads++; return []; },
  });
  assert.equal(decidePilotCoverage(sound.plan, { ...sound.evidence, setup: broken }, sound.now).disposition, 'hold');
  assert.equal(reads, 0);
  assert.equal(decidePilotCoverage(sound.plan, { ...sound.evidence, billing: true }, sound.now).disposition, 'hold');
});
