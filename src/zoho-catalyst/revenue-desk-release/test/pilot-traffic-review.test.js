'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { officeFixture } = require('./helpers/office-follow-through');
const { trial, proposal, ref, answering } = require('./helpers/pilot-coverage');
const { reviewPilotSchedule } = require('../lib/pilot-plan');
const { reviewPilotTraffic } = require('../lib/pilot-results-review');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const hold = /Call attribution requires reconciliation/;
const combined = 'AfterHoursAndOverflow';
const week = 168 * 3600000;
const drain = [[19, 'direct'], [34, 'missed'], [35, 'missed', 'existing_job'], [43, 'direct', 'likely_spam']];

async function fixture(rows = drain, mode = combined, change = () => {}, choice = answering(mode)) {
  const input = { ...proposal(mode), answering: choice };
  const { plan, start } = trial(mode, 19, 'direct', ref(7), input);
  const now = start + week + 90000;
  const f = officeFixture({ now: () => now, ownerId: plan.followUp.ownerId, backupOwnerId: plan.followUp.backupOwnerId });
  const { source } = f;
  source.startAt = start;
  source.endAt = start + week;
  source.scheduleRef = plan.routeRef;
  source.lineRef = plan.mainRef;
  source.calls = [];
  const connections = rows.map(([hour, kind, category = 'service_request'], i) => {
    const { evidence, now: admittedAt } = trial(mode, hour, kind, ref(100 + i), input);
    const connectedAt = admittedAt + 200;
    const details = category === 'existing_job' ? {
      requestId: 'update', issueRef: 'different-job', jobRef: 'visit-one', reason: 'arrival_question',
    } : {};
    const call = f.call('call-' + i, category, details, { connectedAt });
    source.calls.push(call);
    return { callId: call.callId, sourceEvidenceId: call.evidenceId, callRef: evidence.callRef,
      admissionDigest: ref(200 + i), conversationRef: ref(500 + i), admittedAt, connectedAt,
      recordedAt: connectedAt, connectedMs: call.connectedMs, offer: evidence };
  });
  for (const { offer } of connections) {
    const prior = connections.filter(row => row.recordedAt < offer.route.observedAt);
    offer.route.connectedCalls = prior.length;
    offer.limit.connections = prior.map(({ callRef, conversationRef, connectedAt, recordedAt }) =>
      ({ callRef, conversationRef, connectedAt, recordedAt }));
  }
  if (rows.length >= 25) source.endAt = connections[24].recordedAt;
  change(f);
  const office = await f.snapshot();
  const history = { source: 'independent_readback', access: 'approved', complete: true, scope: { ...plan.scope },
    officeVersion: office.version, periodId: office.periodId, lineRef: office.lineRef, scheduleRef: office.scheduleRef,
    routeRef: plan.routeRef, signedRef: ref(8), activationRef: ref(9), evidenceRevision: 'c'.repeat(40),
    activeSince: start, stoppedAt: office.endAt,
    stopReason: rows.length >= 25 ? 'call_limit_reached' : 'seven_day_limit_reached',
    settledAt: now - 1000, originalRouteRef: choice.restoreRef, restoredRouteRef: choice.restoreRef, restoredAt: now - 5000,
    returnCheck: { source: 'independent_readback', scope: { ...plan.scope }, lineRef: plan.mainRef,
      routeRef: plan.routeRef, signedRef: ref(8), activationRef: ref(9), evidenceRevision: 'c'.repeat(40),
      restoredAt: now - 5000, sequence: 1, callRef: ref(600), receivedAt: now - 4000, recipientRef: choice.restoreRef,
      outcome: 'answered', observedAt: now - 2000 },
    baseline: null, capacity: 'unknown',
    observedAt: now, validUntil: now + 1000, connections,
    origins: office.requests.filter(r => r.category === 'service_request').map(r => ({
      requestId: r.requestId, issueRef: r.issueRef, originalCallId: 'call-0' })) };
  return { f, history, plan, office, now, review: () => reviewPilotTraffic(office, plan, history, () => now) };
}

test('a daytime repeat is a missed ring but creates no second request or booked job', async () => {
  const f = await fixture(drain, combined, source => {
    source.adjust({ action: 'office_booking', source: 'customer_fsm', appointmentRef: 'staff-visit' });
    source.source.calls.push(structuredClone(source.source.calls[0]));
  });
  f.history.connections.reverse();
  const report = await f.review();
  assert.equal(report.totals.connectedCalls, 4);
  assert.equal(report.totals.connectedMs, 180000);
  assert.equal(report.verifiedMissedCalls, 2);
  assert.equal(report.firstRequestsOnMissedCalls, 0);
  assert.equal(report.groups.overflow.existingJobs, 1);
  assert.equal(report.groups.overflow.repeats, 1);
  assert.equal(report.groups.after_hours.flagged, 1);
  assert.equal(report.groups.after_hours.newRequests, 1);
  assert.equal(report.groups.after_hours.bookedByOffice, 1);
  assert.equal(report.groups.overflow.bookedByOffice, 0);
  assert.equal(report.incrementalRevenue, null);
  assert.ok(Object.isFrozen(report.groups.overflow));
  assert.doesNotMatch(JSON.stringify(report), /shop-A|call-0|staff-visit|contact-one|[0-9a-f]{64}/);
});

test('Thursday evening and Friday morning describe one issue in the comparison shown on the tablet', async () => {
  // Monday midnight is hour zero in the fixture. Staff get the Friday
  // call first only on the combined or daytime-only setup.
  const evening = [92, 'direct'];
  const morning = [105, 'missed'];
  const both = await (await fixture([evening, morning])).review();
  assert.equal(both.totals.connectedCalls, 2);
  assert.equal(both.verifiedMissedCalls, 1);
  assert.equal(both.totals.eligibleRequests, 1);
  assert.equal(both.totals.openCallbacks, 1);
  assert.equal(both.firstRequestsOnMissedCalls, 0);
  assert.equal(both.groups.after_hours.newRequests, 1);
  assert.equal(both.groups.overflow.repeats, 1);
  assert.equal(both.totals.bookedByOffice, 0);
  const direct = await (await fixture([evening, [105, 'direct']], 'AlwaysOn')).review();
  assert.equal(direct.verifiedMissedCalls, 0);
  assert.equal(direct.groups.always_on.newRequests, 1);
  const daytime = await fixture([morning], 'NoAnswerOverflowOnly');
  daytime.history.origins[0].originalCallId = null;
  const one = await daytime.review();
  assert.equal(one.verifiedMissedCalls, 1);
  assert.equal(one.firstRequestsOnMissedCalls, 0);
  assert.equal(one.unknownOrigins, 1);
  assert.equal((await (await fixture([evening], 'AfterHoursOnly')).review()).verifiedMissedCalls, 0);
});

test('a corrected first call owns the issue even when the office restores it after the repeat', async () => {
  const f = await fixture([[10, 'missed', 'likely_spam'], [19, 'direct']], combined, source => {
    source.adjust({ action: 'reclassify', callId: 'call-0', category: 'service_request', details: source.call('call-0').details });
  });
  assert.deepEqual(f.office.requests[0].callIds, ['call-1', 'call-0']);
  const report = await f.review();
  assert.equal(report.firstRequestsOnMissedCalls, 1);
  assert.equal(report.groups.after_hours.repeats, 1);
  assert.equal(report.totals.flaggedCalls, 0);
  f.history.origins[0].originalCallId = 'call-1';
  await assert.rejects(f.review, hold);
});

test('first answers and closed hours remain distinct from verified no-answer routing', async () => {
  for (const [mode, reason] of [['AlwaysOn', 'always_on'], ['CustomHours', 'custom'], ['AfterHoursOnly', 'after_hours']]) {
    const f = await fixture([[19, 'direct']], mode);
    const report = await f.review();
    assert.equal(report.groups[reason].newRequests, 1);
    assert.equal(report.verifiedMissedCalls, 0);
    assert.equal(report.firstRequestsOnMissedCalls, 0);
  }
  const f = await fixture([[10, 'missed']], 'NoAnswerOverflowOnly');
  assert.equal((await f.review()).firstRequestsOnMissedCalls, 1);
  f.history.connections[0].offer.call.ringEndedAt--;
  await assert.rejects(f.review, hold);
});

test('a missing trace or unresolved prior issue stays visible without a new missed-request claim', async () => {
  const f = await fixture([[10, 'missed'], [19, 'direct']]);
  f.history.connections[0].offer = null;
  let r = await f.review();
  assert.equal(r.groups.unknown.connectedCalls, 1);
  assert.equal(r.groups.unknown.newRequests, 1);
  assert.equal(r.firstRequestsOnMissedCalls, 0);
  f.history.origins[0].originalCallId = null;
  r = await f.review();
  assert.equal(r.unknownOrigins, 1);
  assert.equal(r.groups.unknown.unconfirmedOrigin, 1);
  assert.equal(r.groups.after_hours.unconfirmedOrigin, 1);
  assert.equal(r.groups.unknown.newRequests, 0);
  assert.equal(r.groups.after_hours.repeats, 0);
  assert.equal(r.totals.eligibleRequests, 1);
  f.history.origins[0].originalCallId = 'prior-period';
  await assert.rejects(f.review, hold);
});

test('independent bindings must match even if call totals, names and times appear plausible', async () => {
  const f = await fixture();
  for (const change of [
    { source: 'client' }, { access: 'withdrawn' }, { complete: false }, { periodId: 'other' },
    { officeVersion: ref(41) }, { lineRef: 'other' }, { scheduleRef: 'other' }, { routeRef: ref(42) },
    { signedRef: ref(43) }, { activationRef: ref(44) }, { activeSince: f.office.startAt + 1 },
    { stoppedAt: f.now }, { stopReason: 'call_limit_reached' }, { settledAt: f.office.startAt },
    { restoredRouteRef: ref(45) }, { restoredAt: f.now + 1 }, { observedAt: f.now - 1 }, { validUntil: f.now },
  ]) await assert.rejects(() => reviewPilotTraffic(f.office, f.plan, { ...f.history, ...change }, () => f.now), hold);
  const input = proposal();
  input.scope.companyId = 'shop-B';
  await assert.rejects(() => reviewPilotTraffic(f.office, reviewPilotSchedule(input), f.history, () => f.now), hold);
  await assert.rejects(() => reviewPilotTraffic(structuredClone(f.office), f.plan, f.history, () => f.now), hold);
  for (const change of [
    h => h.connections.pop(), h => h.connections.push(h.connections[0]),
    h => { h.connections[0].connectedMs++; h.connections[1].connectedMs--; },
    h => { h.connections[1].admissionDigest = h.connections[0].admissionDigest; },
    h => { h.connections[1].conversationRef = h.connections[0].conversationRef; },
    h => { h.connections[1].sourceEvidenceId = h.connections[0].sourceEvidenceId; },
    h => { h.connections[1].callId = h.connections[0].callId; },
    h => { h.connections[1].offer = h.connections[0].offer; },
    h => { h.connections[1].recordedAt = f.now; },
    h => { h.connections[1].connectedAt--; }, h => { h.connections[1].admittedAt += 1000; },
    h => { h.connections[0].offer.call.routeRef = ref(47); },
    h => { h.origins[0].issueRef = 'wrong'; }, h => { h.origins[0].originalCallId = 'call-2'; },
    h => h.origins.pop(), h => h.origins.push(h.origins[0]),
  ]) {
    const h = structuredClone(f.history);
    change(h);
    await assert.rejects(() => reviewPilotTraffic(f.office, f.plan, h, () => f.now), hold);
  }
});

test('an office change or expiry during final verification cannot release stale booking totals', async () => {
  const f = await fixture();
  let at = f.now;
  await assert.rejects(() => reviewPilotTraffic(f.office, f.plan, f.history, () => {
    const read = at;
    at += 1000;
    return read;
  }), hold);
  f.f.adjust({ action: 'office_booking', source: 'customer_crm', appointmentRef: 'staff-choice' });
  await assert.rejects(f.review, hold);
});

test('admission counters cannot borrow future connections or omit earlier records', async () => {
  const first = await fixture([[10, 'missed']]);
  first.history.connections[0].offer.route.connectedCalls = 24;
  await assert.rejects(first.review, hold);
  const late = await fixture();
  late.history.connections[2].offer.route.connectedCalls = 0;
  await assert.rejects(late.review, hold);
  // The order of two observations in the same millisecond is unknown.
  const tie = await fixture([[10, 'missed'], [11, 'missed']]);
  const [a, b] = tie.history.connections;
  a.recordedAt = b.offer.route.observedAt;
  b.offer.limit.connections[0].recordedAt = a.recordedAt;
  assert.equal((await tie.review()).firstRequestsOnMissedCalls, 1);
  b.offer.route.connectedCalls = 0;
  b.offer.limit.connections = [];
  assert.equal((await tie.review()).firstRequestsOnMissedCalls, 1);
  b.offer.route.connectedCalls = 2;
  await assert.rejects(tie.review, hold);
});

test('simultaneous reads can share a count but cannot each depend on the other call', async () => {
  const f = await fixture([[10, 'missed'], [10, 'missed']]);
  const [a, b] = f.history.connections;
  for (const entry of [a, b]) {
    entry.offer.call.simultaneousCalls = 2;
    entry.admittedAt = entry.offer.route.observedAt = entry.offer.limit.observedAt = entry.recordedAt;
  }
  function observed(entry, prior) {
    const { callRef, conversationRef, connectedAt, recordedAt } = prior;
    entry.offer.route.connectedCalls = 1;
    entry.offer.limit.connections = [{ callRef, conversationRef, connectedAt, recordedAt }];
  }
  assert.equal((await f.review()).verifiedMissedCalls, 2);
  observed(b, a);
  f.history.connections.reverse();
  assert.equal((await f.review()).firstRequestsOnMissedCalls, 1);
  observed(a, b);
  await assert.rejects(f.review, hold);
});

test('a different accepted call can never serve as staging evidence, even with an unknown route', async () => {
  const f = await fixture();
  const [a, b] = f.history.connections;
  a.offer.setup.probes[0].callRef = b.callRef;
  await assert.rejects(f.review, hold);
  b.offer = null;
  await assert.rejects(f.review, hold);
});

test('a withdrawal or correction during the final office read invalidates the comparison', async () => {
  for (const change of [h => { h.access = 'withdrawn'; }, h => { h.origins[0].originalCallId = null; }]) {
    const f = await fixture([[10, 'missed']]);
    const pending = f.review();
    change(f.history);
    await assert.rejects(pending, hold);
  }
});

test('keep all 25 connections and simultaneous overshoot separate from work and settlement', async () => {
  const repeat = Array.from({ length: 25 }, (_, i) => [2 + i / 60, 'direct']);
  for (const extra of [0, 1]) {
    const f = await fixture(extra ? [...repeat, repeat.at(-1)] : repeat, 'AlwaysOn');
    const report = await f.review();
    assert.equal(report.inFlightOvershoot, extra);
    assert.equal(report.totals.connectedCalls, 25 + extra);
    assert.equal(report.groups.always_on.newRequests, 1);
    assert.equal(report.groups.always_on.repeats, 24 + extra);
    assert.equal(report.verifiedMissedCalls, 0);
    f.history.connections[24].recordedAt++;
    if (extra) f.history.connections[25].recordedAt++;
    await assert.rejects(f.review, hold);
  }
});

test('all nine choices use observed pickup and keep distinct connection and request counts', async () => {
  for (const [mode, hour, bucket] of [['AfterHoursOnly', 19, 'after_hours'],
    ['NoAnswerOverflowOnly', 10, 'overflow'], [combined, 19, 'after_hours'],
    ['AlwaysOn', 10, 'always_on'], ['CustomHours', 19, 'custom']]) {
    for (const priority of mode === 'NoAnswerOverflowOnly' ? ['unanswered'] : ['first', 'unanswered']) {
      const first = priority === 'first';
      const rows = [[hour, first ? 'direct' : 'busy'], [hour + 1, first ? 'direct' : 'missed']];
      const f = await fixture(rows, mode, undefined, answering(mode, priority, 'either'));
      const r = await f.review();
      assert.equal(r.groups[bucket].connectedCalls, 2);
      assert.equal(r.verifiedMissedCalls, first ? 0 : 2);
      assert.equal(r.firstRequestsOnMissedCalls, first ? 0 : 1);
      assert.equal(r.pickup.first.connectedCalls, first ? 2 : 0);
      assert.equal(r.pickup.busy.newRequests, first ? 0 : 1);
      assert.equal(r.pickup.no_answer.repeats, first ? 0 : 1);
      assert.ok(Object.isFrozen(r.pickup.busy));
    }
  }
});

test('one test cannot combine calls from contradictory signature, rehearsal or approval records', async () => {
  const f = await fixture();
  const [first, second] = f.history.connections;
  first.offer = null;
  assert.equal((await f.review()).totals.connectedCalls, 4);
  for (const [row, field] of [[second.offer.setup, 'signedAt'], [second.offer.setup, 'verifiedAt'],
    [second.offer.setup, 'stagedAt'], [second.offer.route, 'approvedAt'],
    [second.offer.followUp.paths[0], 'testedAt']]) {
    row[field] += 1000;
    await assert.rejects(f.review, hold);
    row[field] -= 1000;
  }
});

test('a changed office rehearsal or a reused assignment cannot prove the first restored call', async () => {
  const f = await fixture();
  const [first, second] = f.history.connections;
  const owner = second.offer.office.owner;
  const original = owner.evidenceRef;
  owner.evidenceRef = ref(6601);
  await assert.rejects(f.review, hold);
  owner.evidenceRef = original;
  const { office } = first.offer;
  for (const id of [office.assignmentRef, office.owner.evidenceRef, office.connection.evidenceRef,
    office.inbox.receiptRef]) {
    f.history.returnCheck.callRef = id;
    await assert.rejects(f.review, hold);
  }
});

test('a resumed route cannot move the original deadline or borrow a matching count', async () => {
  const f = await fixture();
  const row = f.history.connections.at(-1);
  row.offer.route.activeSince = f.office.startAt + 3600000;
  assert.equal((await f.review()).totals.connectedCalls, 4);
  row.offer.limit.startedAt++;
  await assert.rejects(f.review, hold);
  row.offer.limit.startedAt--;
  const prior = row.offer.limit.connections[0];
  for (const [key, value] of Object.entries({ callRef: ref(71), conversationRef: ref(72),
    recordedAt: prior.recordedAt + 1, connectedAt: prior.connectedAt - 1 })) {
    const saved = prior[key];
    prior[key] = value;
    await assert.rejects(f.review, hold);
    prior[key] = saved;
  }
});

test('switchback needs the first subsequent call on the original line and its actual recipient', async () => {
  const f = await fixture();
  const h = f.history;
  assert.equal((await f.review()).returnOutcome, 'answered');
  h.returnCheck.outcome = 'voicemail';
  assert.equal((await f.review()).returnOutcome, 'voicemail');
  const next = h.returnCheck;
  for (const patch of [{ sequence: 2 }, { outcome: 'forwarded' }, { outcome: 'unknown' },
    { source: 'accepted_write' }, { recipientRef: f.plan.numberRef }, { activationRef: ref(11) },
    { lineRef: ref(13) }, { observedAt: f.now + 1 }, { receivedAt: h.restoredAt - 1 }, { receivedAt: h.restoredAt },
    { routeRef: ref(14) }, { signedRef: ref(15) }, { restoredAt: h.restoredAt - 1 },
    { evidenceRevision: 'd'.repeat(40) }, { scope: { ...h.scope, companyId: 'shop-B' } },
    { scope: { ...h.scope, locationId: 'location-B' } },
    { callRef: h.activationRef }, { callRef: h.signedRef }, { callRef: h.lineRef }, { callRef: h.routeRef },
    { callRef: h.originalRouteRef }, { callRef: f.plan.numberRef }, { callRef: f.plan.followUp.voicemailRef },
    { callRef: h.connections[0].callRef }, { callRef: h.connections[0].offer.setup.probes[0].callRef }]) {
    h.returnCheck = { ...next, ...patch };
    await assert.rejects(f.review, hold);
  }
  for (const key of ['scope', 'routeRef', 'signedRef', 'restoredAt', 'evidenceRevision']) {
    h.returnCheck = { ...next };
    delete h.returnCheck[key];
    await assert.rejects(f.review, hold);
  }
  h.returnCheck = next;
  h.originalRouteRef = h.restoredRouteRef = next.recipientRef = ref(71);
  await assert.rejects(f.review, hold);
});

test('recommendations need actual comparable hours, a known outcome and evidence of capacity', async () => {
  const f = await fixture([[10, 'missed']], combined, source => {
    source.adjust({ action: 'office_booking', source: 'customer_crm', appointmentRef: 'verified' });
  });
  const { history: h, office } = f;
  h.capacity = 'available';
  assert.equal((await f.review()).recommendation, 'gather_more_evidence');
  const baseline = { source: 'independent_readback', scope: { ...office.scope }, staffing: 'comparable',
    startAt: office.startAt - 4 * week, endAt: office.endAt - 4 * week, lineRef: office.lineRef,
    scheduleRef: office.scheduleRef, evidenceClass: 'verified_business_records',
    connectedCalls: 3, eligibleRequests: 2, missedRequests: 1 };
  h.baseline = { ...baseline };
  const review = await f.review();
  assert.equal(review.recommendation, 'consider_coverage');
  assert.equal(review.comparison.missedRequests, 1);
  assert.equal(review.revenueForecast, null);
  h.capacity = 'none';
  assert.equal((await f.review()).recommendation, 'keep_current_setup');
  h.capacity = 'available';
  h.baseline.missedRequests = 0;
  assert.equal((await f.review()).recommendation, 'keep_current_setup');
  const summer = 20 * week + 3600000;
  h.baseline = { ...baseline, startAt: office.startAt - summer, endAt: office.endAt - summer };
  assert.equal((await f.review()).recommendation, 'consider_coverage');
  for (const patch of [{ staffing: 'unknown' }, { startAt: baseline.startAt + 1 }, { source: 'estimate' },
    { lineRef: ref(4) }, { scheduleRef: ref(5) }, { evidenceClass: 'unconfirmed' },
    // Last Saturday had a special staffed window. This one did not.
    { startAt: office.startAt - week, endAt: office.endAt - week },
    // Monday starts at the same wall time, but Sunday repeats an hour.
    { startAt: office.startAt - 11 * week - 3600000, endAt: office.endAt - 11 * week - 3600000 },
    // Equal elapsed weeks in summer and winter start at different local hours.
    { startAt: office.startAt - 20 * week, endAt: office.endAt - 20 * week }]) {
    h.baseline = { ...baseline, ...patch };
    const result = await f.review();
    assert.equal(result.comparison, null);
    assert.equal(result.recommendation, 'gather_more_evidence');
  }
  h.baseline = baseline;
  h.connections[0].offer = null;
  assert.equal((await f.review()).recommendation, 'gather_more_evidence');
  h.baseline.scope.locationId = 'other';
  await assert.rejects(f.review, hold);
});

test('a partial count-limited week still needs the same local weekday and sub-minute start', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => [10 + i / 60, 'missed']);
  const f = await fixture(rows);
  const { history, office } = f;
  const summer = 20 * week + 3600000;
  // Tuesday has exactly the same staffing as Monday throughout this short test.
  for (const delta of [0, -86400000, -1]) {
    const offset = summer + delta;
    history.baseline = { source: 'independent_readback', scope: { ...office.scope }, staffing: 'comparable',
      startAt: office.startAt - offset, endAt: office.endAt - offset, lineRef: office.lineRef,
      scheduleRef: office.scheduleRef, evidenceClass: 'verified_business_records',
      connectedCalls: 3, eligibleRequests: 2, missedRequests: 1 };
    assert.equal(Boolean((await f.review()).comparison), delta === 0);
  }
});

test('a quiet week has no implied missed calls or revenue', async () => {
  const r = await (await fixture([])).review();
  assert.equal(r.totals.connectedCalls, 0);
  assert.equal(r.recommendation, 'gather_more_evidence');
  assert.equal(r.revenueForecast, null);
  assert.equal(r.verifiedMissedCalls, 0);
  assert.equal(r.incrementalRevenue, null);
});
