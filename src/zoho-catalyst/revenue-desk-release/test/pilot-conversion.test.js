'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { pilotCloseoutReference, reviewPilotCloseout, reviewPilotConversion } = require('../lib/pilot-closeout');
const { launchFixture } = require('./helpers/launch-agreement');
const { drain, run } = require('./helpers/pilot-closeout');
const { ref } = require('./helpers/pilot-coverage');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

async function conversion(closed) {
  closed ??= await drain();
  const { office, readers, history } = closed;
  const { plan, activation, options } = readers;
  const owner = { ...launchFixture().scope, clientId: plan.scope.companyId, locationKey: plan.scope.locationId };
  const report = await closed.review();
  const closeoutRef = pilotCloseoutReference(report);
  assert.match(closeoutRef, /^[a-f0-9]{64}$/);
  const meeting = { source: 'independent_readback', access: 'approved', owner: { ...owner },
    status: 'attended', evidenceKey: ref(915), reviewedAtMs: options.now(), closeoutRef,
    journeyRef: plan.journeyRef, dealRef: plan.dealRef, signedRef: activation.signedRef,
    reportRef: activation.reportRef, activationRef: activation.binding.activationRef,
    periodId: office.periodId, officeVersion: office.version };
  const read = () => structuredClone({ ...meeting, observedAt: options.now(), validUntil: options.now() + 5000 });
  const verify = (reader = read, scope = owner) => reviewPilotConversion(office, readers, scope, reader);
  return { closed, history, meeting, read, verify, owner, report };
}

test('a restored drain test can supply the attended review, never the paid acceptance', async t => {
  const { closed, meeting, history, verify, owner, report } = await conversion();
  assert.equal(report.totals.openCallbacks, 1);
  assert.equal(Object.hasOwn(report, 'reviewedTest'), false);
  assert.equal(Object.hasOwn(report, 'closeoutRef'), false);
  assert.equal(JSON.stringify(report).includes(meeting.closeoutRef), false);
  assert.equal(pilotCloseoutReference(structuredClone(report)), null);
  assert.equal(pilotCloseoutReference(null), null);
  const result = await verify();
  assert.ok(result && Object.isFrozen(result.reviewedTest));
  for (const key of ['billingEnabled', 'liveAuthority', 'deliveryEnabled', 'bookingEnabled']) {
    assert.equal(result[key], false);
  }
  const { reviewedTest } = result;
  assert.equal(reviewedTest.closeoutRef, meeting.closeoutRef);
  assert.equal(pilotCloseoutReference(result), null);
  assert.equal(reviewedTest.evidenceKey, meeting.evidenceKey);
  assert.equal(reviewedTest.completedAtMs, history.stoppedAt);
  assert.equal(reviewedTest.verifiedAtMs, Math.max(history.settledAt, history.returnCheck.observedAt));
  assert.deepEqual((await verify()).reviewedTest, reviewedTest);

  const firstPeriod = { startMs: Date.UTC(2027, 1, 1), endMs: Date.UTC(2027, 2, 1) };
  const f = launchFixture({ scope: owner, firstPeriod, entryKind: 'reviewed_free_test' });
  const { batch, acceptance, setup, policy } = f;
  const { snapshot } = batch;
  snapshot.reviewedTest = reviewedTest;
  const { evidenceKey, completedAtMs, reviewedAtMs } = reviewedTest;
  Object.assign(snapshot.entry, { evidenceKey, completedAtMs, reviewedAtMs });
  snapshot.service.entryEvidenceKey = acceptance.entryEvidenceKey = evidenceKey;
  Object.assign(snapshot.crm.deal, { Test_End_At: new Date(completedAtMs).toISOString(),
    Results_Review_At: new Date(reviewedAtMs).toISOString() });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const agreement = createLaunchAgreementReview({ db, scope: owner, ...policy });
  assert.equal(agreement.accept(batch, null, setup).status, 'reconciliation_required');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const saved = agreement.accept(batch, acceptance, setup);
  assert.equal(saved.status, 'verified');
  assert.equal(saved.billingAuthority, false);
  assert.equal(saved.paidExecutionEligible, false);
  assert.equal(agreement.accept(batch, acceptance, setup).duplicate, true);
  assert.equal(closed.f.runtime.mailAccesses, 0);
});

test('an office edit during the final audience check invalidates the report and attendance', async () => {
  for (const operation of ['report', 'conversion']) {
    const { closed, verify } = await conversion();
    const { readAudience } = closed.readers;
    let reads = 0;
    closed.readers.readAudience = async () => {
      if (++reads === 2) closed.desk.adjust({ action: 'correct_contact', requestId: ref(70), contactRef: ref(84) });
      return readAudience();
    };
    assert.equal(await (operation === 'report' ? closed.review() : verify()), null, operation);
    assert.equal(reads, 2);
  }
});

test('attendance cannot move to a different return call, first queue or inbox receipt', async () => {
  const { closed, history, verify } = await conversion();
  const first = closed.closure.handoffs[0];
  assert.ok(await verify());
  for (const [row, patch] of [
    [history.returnCheck, { outcome: 'voicemail' }], [history.returnCheck, { callRef: ref(927) }],
    [history.returnCheck, { receivedAt: history.returnCheck.receivedAt + 1 }],
    [first, { visibleAt: null }], [first, { assignmentRef: ref(928) }],
    [first.inbox, { receiptRef: ref(929) }], [first.inbox, { outcome: 'failed' }],
  ]) {
    const original = { ...row };
    Object.assign(row, patch);
    assert.ok(await closed.review());
    assert.equal(await verify(), null);
    Object.assign(row, original);
  }
  assert.ok(await verify());
});

test('matching totals cannot hide a failed delivery moved to another request', async () => {
  const closed = await drain();
  const [first, second] = closed.closure.handoffs;
  first.inbox.outcome = 'failed';
  const { report, meeting, verify } = await conversion(closed);
  assert.ok(await verify());
  first.inbox.outcome = 'delivered';
  second.inbox.outcome = 'failed';
  const amended = await closed.review();
  assert.deepEqual(amended, report);
  assert.notEqual(pilotCloseoutReference(amended), meeting.closeoutRef);
  assert.equal(await verify(), null);
});

test('fresh reads in a different order preserve the private version without coaching the meeting reader', async () => {
  const { closed, history, meeting, verify, owner, read } = await conversion();
  const first = await verify();
  closed.f.clock.value += 100;
  const { readers, closure } = closed;
  const office = await closed.desk.snapshot();
  history.observedAt = closed.f.clock.value;
  history.validUntil += 100;
  closure.handoffs.reverse();
  closure.admissionRefs.reverse();
  history.returnCheck = Object.fromEntries(Object.entries(history.returnCheck).reverse());
  const report = await reviewPilotCloseout(office, readers);
  assert.equal(pilotCloseoutReference(report), meeting.closeoutRef);
  const lookups = [];
  const second = await reviewPilotConversion(office, readers, owner, lookup => {
    lookups.push(lookup);
    return read();
  });
  assert.deepEqual(second, first);
  assert.equal(lookups.length, 2);
  for (const lookup of lookups) {
    assert.deepEqual(lookup, { binding: readers.activation.binding, periodId: office.periodId });
    assert.equal(JSON.stringify(lookup).includes(meeting.closeoutRef), false);
  }
});

test('an alert, queue confirmation or correction after attendance requires a later review', async () => {
  for (const change of ['inbox', 'queue', 'correction']) {
    const flow = run();
    await flow.settle(await flow.admit(1, 19, 'direct'), 'service_request');
    const { f, desk } = flow;
    f.held.at = f.clock.value + 1000;
    await flow.finish();
    const at = f.clock.value;
    if (change === 'correction') desk.adjust({ action: 'correct_contact', requestId: ref(70), contactRef: ref(83) });
    else if (change === 'inbox') flow.handoffs[0].inbox.at = at;
    else flow.handoffs[0].visibleAt = at;
    const { closed, meeting, verify } = await conversion(await flow.finish());
    assert.ok(closed.closure.handoffs[0].dueAt > at);
    assert.ok(closed.history.settledAt < at);
    meeting.reviewedAtMs = at - 1;
    assert.equal(await verify(), null, change);
    meeting.reviewedAtMs = at;
    assert.equal((await verify()).reviewedTest.verifiedAtMs, at);
  }
});

test('a prepared report or stale, unrelated, early or disputed meeting cannot support conversion', async () => {
  const { closed, history, meeting, read, verify, owner } = await conversion();
  for (const change of [
    { status: 'scheduled' }, { access: 'withdrawn' }, { evidenceKey: history.returnCheck.callRef },
    { closeoutRef: ref(916) }, { closeoutRef: null }, { evidenceKey: meeting.closeoutRef },
    { evidenceKey: closed.office.version }, { evidenceKey: closed.readers.options.scope },
    { evidenceKey: closed.f.rows('terminal')[0].EVENT_KEY },
    { evidenceKey: meeting.signedRef }, { evidenceKey: closed.audience.permissionRef },
    { journeyRef: ref(913) }, { dealRef: ref(913) }, { activationRef: ref(913) }, { reportRef: ref(913) },
    { officeVersion: 'stale' }, { periodId: 'other' }, { owner: { ...owner, crmDealId: 'other' } },
    { reviewedAtMs: history.settledAt - 1 }, { reviewedAtMs: history.observedAt + 1 },
    { validUntil: history.observedAt }, { observedAt: history.observedAt - 1 }, { extra: true },
  ]) assert.equal(await verify(() => ({ ...read(), ...change })), null);
  const legacy = read();
  delete legacy.closeoutRef;
  assert.equal(await verify(() => legacy), null);
  for (const field of ['clientId', 'locationKey']) {
    const other = { ...owner, [field]: 'other' };
    assert.equal(await verify(() => ({ ...read(), owner: other }), other), null);
  }
  assert.equal(await verify(closed.readers.readClosure), null);
  let reads = 0;
  assert.equal(await verify(() => ({ ...read(), evidenceKey: ref(920 + reads++) })), null);
  assert.equal(reads, 2);
  assert.ok(await verify());
  closed.closure.restoration = 'pending';
  assert.equal(await verify(), null);
  closed.closure.restoration = 'verified';
  history.returnCheck.recipientRef = ref(914);
  assert.equal(await verify(), null);
});
