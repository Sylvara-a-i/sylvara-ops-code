'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { proposal, ref } = require('./helpers/pilot-coverage');
const { pilotCallbackDue } = require('../lib/pilot-callback-clock');
const { run, drain } = require('./helpers/pilot-closeout');
const { reviewPilotQueue } = require('../lib/pilot-closeout');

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
  assert.deepEqual(report.handoffs, { requests: 2, queueDelayed: 0, queueUnknown: 0, inboxFailed: 0, inboxUnknown: 0 });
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
  const { checks, line, signed, intake } = f.source.record;
  const original = history.returnCheck.callRef;
  for (const value of [checks.setup.probes[0].callRef, line.readbackRef, signed.reportRef, signed.noticeRef,
    checks.office.assignmentRef, checks.office.requestRef, checks.office.backup.evidenceRef,
    checks.office.owner.evidenceRef, checks.office.inbox.receiptRef,
    intake.permission.operatorRef, intake.creation.signerRef, intake.creation.signatureRef,
    intake.creation.entryRef, history.officeVersion, empty.readers.options.scope]) {
    history.returnCheck.callRef = value;
    assert.equal(await empty.review(), null);
  }
  history.returnCheck.callRef = original;
  assert.equal((await empty.review()).totals.connectedCalls, 0);
});

test('an overlapping line, activation and recipient cannot transfer a return call between signed routes', async () => {
  const a = await run().finish();
  const input = proposal('AlwaysOn');
  input.scope.companyId = 'shop-B';
  input.scope.locationId = 'location-B';
  input.journeyRef = ref(910);
  input.dealRef = ref(911);
  input.setupRevision = ref(912);
  const b = await run(input).finish();
  b.history.returnCheck.callRef = ref(913);
  b.history.returnCheck.outcome = 'voicemail';
  assert.equal((await a.review()).returnOutcome, 'answered');
  assert.equal((await b.review()).returnOutcome, 'voicemail');
  assert.notEqual(a.history.routeRef, b.history.routeRef);
  for (const key of ['lineRef', 'activationRef', 'recipientRef']) {
    assert.equal(a.history.returnCheck[key], b.history.returnCheck[key]);
  }
  const own = a.history.returnCheck;
  a.history.returnCheck = structuredClone(b.history.returnCheck);
  assert.equal(await a.review(), null);
  a.history.returnCheck = own;
  a.history.evidenceRevision = own.evidenceRevision = 'd'.repeat(40);
  assert.equal(await a.review(), null);
});

test('the return call must be distinct from the office record it is intended to follow', async () => {
  const { history, office, review } = await drain();
  const request = office.callbacks[0];
  for (const value of [request.requestId, request.contactRef, request.sourceRevision]) {
    history.returnCheck.callRef = value;
    assert.equal(await review(), null);
  }
});

test('the restored call cannot reuse audience permission or a connected or disconnected admission', async () => {
  const flow = run();
  const connected = await flow.admit(1, 19, 'direct');
  await flow.settle(connected, 'likely_spam');
  const dropped = await flow.admit(2, 20, 'direct');
  await flow.settle(dropped, null);
  const { history, audience, review } = await flow.finish();
  const original = history.returnCheck.callRef;
  const checkAlias = async (value, name) => {
    history.returnCheck.callRef = value;
    assert.equal(await review(), null, name);
  };
  await checkAlias(audience.permissionRef, 'audience permission');
  for (const { entry } of [connected, dropped]) {
    for (const key of ['admissionRef', 'consentRef', 'sessionRef', 'legRef', 'permissionRef', 'observedRef']) {
      await checkAlias(entry.admission[key], key);
    }
    await checkAlias(entry.admissionDigest, 'admission digest');
  }
  for (const row of flow.f.rows('terminal')) {
    await checkAlias(JSON.parse(row.EVENT_DATA_JSON).admissionSeal, 'reservation seal');
  }
  for (const kind of ['admission', 'connection', 'terminal']) {
    for (const row of flow.f.rows(kind)) {
      for (const key of ['EVENT_KEY', 'CORRELATION_ID', 'PAYLOAD_FINGERPRINT']) {
        await checkAlias(row[key], kind + ' ' + key);
      }
    }
  }
  // The same authorized access may have covered both original calls.
  assert.equal(connected.entry.admission.permissionRef, dropped.entry.admission.permissionRef);
  history.returnCheck.callRef = original;
  assert.equal((await review()).totals.connectedCalls, 1);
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
  const restored = desk.adjust({ action: 'reclassify', category: 'service_request', callId: 'call-3',
    details: desk.call('call-3', 'service_request', { requestId: 'restored', issueRef: 'different-issue', dueAt }).details });
  assert.equal(await first.review(), null);
  assert.equal(await (await flow.finish()).review(), null);
  flow.recordHandoff('call-3', restored.evidenceId, 'restored', saved, saved + 86400000, dueAt);
  flow.f.clock.value += 5;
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

test('flag the original office task immediately during a staffed test and keep the private alert separate', async () => {
  const flow = run();
  const { f, desk, handoffs } = flow;
  const { plan, readers: { activation, options: { now } } } = f;
  await flow.settle(await flow.admit(1, 106, 'missed'), 'service_request');
  f.clock.value += 60000;
  const office = await desk.snapshot();
  assert.equal(f.deployment.stoppedAt, null);
  const permission = { source: 'independent_readback', scope: plan.scope, access: 'approved',
    signedRef: activation.signedRef, activationRef: activation.binding.activationRef, permissionRef: ref(950),
    handoffs, periodId: office.periodId, officeVersion: office.version };
  const fresh = async () => structuredClone({ ...permission, observedAt: now(), validUntil: now() + 5000 });
  const review = (readAssignments = fresh, view = office) =>
    reviewPilotQueue(view, { plan, activation, readAssignments, now });
  const first = await review();
  assert.equal(first.handoffs.requests, 1);
  assert.deepEqual(first.attention, []);
  assert.equal(first.deliveryEnabled, false);
  const [row] = handoffs;
  row.visibleAt = null;
  row.inbox.outcome = 'failed';
  const pending = await review();
  const { requestId, ownerId, backupOwnerId, dueAt } = office.callbacks[0];
  assert.deepEqual(pending.attention, [{ requestId, ownerId, backupOwnerId, dueAt, flags: ['queueUnknown', 'inboxFailed'] }]);
  assert.equal(pending.liveAuthority, false);
  assert.equal(JSON.stringify(pending).includes(plan.followUp.inboxRef), false);
  assert.equal(await review(fresh, { ...office }), null);
  for (const change of [{ access: 'withdrawn' }, { officeVersion: ref(958) }, { activationRef: ref(959) },
    { scope: { ...plan.scope, locationId: 'other' } }, { handoffs: [] }, { validUntil: now() }]) {
    let reads = 0;
    assert.equal(await review(async () => ({ ...await fresh(), ...(reads++ ? change : {}) })), null);
    assert.equal(reads, 2);
  }
  assert.equal(await review(async () => { throw new Error('offline'); }), null);
  assert.equal(await review(async () => ({ ...await fresh(), permissionRef: plan.followUp.inboxRef })), null);
  // A late network reply cannot make a future receipt true at observation.
  row.visibleAt = now() + 1;
  assert.equal(await review(async () => {
    const result = await fresh();
    f.clock.value += 5;
    return result;
  }), null);
  row.visibleAt = null;
  desk.source.calls[0].details.dueAt++;
  assert.equal(await review(), null);
  desk.source.calls[0].details.dueAt--;
  assert.ok(await review());
  let refreshed = 0;
  assert.equal(await review(async () => {
    if (++refreshed === 2) desk.adjust({ action: 'correct_contact', requestId, contactRef: ref(84) });
    return fresh();
  }), null);
  assert.equal(refreshed, 2);
  assert.equal(f.deployment.stoppedAt, null);
  assert.equal(f.runtime.mailAccesses, 0);
});

test('a valid office view cannot change the signed owner, backup or original due time', async () => {
  for (const change of ['ownerId', 'backupOwnerId', 'tomorrow', 'earlier']) {
    const flow = run();
    await flow.settle(await flow.admit(1, 106, 'missed'), 'service_request');
    const details = flow.desk.source.calls[0].details;
    if (change === 'tomorrow') details.dueAt += 86400000;
    else if (change === 'earlier') details.dueAt--;
    else details[change] = 'different-person';
    const { office, review } = await flow.finish();
    assert.equal(office.callbacks.length, 1);
    assert.equal(await review(), null);
  }
});

test('a repeat retains one assigned request and only the approved pair can exchange responsibility', async () => {
  for (const approved of [true, false]) {
    const flow = run();
    await flow.settle(await flow.admit(1, 91, 'direct'), 'service_request');
    await flow.settle(await flow.admit(2, 92, 'direct'), 'service_request');
    const { ownerId, backupOwnerId, dueAt } = flow.desk.source.calls[0].details;
    flow.f.clock.value += 60000;
    flow.desk.adjust({ action: 'assign', ownerId: approved ? backupOwnerId : 'unapproved',
      backupOwnerId: ownerId, dueAt: dueAt - 1 });
    const { office, review } = await flow.finish();
    assert.equal(office.callbacks.length, 1);
    const summary = await review();
    if (approved) assert.equal(summary.handoffs.requests, 1);
    else assert.equal(summary, null);
  }
});

test('first save, request and private alert need separate matching evidence from this activation', async () => {
  const { closure, review } = await drain();
  const original = structuredClone(closure.handoffs);
  for (const change of [
    rows => { rows.pop(); }, rows => { rows[0] = { ...rows[1] }; },
    ([a]) => { a.ownerId = 'another'; }, ([a]) => { a.firstSavedAt = 1; },
    ([a]) => { a.dueAt++; }, ([a]) => { a.routeRef = ref(806); },
    ([a]) => { a.activationRef = ref(809); }, ([a]) => { a.sourceEvidenceId = 'another'; },
    ([a]) => { a.callId = 'call-1'; }, ([a]) => { a.visibleAt--; },
    ([a]) => { a.inbox.at = a.firstSavedAt; }, ([a]) => { a.inbox.inboxRef = ref(808); },
    ([a]) => { a.inbox.saveVerifiedAt--; }, ([a]) => { a.inbox.submittedAt--; },
    ([a]) => { a.inbox.submittedAt = a.inbox.at + 1; },
    ([a, b]) => { a.inbox.receiptRef = b.inbox.receiptRef; },
    ([a, b]) => { b.assignmentRef = a.assignmentRef; },
    ([a]) => { a.inbox.receiptRef = a.inbox.inboxRef; },
    ([a]) => { a.assignmentRef = a.activationRef; },
    ([a]) => { a.assignmentRef = closure.history.returnCheck.callRef; },
    ([a]) => { a.inbox.receiptRef = closure.history.connections[0].callRef; },
  ]) {
    closure.handoffs = structuredClone(original);
    change(closure.handoffs);
    assert.equal(await review(), null);
  }
  closure.handoffs = original;
  assert.ok(await review());
});

test('returning to the signed pair cannot hide an earlier unapproved assignment or claim', async () => {
  for (const change of ['original', 'temporary', 'claimed', 'later_repeat']) {
    const flow = run();
    await flow.settle(await flow.admit(1, 106, 'missed'), 'service_request');
    const details = flow.desk.source.calls[0].details;
    const { ownerId, backupOwnerId, dueAt } = details;
    if (change === 'original') details.backupOwnerId = 'other';
    else if (change === 'later_repeat') {
      await flow.settle(await flow.admit(2, 106.5, 'missed'), 'service_request');
      flow.desk.source.calls[1].details.dueAt++;
    } else {
      flow.f.clock.value += 60000;
      flow.desk.adjust({ action: 'assign', ownerId, backupOwnerId: 'other', dueAt });
      if (change === 'claimed') flow.desk.adjust({ action: 'claim', actorId: 'other' });
    }
    flow.f.clock.value += 60000;
    flow.desk.adjust({ action: 'assign', ownerId, backupOwnerId, dueAt });
    const { office, review } = await flow.finish();
    assert.equal(office.callbacks[0].backupOwnerId, backupOwnerId);
    assert.equal(office.callbacks[0].dueAt, dueAt);
    assert.equal(await review(), null);
  }
});

test('a shifted save and deadline cannot disguise a missed daytime handoff', async () => {
  const flow = run();
  await flow.settle(await flow.admit(1, 106, 'missed'), 'service_request');
  const later = 2 * 3600000;
  flow.desk.source.calls[0].details.dueAt += later;
  const { closure, review } = await flow.finish();
  const [row] = closure.handoffs;
  for (const key of ['firstSavedAt', 'visibleAt', 'dueAt']) row[key] += later;
  for (const key of ['saveVerifiedAt', 'submittedAt', 'at']) row.inbox[key] += later;
  assert.equal(await review(), null);
});

test('Friday overflow needs same-shift receipt even if staffed minutes extend across the weekend', async () => {
  const flow = run();
  await flow.settle(await flow.admit(1, 113 - 2 / 60, 'missed'), 'service_request');
  const { closure, review } = await flow.finish();
  const [row] = closure.handoffs;
  const closing = flow.f.start + 113 * 3600000;
  assert.ok(row.firstSavedAt < closing && row.dueAt > closing);
  row.visibleAt = closing - 1;
  assert.equal((await review()).handoffs.queueDelayed, 0);
  row.visibleAt = closing;
  row.inbox.outcome = 'failed';
  const late = await review();
  assert.equal(late.handoffs.queueDelayed, 1);
  assert.equal(late.handoffs.inboxFailed, 1);
  assert.equal(late.recommendation, 'gather_more_evidence');
  assert.equal(late.totals.openCallbacks, 1);
  assert.equal(late.deliveryEnabled, false);
  row.visibleAt = null;
  row.inbox = null;
  const missing = await review();
  assert.equal(missing.handoffs.queueUnknown, 1);
  assert.equal(missing.handoffs.inboxUnknown, 1);
  assert.equal(JSON.stringify(missing).includes(row.assignmentRef), false);
});

test('the same office evidence supports one direct alternative without a second destination', async () => {
  for (const fallback of ['human', 'voicemail']) {
    const input = proposal();
    input.followUp.fallback = fallback;
    input.followUp[fallback === 'human' ? 'voicemailRef' : 'humanRef'] = null;
    const { review } = await drain(input);
    assert.equal((await review()).handoffs.requests, 2);
  }
});

test('a shop with no private inbox cannot report an alert and a changed receipt holds review', async () => {
  const input = proposal();
  input.followUp.inboxRef = null;
  const { review, closure, readers } = await drain(input);
  assert.equal((await review()).handoffs.inboxUnknown, 0);
  const [row] = closure.handoffs;
  row.inbox = { inboxRef: ref(780), receiptRef: ref(781), outcome: 'delivered', saveVerifiedAt: row.firstSavedAt,
    submittedAt: row.firstSavedAt + 1, at: row.firstSavedAt + 2 };
  assert.equal(await review(), null);
  row.inbox = null;
  let count = 0;
  const readClosure = async (...args) => {
    if (++count === 2) row.visibleAt = null;
    return readers.readClosure(...args);
  };
  assert.equal(await review({ readClosure }), null);
  assert.equal(count, 2);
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
