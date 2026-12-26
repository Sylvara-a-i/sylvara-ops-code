'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { answering, lineChecks, proposal, trial, ref, start, sample } = require('./helpers/pilot-coverage');
const { coveragePlan, coverageEvidence } = require('./helpers/launch-coverage');
const { locationFixture } = require('./helpers/launch-setup');
const { createLaunchSetup } = require('../lib/launch-setup');
const { reviewCoverage, decideCoverage } = require('../lib/launch-coverage');
const { reviewPilotSchedule } = require('../lib/pilot-plan');
const { decidePilotCoverage } = require('../lib/pilot-coverage');
const { coverage_policy: policy } = require('../../../../docs/product/free-revenue-leak-test-release-contract.json')
  .release_acceptance;

const hour = 3600000;
const combined = 'AfterHoursAndOverflow';
const positions = {
  AfterHoursOnly: [[19, 'after_hours']],
  NoAnswerOverflowOnly: [[10, 'overflow']],
  AfterHoursAndOverflow: [[10, 'overflow'], [19, 'after_hours']],
  AlwaysOn: [[10, 'always_on'], [19, 'always_on']],
  CustomHours: [[19, 'custom']],
};

function paid(mode, choice, at, outcome) {
  const input = coveragePlan(mode);
  delete input.ringSeconds;
  const plan = reviewCoverage({ ...input, answering: choice });
  const call = sample(plan, start + at * hour, ref(55), outcome);
  const now = call.observedAt;
  const evidence = coverageEvidence(plan, now);
  Object.assign(evidence, { call, callRef: call.callRef });
  const checks = lineChecks(plan);
  Object.assign(evidence.route, { checks, afterHoursVerifiedAt: checks.afterHoursCheckAt,
    modeVerifiedAt: start - hour, activeSince: start });
  return { plan, evidence, now, decide: () => decideCoverage(plan, evidence, now) };
}

function both(mode, choice, at, outcome) {
  const free = trial(mode, at, outcome, ref(7), { ...proposal(mode), answering: choice });
  const launch = paid(mode, choice, at, outcome);
  assert.deepEqual(free.plan.answering, launch.plan.answering);
  assert.notEqual(free.plan.routeRef, launch.plan.routeRef);
  return [free, launch];
}

for (const [mode, priorities] of Object.entries(policy.choices)) {
  for (const priority of priorities) test(mode + ' / ' + priority + ' uses the same rule under separate authority', () => {
    for (const condition of policy.overflow_conditions) {
      const choice = answering(mode, priority, condition);
      for (const [at, reason] of positions[mode]) {
        const first = priority === 'first' && reason !== 'overflow';
        const allowed = first ? ['direct'] : condition === 'either' ? ['busy', 'missed']
          : [condition === 'busy' ? 'busy' : 'missed'];
        for (const outcome of ['direct', 'missed', 'busy', 'answered']) {
          for (const f of both(mode, choice, at, outcome)) {
            const result = f.decide();
            if (allowed.includes(outcome)) assert.deepEqual(result, { disposition: 'admission_required', reason });
            else if (outcome === 'answered') assert.equal(result.disposition, 'staff');
            else assert.notEqual(result.disposition, 'admission_required');
          }
        }
      }
    }
  });
}

test('different conditions can apply during office and on-call hours without spilling into the other period', () => {
  const choice = answering(combined, 'unanswered', 'busy', 'no_answer');
  for (const [at, ok, blocked] of [[10, 'busy', 'missed'], [19, 'missed', 'busy']]) {
    for (const f of both(combined, choice, at, ok)) {
      assert.equal(f.decide().disposition, 'admission_required');
      f.evidence.call.staffRef = at === 10 ? choice.onCall.targetRef : choice.staff.targetRef;
      assert.equal(f.decide().reason, 'staff_unverified');
    }
    for (const f of both(combined, choice, at, blocked)) assert.equal(f.decide().reason, 'timing_unverified');
  }
  const next = { ...proposal(combined), answering: choice };
  next.followUp.deadline = 'next_opening';
  assert.throws(() => reviewPilotSchedule(next));
});

test('no-answer must precede voicemail, a busy signal needs a matching explicit observation', () => {
  const choice = answering('AlwaysOn', 'unanswered', 'either');
  for (const f of both('AlwaysOn', choice, 19, 'missed')) {
    const { call } = f.evidence;
    call.ringStartedAt = call.receivedAt;
    call.ringEndedAt = call.observedAt;
    assert.equal(f.decide().disposition, 'admission_required');
    call.receivedAt -= 5000;
    call.ringStartedAt = call.receivedAt;
    assert.equal(f.decide().reason, 'timing_unverified');
    call.staff = 'unavailable';
    assert.equal(f.decide().disposition, 'hold');
  }
  const original = trial('AlwaysOn', 19, 'direct');
  const revised = reviewPilotSchedule({ ...proposal('AlwaysOn'), answering: choice });
  assert.equal(decidePilotCoverage(revised, original.evidence, original.now).disposition, 'hold');
  const updated = paid('AlwaysOn', choice, 19, 'busy');
  delete updated.evidence.route.checks;
  assert.equal(updated.decide().disposition, 'hold');
});

test('busy and timeout paths, staff pickup, restoration and priority each require matching observations', () => {
  for (const change of [
    x => { x.line.source = 'operator'; }, x => { x.line.ownerVerified = false; },
    x => { x.line.routeRef = ref(85); }, x => { x.line.safeRecipient = ref(86); },
    x => { x.line.urgentRecipient = ref(87); }, x => { x.line.restoredRecipient = ref(88); },
    x => { x.line.voicemailPrecedence = 'unknown'; }, x => { x.line.stopVerified = false; },
    x => { x.line.answering.priority = 'first'; }, x => { x.line.answering.staff.ringSeconds++; },
    x => { x.probes = x.probes.filter(call => call.staff !== 'busy'); },
    x => { x.probes = x.probes.filter(call => call.staff !== 'no_answer'); },
    x => { x.probes = x.probes.filter(call => call.staff !== 'answered'); },
    x => { x.probes[0].staffRef = ref(89); }, x => { x.probes.at(-1).callRef = x.probes[0].callRef; },
  ]) {
    for (const mode of [combined, 'CustomHours', 'AlwaysOn']) {
      for (const f of both(mode, answering(mode, 'unanswered', 'either'), 19, 'busy')) {
        assert.equal(f.decide().disposition, 'admission_required');
        change(f.evidence.setup ?? f.evidence.route.checks);
        assert.equal(f.decide().disposition, 'hold', String(change));
      }
    }
  }
});

test('refuse inappropriate priorities, unbounded timers, loops, missing choices and unacknowledged first answer', () => {
  const base = proposal(combined);
  for (const change of [
    a => { a.priority = 'automatic'; }, a => { a.staff = null; },
    a => { a.staff.voicemailSeconds = 20; }, a => { delete a.staff.voicemailSeconds; },
    a => { a.staff.condition = 'busy'; }, a => { a.staff.ringSeconds = 0; },
    a => { a.staff.ringSeconds = Number.MAX_SAFE_INTEGER; }, a => { a.staff.targetRef = base.numberRef; },
    a => { a.safeRef = base.mainRef; }, a => { a.urgentRef = base.numberRef; },
    a => { a.onCall = { ...a.staff }; },
  ]) {
    const input = structuredClone(base);
    change(input.answering);
    assert.throws(() => reviewPilotSchedule(input));
  }
  const input = proposal('AlwaysOn');
  input.answering.displacementAcknowledged = false;
  assert.throws(() => reviewPilotSchedule(input));
  const overflow = proposal('NoAnswerOverflowOnly');
  overflow.answering.priority = 'first';
  assert.throws(() => reviewPilotSchedule(overflow));
});

test('a pause, route revision or stale count cannot reopen a stopped or expired test', () => {
  const late = trial('AlwaysOn', 169, 'direct');
  late.evidence.route.activeSince += 120 * hour;
  assert.equal(late.decide().reason, 'admission_closed');
  const earlier = { callRef: ref(61), conversationRef: ref(62), connectedAt: start, recordedAt: start + 1 };
  const resumed = trial('AlwaysOn', 99, 'direct');
  resumed.evidence.route.activeSince += 98 * hour;
  resumed.evidence.limit.connections = [earlier];
  assert.equal(resumed.decide().reason, 'admission_closed');
  resumed.evidence.route.connectedCalls = 1;
  assert.equal(resumed.decide().disposition, 'admission_required');
  for (const change of [
    { complete: false }, { stoppedAt: start + 35 * hour }, { mainRef: ref(99) }, { activationRef: ref(99) },
    { journeyRef: ref(99) }, { dealRef: ref(97) }, { observedAt: resumed.now - 1 },
    { scope: { ...resumed.plan.scope, companyId: 'other' } }, { validUntil: resumed.now },
    { connections: [{ ...earlier, callRef: resumed.evidence.callRef }] },
    { connections: [earlier, earlier] }, { connections: [{ ...earlier, recordedAt: resumed.now + 1 }] },
  ]) {
    const limit = { ...resumed.evidence.limit, ...change };
    assert.equal(decidePilotCoverage(resumed.plan, { ...resumed.evidence, limit }, resumed.now).disposition, 'hold');
  }
});

test('a late pickup stays with staff but cannot verify precedence over forwarding and voicemail', () => {
  for (const f of both('NoAnswerOverflowOnly', answering('NoAnswerOverflowOnly'), 10, 'missed')) {
    const proof = f.evidence.setup ?? f.evidence.route.checks;
    const answer = proof.probes.find(r => r.staff === 'answered');
    answer.ringEndedAt = answer.ringStartedAt + 20000;
    assert.equal(f.decide().disposition, 'hold');
    answer.ringEndedAt--;
    assert.equal(f.decide().disposition, 'admission_required');
  }
  const f = trial('NoAnswerOverflowOnly', 10, 'answered');
  f.evidence.call.ringEndedAt = f.evidence.call.ringStartedAt + 20001;
  assert.equal(f.decide().disposition, 'staff');
});

test('outside staff pickup leaves routing alone and cannot substitute for the agreed inside response', () => {
  for (const mode of ['NoAnswerOverflowOnly', 'CustomHours']) {
    const f = mode === 'CustomHours' ? trial(mode, 19, 'direct') : trial(mode, 10, 'missed');
    const checks = f.evidence.setup.probes;
    const last = checks.at(-1);
    const pickup = sample(f.plan, last.receivedAt, last.callRef, 'answered');
    pickup.staffRef = f.plan.mainRef;
    checks[checks.length - 1] = pickup;
    assert.equal(f.decide().disposition, 'admission_required');
    pickup.path.push(f.plan.numberRef);
    assert.equal(f.decide().disposition, 'hold');
  }
});

test('continuous staffing uses separate daytime and nighttime evidence and rejects fixed-offset aliases', () => {
  for (const priority of ['first', 'unanswered']) {
    const input = proposal('AlwaysOn');
    input.answering = answering('AlwaysOn', priority);
    input.businessHours.hoursExceptions = [];
    for (const day of Object.keys(input.businessHours.weeklyHours)) input.businessHours.weeklyHours[day] = '00:00-24:00';
    const f = trial('AlwaysOn', 19, priority === 'first' ? 'direct' : 'missed', ref(7), input);
    assert.equal(f.decide().disposition, 'admission_required');
    f.evidence.setup.probes.pop();
    assert.equal(f.decide().disposition, 'hold');
    input.businessHours.timeZone = 'Etc/GMT+6';
    assert.throws(() => reviewPilotSchedule(input));
  }
});

test('a one-off holiday window needs the actual dated rehearsal and independently observed clock reset', () => {
  function holiday() {
    const input = proposal('CustomHours');
    input.customHours.hoursExceptions.push({ date: '2027-01-11', hours: '18:00-21:00' });
    input.answering = answering('CustomHours', 'unanswered', 'either');
    const f = trial('CustomHours', 19, 'busy', ref(7), input);
    const setup = f.evidence.setup;
    assert.equal(f.decide().reason, 'schedule_unverified');
    setup.probes = setup.probes.map(trace => {
      const office = f.evidence.office;
      const resetAt = 1 + (trace.callRef === office.callRef ? office.connection.endedAt : trace.observedAt);
      return { trace, clock: {
        routeRef: trace.routeRef, callRef: trace.callRef, source: 'independent_staging_clock',
        appliedAt: trace.receivedAt - 1, effectiveAt: trace.receivedAt + 72 * hour,
        resetAt, verifiedAt: resetAt + 1,
      } };
    });
    return f;
  }
  const f = holiday();
  assert.equal(f.decide().disposition, 'admission_required');
  // A dated routing trace alone cannot establish that the office pickup
  // occurred while the holiday rule was still being rehearsed.
  for (const offset of [-1, 0, 1]) {
    const other = holiday();
    const { office, setup } = other.evidence;
    const row = setup.probes.find(p => p.trace.callRef === office.callRef);
    row.clock.resetAt = office.connection.connectedAt + offset;
    if (offset > 0) assert.equal(other.decide().disposition, 'admission_required');
    else assert.equal(other.decide().reason, 'office_unverified');
  }
  // Even a valid clock readback cannot be attached to an incoming offer.
  f.evidence.call.clock = f.evidence.setup.probes[0].clock;
  assert.equal(f.decide().disposition, 'hold');
  for (const modify of [
    row => { row.clock.callRef = ref(88); }, row => { row.clock.source = 'local'; },
    row => { row.clock.routeRef = ref(87); }, row => { row.clock.appliedAt = row.trace.receivedAt + 1; },
    row => { row.clock.resetAt = row.trace.observedAt - 1; }, row => { row.clock.verifiedAt += 48 * hour; },
    row => { row.clock.effectiveAt -= 24 * hour; }, row => { row.trace.ringEndedAt--; },
  ]) {
    const other = holiday();
    modify(other.evidence.setup.probes[1]);
    assert.equal(other.decide().disposition, 'hold', String(modify));
  }
});

test('one company can review all nine paid choices without rolling a prior signed option forward', () => {
  const { site } = locationFixture();
  const { ringSeconds, ...preset } = site.presets[0];
  assert.equal(ringSeconds, 0);
  site.customHours = coveragePlan('CustomHours').customHours;
  site.presets = Object.entries(policy.choices).flatMap(([mode, priorities]) => priorities.map(priority =>
    ({ ...preset, coverageMode: mode, answering: answering(mode, priority, 'either') })));
  const setup = createLaunchSetup(site);
  const refs = new Set();
  for (const [index, row] of site.presets.entries()) {
    const draft = setup.initial(index, ref(60), start);
    const proposed = setup.dryRun(draft, start);
    assert.equal(proposed.runtimeAuthority, false);
    assert.deepEqual(proposed.coverage.answering, row.answering);
    refs.add(proposed.coverage.routeRef);
  }
  assert.equal(refs.size, 9);
  const original = setup.initial(0, ref(60), start);
  site.presets[0].answering.urgentRef = ref(93);
  assert.throws(() => createLaunchSetup(site).dryRun(original, start));
  site.presets[0] = { ...preset, coverageMode: 'AfterHoursOnly', ringSeconds: 0 };
  assert.throws(() => createLaunchSetup(site));
});
