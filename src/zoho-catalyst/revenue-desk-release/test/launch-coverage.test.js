'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { reviewSchedule, inWindow, reviewCoverage, decideCoverage } = require('../lib/launch-coverage');
const { coveragePlan, coverageEvidence } = require('./helpers/launch-coverage');

const day = Date.UTC(2027, 0, 8, 16); // Friday 10 AM Central
const night = Date.UTC(2027, 0, 9, 1); // Friday 7 PM Central

function staffEvidence(plan, at, staff = 'no_answer') {
  const proof = coverageEvidence(plan, at);
  Object.assign(proof.call, { staff, receivedAt: at - 30_000, ringStartedAt: at - 20_000,
    ringEndedAt: staff === 'ringing' ? null : at });
  return proof;
}

test('closed holidays and special openings override the local weekday, including local midnight', () => {
  const raw = coveragePlan().businessHours;
  const schedule = reviewSchedule(raw);
  raw.weeklyHours.Friday = 'Closed';
  raw.hoursExceptions[0].hours = '00:00-24:00';
  assert.ok(Object.isFrozen(schedule) && Object.isFrozen(schedule.weeklyHours)
    && Object.isFrozen(schedule.hoursExceptions) && Object.isFrozen(schedule.hoursExceptions[0]));
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 8, 14) - 1), false);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 8, 14)), true);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 8, 23) - 1), true);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 8, 23)), false);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 1, 16)), false);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 9, 15)), true);
  assert.equal(inWindow(schedule, Date.UTC(2027, 0, 9, 18)), false);
  raw.weeklyHours.Friday = '18:00-24:00';
  assert.equal(inWindow(raw, Date.UTC(2027, 0, 9, 6) - 1), true);
  assert.equal(inWindow(raw, Date.UTC(2027, 0, 9, 6)), false);
});

test('spring skips nonexistent local times and each fall occurrence follows the same clock', () => {
  const input = coveragePlan().businessHours;
  input.weeklyHours.Sunday = '01:15-02:30';
  const reviewed = reviewSchedule(input);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 2, 14, 8) - 1), true);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 2, 14, 8)), false);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 10, 7, 6, 30)), true);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 10, 7, 7, 30)), true);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 10, 7, 8, 30)), false);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 6, 8, 13)), true);
  assert.equal(inWindow(reviewed, Date.UTC(2027, 0, 8, 13)), false);
});

test('review excludes other profiles, unapproved channels and ambiguous clocks or line settings', () => {
  for (const change of [
    p => { p.binding.profile = 'sales_demo_v04'; },
    p => { p.binding.environment = 'production'; },
    p => { p.locationId = ''; },
    p => { p.ruleVersion = 'unbound version'; },
    p => { p.coverageMode = 'Unknown'; },
    p => { p.ringSeconds = 20; },
    p => { p.coverageMode = 'NoAnswerOverflowOnly'; },
    p => { p.coverageMode = 'CustomHours'; },
    p => { p.customHours = p.businessHours; },
    p => { p.mainRef = p.numberRef; },
    p => { p.numberRef = 'raw'; },
    p => { p.businessHours.timeZone = '+02:00'; },
    p => { p.businessHours.timeZone = 'Imaginary/Zone'; },
    p => { p.businessHours.dstPolicy = 'fixed'; },
    p => { delete p.businessHours.weeklyHours.Friday; },
    p => { p.businessHours.weeklyHours.Tuesday = '22:00-02:00'; },
    p => { p.businessHours.weeklyHours.Tuesday = '00:00-24:01'; },
    p => { p.businessHours.hoursExceptions[0].date = '2027-02-29'; },
    p => { p.businessHours.hoursExceptions.push(p.businessHours.hoursExceptions[0]); },
    p => { Object.defineProperty(p, 'private', { value: true }); },
  ]) {
    const input = coveragePlan();
    change(input);
    assert.throws(() => reviewCoverage(input));
  }
  const custom = coveragePlan('CustomHours');
  custom.customHours.timeZone = 'America/New_York';
  assert.throws(() => reviewCoverage(custom));
  assert.throws(() => inWindow(custom.businessHours, NaN));
});

test('all five modes keep staff first where scheduled and require separate admission where eligible', () => {
  for (const [mode, expectedDay, expectedNight] of [
    ['AfterHoursOnly', 'staff', 'admission_required'],
    ['NoAnswerOverflowOnly', 'staff', 'outside_window'],
    ['AfterHoursAndOverflow', 'staff', 'admission_required'],
    ['AlwaysOn', 'admission_required', 'admission_required'],
    ['CustomHours', 'outside_window', 'admission_required'],
  ]) {
    const plan = reviewCoverage(coveragePlan(mode));
    for (const [at, disposition] of [[day, expectedDay], [night, expectedNight]]) {
      assert.equal(decideCoverage(plan, coverageEvidence(plan, at), at).disposition, disposition, mode);
      for (const staff of ['ringing', 'answered']) {
        const proof = staffEvidence(plan, at, staff);
        assert.deepEqual(decideCoverage(plan, proof, at), { disposition: 'staff', reason: staff });
      }
    }
  }
});

test('overflow requires the independently measured no-answer interval on both supported modes', () => {
  for (const mode of ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow']) {
    const plan = reviewCoverage(coveragePlan(mode));
    const proof = staffEvidence(plan, day);
    assert.deepEqual(decideCoverage(plan, proof, day), { disposition: 'admission_required', reason: 'overflow' });
    proof.call.ringStartedAt++;
    assert.equal(decideCoverage(plan, proof, day).reason, 'timing_unverified');
    for (const delta of [{ staff: 'busy' }, { ringStartedAt: null }, { ringEndedAt: day + 1 },
      { ringStartedAt: day - 31_000 }, { staff: 'not_rung' }]) {
      const copy = staffEvidence(plan, day);
      Object.assign(copy.call, delta);
      assert.equal(decideCoverage(plan, copy, day).disposition, 'hold');
    }
    const closing = Date.UTC(2027, 0, 8, 23);
    assert.equal(decideCoverage(plan, staffEvidence(plan, closing), closing).reason, 'schedule_changed');
  }
});

test('an active route needs current paid permission, verified restoration and after-hours qualification first', () => {
  const plan = reviewCoverage(coveragePlan('AlwaysOn'));
  for (const update of [
    { service: 'staged' }, { activationVerified: false }, { permission: 'revoked' },
    { routing: 'restoration_pending' }, { routing: 'restored' }, { routing: 'stopped' },
    { restorationTested: false }, { verifiedMode: 'AfterHoursOnly' }, { afterHoursVerifiedAt: null },
    { afterHoursVerifiedAt: day - 50_000 }, { afterHoursVerifiedAt: day - 60_000 },
    { modeVerifiedAt: day + 1 }, { observedAt: day - 1 }, { observedAt: day + 1 }, { validUntil: day },
  ]) {
    const proof = coverageEvidence(plan, day);
    Object.assign(proof.route, update);
    assert.equal(decideCoverage(plan, proof, day).disposition, 'hold');
  }
});

test('activation cannot cover a prior arrival or revive a call that already ended', () => {
  const plan = reviewCoverage(coveragePlan('NoAnswerOverflowOnly'));
  const proof = staffEvidence(plan, day);
  proof.route.activeSince = proof.call.receivedAt + 1;
  assert.equal(decideCoverage(plan, proof, day).reason, 'permission_unverified');
  proof.route.activeSince = proof.call.receivedAt;
  assert.equal(decideCoverage(plan, proof, day).disposition, 'admission_required');
  for (const state of ['ended', 'already_connected', 'unknown']) {
    proof.call.state = state;
    assert.equal(decideCoverage(plan, proof, day).disposition, 'hold');
  }
});

test('a loop, a new forwarding hop or missing destination cannot qualify a call', () => {
  const plan = reviewCoverage(coveragePlan());
  const { mainRef, numberRef } = plan;
  for (const [path, reason] of [
    [[mainRef, numberRef, mainRef], 'forwarding_loop'], [[mainRef, mainRef], 'forwarding_loop'],
    [[mainRef, 'e'.repeat(64), numberRef], 'path_unverified'], [[mainRef], 'path_unverified'],
    [[numberRef, mainRef], 'path_unverified'], [[], 'path_unverified'],
  ]) {
    const proof = coverageEvidence(plan, night);
    proof.call.path = path;
    assert.deepEqual(decideCoverage(plan, proof, night), { disposition: 'hold', reason });
  }
});

test('simultaneous callers require verified capacity and remain subject to the existing admission claim', () => {
  const plan = reviewCoverage(coveragePlan());
  const first = coverageEvidence(plan, night);
  first.call.simultaneousCalls = 2;
  const second = structuredClone(first);
  second.callRef = second.call.callRef = 'd'.repeat(64);
  const unchanged = structuredClone(first);
  for (const proof of [first, second, first]) {
    const result = decideCoverage(plan, proof, night);
    assert.deepEqual(result, { disposition: 'admission_required', reason: 'after_hours' });
    assert.ok(Object.isFrozen(result));
  }
  assert.deepEqual(first, unchanged);
  first.call.simultaneousCalls = 3;
  assert.equal(decideCoverage(plan, first, night).reason, 'capacity_unverified');
  second.route.verifiedConcurrency = 0;
  assert.equal(decideCoverage(plan, second, night).reason, 'capacity_unverified');
});

test('line, tenant, location, schedule and revision changes invalidate the original call proof', () => {
  const input = coveragePlan();
  const original = reviewCoverage(input);
  const proof = coverageEvidence(original, night);
  for (const change of [
    p => { p.binding.companyId = 'other'; }, p => { p.locationId = 'other'; },
    p => { p.ruleVersion = 'v2'; }, p => { p.numberRef = 'd'.repeat(64); },
    p => { p.businessHours.weeklyHours.Monday = 'Closed'; },
  ]) {
    const other = coveragePlan();
    change(other);
    assert.equal(decideCoverage(reviewCoverage(other), proof, night).disposition, 'hold');
  }
  input.businessHours.weeklyHours.Friday = '00:00-24:00';
  assert.equal(decideCoverage(original, proof, night).disposition, 'admission_required');
  assert.equal(decideCoverage({ ...original }, proof, night).disposition, 'hold');
  const mismatch = structuredClone(proof);
  mismatch.callRef = 'd'.repeat(64);
  assert.equal(decideCoverage(original, mismatch, night).disposition, 'hold');
  assert.equal(decideCoverage(original, proof, night + 1000).disposition, 'hold');
});

test('malformed readbacks cannot execute accessors or inject extra authority', () => {
  const plan = reviewCoverage(coveragePlan());
  let reads = 0;
  const proof = coverageEvidence(plan, night);
  Object.defineProperty(proof.call, 'staff', { get() { reads++; return 'not_rung'; } });
  const extra = coverageEvidence(plan, night);
  extra.route.skipAdmission = true;
  for (const value of [null, {}, proof, extra, new Proxy({}, { ownKeys() { reads++; return []; } })]) {
    assert.equal(decideCoverage(plan, value, night).disposition, 'hold');
  }
  assert.equal(reads, 0);
});
