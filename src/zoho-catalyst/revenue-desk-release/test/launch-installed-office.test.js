'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { unlinkSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createLaunchCatchHandoff, intakeDigest,
  launchOperationKey } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { openLaunchStore } = require('../../revenue-desk-call-runtime/paid-agent-acceptance/helpers/launch-store.cjs');
const { locationFixture } = require('./helpers/launch-setup');
const { appointmentFixture } = require('./helpers/launch-appointment');
const { THURSDAY } = require('./helpers/office-follow-through');

// Both locations receive the same fictional intake and local request ID.
const keySecret = randomBytes(32).toString('hex');
const logicalRequestId = 'same-request';
const intake = { callbackNumber: '+12025550143', issue: 'Fixture drain', serviceAddress: 'Fixture street' };

async function installed(companyId, officeOnly = false, staffed = false) {
  let at = THURSDAY + (staffed ? -600000 : 60000);
  const now = () => at;
  const f = locationFixture({ companyId, now, coverageMode: staffed ? 'AlwaysOn' : 'AfterHoursOnly' });
  if (officeOnly) {
    assert.equal((await f.choose(2)).view.message, 'saved');
    f.accept();
    at += 120000;
  }
  const setup = await f.verify();
  const { binding } = f.site;
  const operationKey = launchOperationKey(keySecret, binding, logicalRequestId);
  const payloadDigest = intakeDigest(keySecret, intake);
  const request = { binding, operationKey, payloadDigest, intake };
  const origin = officeOnly ? 'reviewed_free_test' : 'direct_paid';
  const { locationId } = f.site;
  const pair = appointmentFixture({ binding, locationId, origin, logicalRequestId, coverage: setup.coverage,
    nowMs: at, connectedAtMs: at - 10000 });
  const { termsVersion, paidAcceptanceId, entryEvidenceKey, paidOwner } = pair.config;
  const { callId } = pair.review;
  const { callRef } = pair.admission.evidence;
  const call = { callId, callRef, connectedAtMs: pair.admission.admittedAtMs, endedAtMs: null,
    state: 'active', competingEffect: 'none' };
  pair.close();
  const { activationReference, revision: { ruleVersion } } = setup;
  const key = { binding, locationId, operationKey, payloadDigest, activationReference, ruleVersion, callId };
  const source = data => [{ key, data, observedAt: at, validUntil: at + 10000 }];
  const paid = { origin, owner: paidOwner, termsVersion, paidAcceptanceId, entryEvidenceKey,
    readPaid: async () => [{ ...pair.paid, observedAt: at, validUntil: at + 10000 }],
    readAdmission: async () => source(pair.admission), readCall: async () => source(call) };
  const review = { scope: setup.revision.scope, callId, hours: staffed ? 'Every day, all hours' : 'After hours',
    area: 'North', serviceName: 'drain',
    decision: { binding, operationKey, payloadDigest, ruleVersion: setup.revision.ruleVersion,
      observedAt: at, validUntil: at + 10000, activationVerified: true, service: 'active', permission: 'current',
      consentVerified: true, customer: 'new', coverage: 'eligible', serviceSupported: true,
      confirmedCallbackNumber: intake.callbackNumber, callbackConfirmed: true, urgency: 'routine',
      office: 'available', officeDestinationId: binding.destinationId, nextAction: 'callback',
      transfer: 'unattempted', callbackApproved: true, callbackQueueMonitored: true } };
  const readReview = async () => review;
  const policy = f.setup.office({ setup, paid, readReview });
  return { f, setup, policy, paid, pair, call, review, key, now, request, readReview, advance: ms => { at += ms; } };
}

test('the installed reader rejects a draft, another location, a copied receipt or a projected release', async () => {
  const a = await installed('shop-a'), b = await installed('shop-b', true);
  assert.equal(b.setup.appointments, null);
  assert.equal((await b.policy.review(b.request)).disposition, 'callback');
  assert.equal(await a.policy.resolveEligibility(b.request), null);
  for (const invalid of [{ setup: a.setup.revision }, { setup: { ...a.setup } }, { setup: b.setup },
    { readRelease: async () => [] }, { readReview: a.f.readers.readApproval }, { now: a.now }]) {
    assert.throws(() => a.f.setup.office({ setup: a.setup, paid: a.paid, readReview: a.readReview, ...invalid }));
  }
  const crossed = a.f.setup.office({ setup: a.setup, paid: a.paid, readReview: b.readReview });
  assert.equal(await crossed.resolveEligibility(a.request), null);
});

test('the installed release and its approval must still agree after reading the office decision', async () => {
  for (const change of [
    x => { x.f.approval.decision = 'withdrawn'; },
    x => { x.f.release.permission = 'withdrawn'; },
    x => { x.f.release.activationReference = 'different'; },
    x => { x.f.release.approvalId = x.f.approval.approvalId = 'c'.repeat(64); },
    x => { x.advance(5000); },
  ]) {
    const x = await installed('shop');
    const policy = x.f.setup.office({ setup: x.setup, paid: x.paid, readReview: async () => {
      const row = await x.readReview();
      change(x);
      return row;
    } });
    assert.equal(await policy.resolveEligibility(x.request), null);
  }
  const f = locationFixture();
  const original = f.readers.readApproval;
  let count = 0;
  f.readers.readApproval = async () => {
    if (++count === 2) f.release.permission = 'withdrawn';
    return original();
  };
  assert.equal(await f.verify(), null);
});

test('acceptance, the original admission and current call must all belong to this operation', async () => {
  for (const choice of [false, true]) {
    for (const mutate of [
      x => { x.pair.paid.service.engagementType = 'free_test'; },
      x => { x.pair.paid.entry.kind = choice ? 'direct_paid' : 'reviewed_free_test'; },
      x => { x.pair.paid.acceptance.plan = 'other'; },
      x => { x.pair.paid.service.activationReference = 'other'; },
      x => { x.pair.paid.acceptance.paidAcceptanceId = 'other'; },
      x => { x.pair.paid.acceptance.termsVersion = 'stale'; },
      x => { x.pair.paid.service.startedAtMs = x.call.connectedAtMs + 1; },
      x => { x.pair.admission.status = 'offered'; },
      x => { x.pair.admission.evidence.route.activeSince = x.setup.effectiveAt - 1; },
      x => { x.pair.admission.evidence.route.routeRef = 'a'.repeat(64); },
      x => { x.pair.admission.evidence.call.staff = 'answered'; },
      x => { x.call.callRef = 'd'.repeat(64); }, x => { x.call.competingEffect = 'booking'; },
      x => { x.key.operationKey = 'other'; }, x => { x.key.payloadDigest = 'other'; },
      x => { x.key.callId = 'other'; }, x => { x.key.locationId = 'other'; },
    ]) {
      const x = await installed('fixture', choice);
      assert.equal((await x.policy.review(x.request)).disposition, 'callback');
      mutate(x);
      assert.equal(await x.policy.resolveEligibility(x.request), null);
    }
  }
  const reviewed = await installed('reviewed', true);
  delete reviewed.pair.paid.entry.reviewedAtMs;
  assert.equal(await reviewed.policy.resolveEligibility(reviewed.request), null);
});

test('a verified post-call callback remains available, while an old decision or another location cannot qualify', async () => {
  const x = await installed('local');
  const other = await installed('different');
  Object.assign(x.call, { state: 'ended', endedAtMs: x.now() - 100 });
  assert.equal((await x.policy.review(x.request)).disposition, 'callback');
  const make = changes => x.f.setup.office({ setup: x.setup, readReview: x.readReview, paid: { ...x.paid, ...changes } });
  for (const reader of ['readPaid', 'readAdmission', 'readCall']) {
    const policy = make({ [reader]: other.paid[reader] });
    assert.equal(await policy.resolveEligibility(x.request), null);
  }
  assert.throws(() => make({ readPaid: x.paid.readCall }));
  assert.throws(() => x.f.setup.office({ setup: x.setup, readReview: x.readReview }));
  const policy = make({ readCall: async (...args) => {
    assert.ok(!JSON.stringify(args[0]).includes(intake.callbackNumber));
    x.review.decision.callbackConfirmed = false;
    return x.paid.readCall(...args);
  } });
  assert.equal(await policy.resolveEligibility(x.request), null);
});

test('an available dispatcher outside approved transfer hours can only receive an authorized callback', async () => {
  const x = await installed('after-hours');
  const decision = x.review.decision;
  Object.assign(decision, { customer: 'existing', nextAction: 'warm_transfer', transferApproved: true,
    transferDestinationId: x.request.binding.destinationId, callbackFallbackApproved: true });
  assert.equal((await x.policy.review(x.request)).disposition, 'callback');
  assert.equal(decision.office, 'available');
  decision.callbackFallbackApproved = false;
  assert.equal((await x.policy.review(x.request)).disposition, 'hold');
  Object.assign(decision, { transfer: 'connected', transferAttemptId: 'test-leg', connectedAt: x.now() - 500 });
  assert.equal(await x.policy.resolveEligibility(x.request), null);
});

test('both paid origins retain only a separately approved office fallback after hangup', async () => {
  for (const officeOnly of [false, true]) for (const staffed of [false, true]) {
    const x = await installed('fallback', officeOnly, staffed);
    const decision = x.review.decision;
    Object.assign(decision, { customer: 'existing', nextAction: 'warm_transfer', transferApproved: true,
      transferDestinationId: x.request.binding.destinationId, callbackFallbackApproved: true });
    const disposition = async () => (await x.policy.review(x.request)).disposition;
    assert.equal(await disposition(), staffed ? 'review_warm_transfer' : 'callback');
    Object.assign(x.call, { state: 'ended', endedAtMs: x.now() - 100 });
    assert.equal(await disposition(), staffed ? 'hold' : 'callback');
    decision.office = 'unavailable';
    assert.equal(await disposition(), 'callback');
    for (const flag of ['callbackApproved', 'callbackQueueMonitored', 'callbackFallbackApproved']) {
      decision[flag] = false;
      assert.equal(await disposition(), 'hold');
      decision[flag] = true;
    }
    decision.transfer = 'unavailable';
    assert.equal(await disposition(), 'callback');
    for (const state of ['uncertain', 'connected', 'voicemail', 'disconnected']) {
      decision.transfer = state;
      assert.equal(await x.policy.resolveEligibility(x.request), null);
    }
  }
});

test('neither paid origin can use stale call or service facts after a second office decision', async () => {
  for (const officeOnly of [false, true]) for (const change of [
    x => { x.call.competingEffect = 'booking'; },
    x => { x.pair.paid.service.status = 'stopped'; },
    x => { x.pair.paid.service.startedAtMs--; },
    x => { x.pair.admission.evidence.call.simultaneousCalls++; },
  ]) {
    const x = await installed('late-correction', officeOnly);
    let reads = 0;
    const policy = x.f.setup.office({ setup: x.setup, paid: x.paid, readReview: async () => {
      if (++reads === 2) change(x);
      return x.readReview();
    } });
    assert.equal(await policy.resolveEligibility(x.request), null);
    assert.equal(reads, 2);
  }
});

test('a withdrawn installation spends its handoff claim while another office continues on the same release', async t => {
  const path = join(tmpdir(), 'launch-installation-' + randomUUID() + '.sqlite');
  const left = openLaunchStore(path), right = openLaunchStore(path);
  t.after(() => { left.close(); right.close(); unlinkSync(path); });
  const [a, b] = await Promise.all([installed('shop-a'), installed('shop-b', true)]);
  const sent = [];
  function worker(shop, { store, table }) {
    const { binding } = shop.request;
    const runtime = createLaunchCatchHandoff({ binding, store, table, keySecret, now: shop.now,
      resolveEligibility: shop.policy.resolveEligibility,
      handoff({ operationKey, payloadDigest, binding }) {
        sent.push(binding.destinationId);
        return { operationKey, binding, payloadDigest, status: 'accepted', receiptRef: 'fixture-receipt' };
      } });
    const input = { binding, intake, logicalRequestId, action: 'capture_and_handoff' };
    return () => runtime.process(input);
  }
  const first = worker(a, left), second = worker(b, right);
  left.faults.afterInsert = () => { a.f.release.permission = 'withdrawn'; };
  const [blocked, delivered] = await Promise.all([first(), second()]);
  assert.equal(blocked.outcome, 'handoff_uncertain');
  assert.equal(delivered.outcome, 'adapter_accepted');
  assert.equal(delivered.officeAcknowledged, false);
  assert.notEqual(blocked.operationKey, delivered.operationKey);
  const rows = right.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.OPERATION_KEY === blocked.operationKey).STATUS, 'Ambiguous');
  assert.equal(rows.find(row => row.OPERATION_KEY === delivered.operationKey).STATUS, 'Accepted');
  assert.equal((await first()).outcome, 'eligibility_hold');
  a.f.release.permission = 'current';
  assert.deepEqual(await worker(a, right)(), blocked);
  assert.deepEqual(await second(), delivered);
  assert.deepEqual(sent, [b.request.binding.destinationId]);
});
