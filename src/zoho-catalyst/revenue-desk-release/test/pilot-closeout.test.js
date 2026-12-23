'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { proposal, ref } = require('./helpers/pilot-coverage');
const { pilotCallbackDue } = require('../lib/pilot-callback-clock');
const { run, drain } = require('./helpers/pilot-closeout');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

test('signed through restored: four conversations, one new request, no booking or bill', async () => {
  const { review, office, f, history } = await drain();
  const report = await review();
  assert.ok(report);
  assert.equal(report.stopReason, 'seven_day_limit_reached');
  assert.equal(history.stoppedAt, f.start + 168 * 3600000);
  assert.equal(report.returnOutcome, 'answered');
  assert.equal(report.totals.connectedCalls, 4);
  assert.equal(report.totals.connectedMs, 180000);
  assert.equal(report.totals.eligibleRequests, 1);
  assert.equal(report.totals.openCallbacks, 1);
  assert.equal(report.totals.existingJobCalls, 1);
  assert.equal(report.totals.repeatCalls, 1);
  assert.equal(report.totals.flaggedCalls, 1);
  assert.equal(report.totals.bookedByOffice + report.totals.verifiedAiBookings, 0);
  assert.equal(office.callbacks[0].ownerId, f.plan.followUp.ownerId);
  assert.equal(office.callbacks[0].backupOwnerId, f.plan.followUp.backupOwnerId);
  assert.equal(office.existingJobs[0].arrivalTime, null);
  assert.equal(report.recommendation, 'gather_more_evidence');
  assert.equal(report.revenueForecast, null);
  assert.equal(report.groups.overflow.existingJobs, 1);
  for (const key of ['liveAuthority', 'deliveryEnabled', 'bookingEnabled', 'billingEnabled']) {
    assert.equal(report[key], false);
  }
  assert.equal(f.runtime.mailAccesses, 0);
  assert.deepEqual(await review(), report);
  assert.equal(f.rows('admission').length, 4);
  assert.equal(f.rows('terminal').length, 4);
  assert.equal(JSON.stringify(report).includes(f.plan.mainRef), false);
});

test('even a zero-call week needs a new return call separate from setup probes and account references', async () => {
  const empty = await run().finish();
  const { history, f } = empty;
  const { checks, line, signed } = f.source.record;
  const original = history.returnCheck.callRef;
  for (const value of [checks.setup.probes[0].callRef, line.readbackRef, signed.reportRef, signed.noticeRef]) {
    history.returnCheck.callRef = value;
    assert.equal(await empty.review(), null);
  }
  history.returnCheck.callRef = original;
  assert.equal((await empty.review()).totals.connectedCalls, 0);
});

test('a quiet week can close only when the last disconnected admission has settled', async () => {
  const empty = await run().finish();
  assert.equal((await empty.review()).totals.connectedCalls, 0);
  const flow = run();
  const sample = await flow.admit(1, 19, 'direct');
  const at = flow.f.clock.value;
  const held = await flow.finish();
  assert.equal(await held.review(), null);
  flow.f.clock.value += 1;
  await flow.settle(sample, null);
  assert.equal(await held.review(), null);
  flow.f.clock.value += 5000;
  const final = await flow.finish();
  assert.equal((await final.review()).totals.connectedCalls, 0);
  assert.ok(Date.parse(flow.f.rows('terminal')[0].RECEIVED_AT) > at);
  final.history.returnCheck.callRef = sample.callRef;
  assert.equal(await final.review(), null);
});

test('an empty admission page needs an independent match, including unresolved calls with no media', async () => {
  const flow = run();
  await flow.admit(1, 19, 'direct');
  const result = await flow.finish();
  const { options } = result.readers;
  const store = { queryBounded: async () => [] };
  assert.equal(result.closure.admissionRefs.length, 1);
  assert.equal(await result.review({ options: { ...options, store } }), null);

  const ready = await drain();
  ready.closure.admissionRefs.reverse();
  assert.ok(await ready.review());
  ready.closure.admissionRefs[0] = ready.closure.admissionRefs[1];
  assert.equal(await ready.review(), null);
  ready.closure.admissionRefs[0] = ref(111);
  assert.equal(await ready.review(), null);
});

test('a counted call may settle after Stop and the next call must reach the actual restored destination', async () => {
  const flow = run(proposal('AlwaysOn'));
  for (let i = 0; i < 24; i++) {
    await flow.settle(await flow.admit(i, 1 + i / 60, 'direct'), 'likely_spam');
  }
  const [one, two] = await Promise.all([flow.admit(24, 2, 'direct'), flow.admit(25, 2, 'direct')]);
  await flow.settle(one, 'likely_spam');
  const at = flow.f.clock.value;
  flow.f.clock.value++;
  await flow.settle(two, 'likely_spam');
  const next = flow.f.arrival(26, 2.1, 'direct');
  assert.equal((await flow.f.host()(next.callRef)).status, 'hold');
  const { review, history, closure } = await flow.finish();
  const report = await review();
  assert.ok(report);
  assert.equal(history.stoppedAt, at);
  assert.equal(report.stopReason, 'call_limit_reached');
  assert.equal(report.totals.connectedCalls, 26);
  assert.equal(report.totals.flaggedCalls, 26);
  assert.equal(report.inFlightOvershoot, 1);
  assert.equal(report.recommendation, 'gather_more_evidence');
  closure.restoration = 'pending';
  assert.equal(await review(), null);
  closure.restoration = 'verified';
  history.returnCheck.recipientRef = flow.f.plan.numberRef;
  assert.equal(await review(), null);
  history.returnCheck.recipientRef = history.originalRouteRef;
  history.returnCheck.outcome = 'voicemail';
  assert.equal((await review()).returnOutcome, 'voicemail');
});

test('an earlier customer Stop closes admission while a prior call finishes and never implies conversion', async () => {
  const flow = run();
  const call = await flow.admit(1, 19, 'direct');
  await flow.settle(call, 'service_request');
  const { f } = flow;
  f.held.at = f.clock.value + 1000;
  f.deployment.stoppedAt = new Date(f.held.at).toISOString();
  assert.equal((await f.host()(f.arrival(2, 20, 'direct').callRef)).status, 'hold');
  const { review, history, closure } = await flow.finish();
  const result = await review();
  assert.equal(result.stopReason, 'client_requested_stop');
  assert.equal(result.recommendation, 'gather_more_evidence');
  assert.equal(result.totals.connectedCalls, 1);
  assert.ok(history.stoppedAt < Date.parse(f.rows('terminal')[0].RECEIVED_AT));
  assert.equal(result.billingEnabled, false);
  closure.manualStop.at--;
  assert.equal(await review(), null);
  closure.manualStop = null;
  assert.equal(await review(), null);
});

test('an office correction and restored spam decision preserve the original calls and overrule the old review', async () => {
  const flow = run();
  await flow.settle(await flow.admit(1, 91, 'direct'), 'service_request');
  await flow.settle(await flow.admit(2, 92, 'direct'), 'service_request');
  await flow.settle(await flow.admit(3, 106, 'missed'), 'existing_job');
  await flow.settle(await flow.admit(4, 115, 'direct'), 'likely_spam');
  const first = await flow.finish();
  const before = await first.review();
  const desk = flow.desk;
  desk.adjust({ action: 'correct_contact', requestId: ref(70), contactRef: ref(83) });
  const saved = flow.f.clock.value;
  const dueAt = pilotCallbackDue(flow.f.plan, saved, saved + 86400000);
  desk.adjust({ action: 'reclassify', category: 'service_request', callId: 'call-3',
    details: desk.call('call-3', 'service_request', { requestId: 'restored', issueRef: 'different-issue', dueAt }).details });
  assert.equal(await first.review(), null);
  const corrected = await flow.finish();
  const result = await corrected.review();
  assert.equal(result.totals.connectedMs, before.totals.connectedMs);
  assert.equal(result.totals.connectedCalls, 4);
  assert.equal(result.totals.eligibleRequests, 2);
  assert.equal(result.totals.flaggedCalls, 0);
  const old = corrected.office.requests.find(r => r.requestId === ref(70));
  assert.equal(old.contactRef, ref(83));
  assert.deepEqual(old.callIds, ['call-0', 'call-1']);
  assert.deepEqual(old.history.map(event => event.action), ['service_request', 'service_request', 'correct_contact']);
  assert.deepEqual(corrected.office.calls[3].history.map(row => row.action), ['likely_spam', 'service_request']);
  assert.equal(JSON.stringify(result).includes(ref(83)), false);
});

test('a changed audience, stop, rehearsal, physical owner or terminal cannot release stale results', async () => {
  for (const change of [
    a => { a.audience.reportRef = ref(88); }, a => { a.audience.access = 'revoked'; },
    a => { a.audience.officeVersion = ref(31); }, a => { a.history.signedRef = ref(48); },
    a => { a.closure.manualStop = { source: 'independent_stop_readback', scope: a.f.plan.scope,
      deploymentId: a.f.deployment.deploymentId, activationRef: a.history.activationRef,
      at: a.history.stoppedAt - 1, reason: 'sylvara_stopped' }; },
    a => { a.history.activationRef = ref(60); }, a => { a.history.connections[0].admittedAt--; },
    a => { a.history.connections[0].offer.setup.stagedAt++; },
    a => { a.history.connections[0].offer.call.receivedAt++; },
    a => { a.f.deployment.countedCallKeys.pop(); },
    a => { a.f.deployment.row.ROWID = '2'; }, a => { a.f.deployment.stoppedAt = null; },
    a => { a.f.rows('admission')[0].ROWID = '987'; },
    a => { a.f.rows('connection')[0].STATUS = 'Unknown'; },
    a => { a.f.rows('terminal')[0].EVENT_DATA_JSON = '{}'; },
    a => { a.f.rows('terminal')[0].STATUS = 'Unconfirmed'; },
  ]) {
    const sample = await drain();
    change(sample);
    assert.equal(await sample.review(), null);
  }
});

test('audience revocation, an office edit or late evidence during the read holds only that company', async () => {
  const other = proposal();
  other.scope.companyId = 'shop-B';
  other.scope.locationId = 'location-B';
  other.mainRef = ref(85);
  const [one, two] = await Promise.all([drain(), drain(other)]);
  const verified = await two.review();
  assert.ok(verified);
  assert.equal(await one.review({ readClosure: two.readers.readClosure }), null);
  assert.equal(await one.review({ readAudience: two.readers.readAudience }), null);
  assert.equal(await one.review({ options: two.readers.options }), null);
  assert.equal(await one.review({ readClosure: async () => {
    one.audience.permissionRef = ref(88);
    return one.readers.readClosure();
  } }), null);
  let count = 0;
  assert.equal(await one.review({ readClosure: async () => {
    if (++count === 2) one.history.settledAt++;
    return one.readers.readClosure();
  } }), null);
  count = 0;
  assert.equal(await one.review({ readClosure: async () => {
    if (++count === 2) one.desk.adjust({ action: 'correct_contact', requestId: ref(70), contactRef: ref(84) });
    return one.readers.readClosure();
  } }), null);
  assert.deepEqual(await two.review(), verified);
});
