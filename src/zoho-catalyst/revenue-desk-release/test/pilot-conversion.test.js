'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { reviewPilotConversion } = require('../lib/pilot-closeout');
const { launchFixture } = require('./helpers/launch-agreement');
const { drain } = require('./helpers/pilot-closeout');
const { ref } = require('./helpers/pilot-coverage');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

async function conversion() {
  const closed = await drain();
  const { office, readers, history } = closed;
  const { plan, activation, options } = readers;
  const owner = { ...launchFixture().scope, clientId: plan.scope.companyId, locationKey: plan.scope.locationId };
  const meeting = { source: 'independent_readback', access: 'approved', owner: { ...owner },
    status: 'attended', evidenceKey: ref(915), reviewedAtMs: options.now(),
    journeyRef: plan.journeyRef, dealRef: plan.dealRef, signedRef: activation.signedRef,
    reportRef: activation.reportRef, activationRef: activation.binding.activationRef,
    periodId: office.periodId, officeVersion: office.version };
  const read = () => structuredClone({ ...meeting, observedAt: options.now(), validUntil: options.now() + 5000 });
  const verify = (reader = read, scope = owner) => reviewPilotConversion(office, readers, scope, reader);
  return { closed, history, meeting, read, verify, owner };
}

test('a restored drain test can supply the attended review, never the paid acceptance', async t => {
  const { closed, meeting, history, verify, owner } = await conversion();
  const report = await closed.review();
  assert.equal(report.totals.openCallbacks, 1);
  assert.equal(Object.hasOwn(report, 'reviewedTest'), false);
  const result = await verify();
  assert.ok(result && Object.isFrozen(result.reviewedTest));
  for (const key of ['billingEnabled', 'liveAuthority', 'deliveryEnabled', 'bookingEnabled']) {
    assert.equal(result[key], false);
  }
  const { reviewedTest } = result;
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

test('a prepared report or stale, unrelated, early or disputed meeting cannot support conversion', async () => {
  const { closed, history, meeting, read, verify, owner } = await conversion();
  for (const change of [
    { status: 'scheduled' }, { access: 'withdrawn' }, { evidenceKey: history.returnCheck.callRef },
    { evidenceKey: meeting.signedRef }, { evidenceKey: closed.audience.permissionRef },
    { journeyRef: ref(913) }, { dealRef: ref(913) }, { activationRef: ref(913) }, { reportRef: ref(913) },
    { officeVersion: 'stale' }, { periodId: 'other' }, { owner: { ...owner, crmDealId: 'other' } },
    { reviewedAtMs: history.settledAt - 1 }, { reviewedAtMs: history.observedAt + 1 },
    { validUntil: history.observedAt }, { observedAt: history.observedAt - 1 }, { extra: true },
  ]) assert.equal(await verify(() => ({ ...read(), ...change })), null);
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
