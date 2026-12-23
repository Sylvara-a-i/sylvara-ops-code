'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { appointmentFixture } = require('./helpers/launch-appointment');
const { createTransferReview, isVerifiedTransfer } = require('../lib/launch-transfer');
const { officeFixture, THURSDAY } = require('./helpers/office-follow-through');
const { locationFixture } = require('./helpers/launch-setup');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');

async function fixture(coverageMode = 'AlwaysOn', origin = 'direct_paid', officeOnly = false) {
  let at = officeOnly ? THURSDAY - 400000 : THURSDAY;
  const site = locationFixture({ now: () => at, coverageMode });
  if (officeOnly) {
    assert.equal((await site.choose(2)).view.message, 'saved');
    site.accept();
    at = THURSDAY;
  }
  const setup = await site.verify();
  const { scope } = setup;
  const key = { requestId: 'drain-A', callId: 'first', transferAttemptId: 'try-A' };
  const parentLeg = 'inbound', officeLeg = 'destination', destinationId = setup.transfer.binding.destinationId;
  const connectedAt = THURSDAY - 290000;
  const { binding, locationId, ruleVersion } = setup.transfer;
  const pair = appointmentFixture({ binding, locationId, coverage: setup.coverage, logicalRequestId: key.requestId,
    origin, nowMs: at, connectedAtMs: at - 300000 });
  const { keySecret, entryEvidenceKey, termsVersion, paidAcceptanceId, paidOwner } = pair.config;
  const { callRef } = pair.admission.evidence;
  const call = { callRef, callId: key.callId, connectedAtMs: pair.admission.admittedAtMs,
    state: 'ended', endedAtMs: connectedAt + 3000, competingEffect: 'none' };
  const [record] = pair.config.adapter.readAdmission();
  pair.close();
  const source = data => async () => [{ key: { binding, locationId, ruleVersion, ...key,
    operationKey: record.operationKey, activationReference: setup.activationReference },
    observedAt: at, validUntil: at + 3000, data }];
  const paid = { owner: paidOwner, origin, entryEvidenceKey, termsVersion, paidAcceptanceId,
    readPaid: async () => [{ ...pair.paid, observedAt: at, validUntil: at + 3000 }],
    readCall: source(call), readAdmission: source(pair.admission) };
  const route = { callRef, permission: 'current', callerType: 'existing', consentVerified: true, destinationApproved: true,
    category: 'service_request', reason: 'drain', intent: 'service', serviceArea: 'north', jobRef: null,
    issueRef: 'drain-issue', contactRef: 'contact-one', sourceRevision: 'revision-one',
    eligibility: 'eligible', contactStatus: 'confirmed',
    status: 'completed', parentLeg, officeLeg, destinationId, dialedAt: connectedAt - 3000, connectedAt };
  const human = { officeLeg, destinationId, connectedAt, acceptedAt: connectedAt + 2000,
    answeredBy: 'human', status: 'accepted' };
  const bridge = { parentLeg, officeLeg, destinationId, connectedAt, bridgedAt: connectedAt + 3000,
    endedAt: connectedAt + 30000, status: 'bridged' };
  const read = record => async lookup => [{ key: lookup, observedAt: at, validUntil: at + 3000, ...record }];
  const config = { setup, paid, keySecret, now: () => at,
    readAttempt: read(route), readAcceptance: read(human), readBridge: read(bridge) };
  const inspect = () => createTransferReview(config).review(key);
  return { config, pair, call, site, human, bridge, route, scope, key, setup, inspect, advance: ms => { at += ms; } };
}

test('human acceptance precedes the witnessed bridge and stays separate from the AI cutoff', async () => {
  const f = await fixture();
  const proof = await f.inspect();
  assert.ok(isVerifiedTransfer(proof));
  assert.equal(proof.acceptedAt, f.human.acceptedAt);
  assert.equal(proof.bridgedAt, f.bridge.bridgedAt);
  assert.equal(proof.transferResult, 'accepted');
  assert.equal(proof.officeLeg, undefined);
  assert.equal(proof.parentLeg, undefined);
  assert.equal(proof.contactRef, undefined);
  assert.equal(proof.issueRef, undefined);
  assert.equal(isVerifiedTransfer({ ...proof }), false);
  assert.ok(Object.isFrozen(proof));
});

test('a bridge cannot override coverage, an unapproved paid start, or a conflicting call observation', async () => {
  // This fixture calls before closing. The same bridge would be in scope
  // on the approved round-the-clock line, never on an after-hours-only one.
  assert.equal(await (await fixture('AfterHoursOnly')).inspect(), null);
  for (const origin of ['direct_paid', 'reviewed_free_test']) {
    const original = await fixture('AlwaysOn', origin);
    assert.ok(isVerifiedTransfer(await original.inspect()));
    for (const change of [
      f => { delete f.config.paid; },
      f => { f.pair.paid.service.engagementType = 'free_test'; },
      f => { f.pair.paid.acceptance.termsVersion = 'other'; },
      f => { f.pair.paid.service.activationReference = 'replacement'; },
      f => { f.pair.admission.status = 'held'; }, f => { f.route.callRef = 'e'.repeat(64); },
      f => { f.call.endedAtMs = f.bridge.bridgedAt - 1; }, f => { f.call.competingEffect = 'appointment'; },
      f => { f.call.state = 'active'; f.call.endedAtMs = null; },
      f => { const initial = f.config.paid.readCall; f.config.paid.readCall = async () => {
        f.bridge.status = 'uncertain';
        return initial();
      }; },
    ]) {
      const f = await fixture('AlwaysOn', origin);
      change(f);
      assert.equal(await f.inspect(), null);
    }
  }
});

test('an incomplete, refused, unavailable or unresolved transfer never counts as accepted', async () => {
  for (const [part, field, values] of [
    ['route', 'status', ['refused', 'busy', 'timeout', 'disconnect', 'unavailable', 'pending']],
    ['route', 'permission', ['revoked']], ['route', 'consentVerified', [false]],
    ['route', 'callerType', ['new', 'unknown']],
    ['route', 'destinationApproved', [false]], ['route', 'officeLeg', ['inbound']],
    ['human', 'answeredBy', ['voicemail', 'machine', 'unknown']],
    ['human', 'status', ['declined', 'abandoned']], ['human', 'officeLeg', ['unrelated']],
    ['human', 'acceptedAt', [THURSDAY - 290000, THURSDAY - 280000]],
    ['bridge', 'status', ['ringing', 'failed', 'answered']], ['bridge', 'officeLeg', ['unrelated']],
    ['bridge', 'parentLeg', ['other']], ['bridge', 'destinationId', ['backup']],
    ['bridge', 'endedAt', [THURSDAY - 287000, THURSDAY + 1]],
    ['bridge', 'bridgedAt', [THURSDAY - 289000]], ['bridge', 'connectedAt', [THURSDAY - 288000]],
  ]) for (const value of values) {
    const f = await fixture();
    f[part][field] = value;
    assert.equal(await f.inspect(), null, part + ' ' + field);
  }
});

test('a final bridge read cannot hide a changed paid call, service or attempt for either origin', async () => {
  for (const origin of ['direct_paid', 'reviewed_free_test']) for (const change of [
    f => { f.pair.paid.service.status = 'stopped'; }, f => { f.call.competingEffect = 'booking'; },
    f => { f.call.endedAtMs++; }, f => { f.pair.admission.evidence.call.simultaneousCalls++; },
    f => { f.route.destinationApproved = false; }, f => { f.route.sourceRevision = 'another'; },
  ]) {
    const f = await fixture('AlwaysOn', origin);
    const read = f.config.readBridge;
    let reads = 0;
    f.config.readBridge = async (...args) => {
      if (++reads === 2) change(f);
      return read(...args);
    };
    assert.equal(await f.inspect(), null);
    assert.equal(reads, 2);
  }
});

test('withdrawal, missing or conflicting proof, a changed call and unapproved hours hold the same attempt', async () => {
  for (const change of [
    f => { f.site.release.permission = 'withdrawn'; },
    f => { f.route.dialedAt = THURSDAY - 600000; },
    f => { f.bridge.bridgedAt = THURSDAY; f.bridge.endedAt = THURSDAY + 10; f.advance(15); },
    f => { const read = f.config.readBridge; f.config.readBridge = (...args) => {
      f.site.approval.decision = 'withdrawn';
      return read(...args);
    }; },
    f => { f.human.observedAt = THURSDAY - 1; },
    f => { f.route.validUntil = THURSDAY; },
    f => { f.config.readBridge = async () => []; },
    f => { f.config.readAcceptance = async () => { throw Error('unavailable'); }; },
    f => { const read = f.config.readBridge; f.config.readBridge = (...args) => {
      f.human.status = 'revoked';
      return read(...args);
    }; },
    f => { f.config.readBridge = async key => [f.bridge, { key, ...f.bridge }]; },
    f => { f.config.readBridge = async key => {
      f.route.permission = 'revoked';
      return [{ key, observedAt: THURSDAY, validUntil: THURSDAY + 50, ...f.bridge }];
    }; },
    f => { f.config.readBridge = async key => {
      f.advance(3000);
      return [{ key, observedAt: THURSDAY + 3000, validUntil: THURSDAY + 5000, ...f.bridge }];
    }; },
    f => { f.config.readBridge = async key =>
      [{ key: { ...key, callId: 'other' }, observedAt: THURSDAY, validUntil: THURSDAY + 5000, ...f.bridge }]; },
    f => { f.config.readAcceptance = async key =>
      [{ key: { ...key, locationId: 'other' }, observedAt: THURSDAY, validUntil: THURSDAY + 5000, ...f.human }]; },
  ]) {
    const f = await fixture();
    change(f);
    assert.equal(await f.inspect(), null);
  }
  const f = await fixture();
  assert.throws(() => createTransferReview({ ...f.config, setup: { ...f.setup } }));
  for (const patch of [{ profile: 'sales_demo_v04' }, { profile: 'free_test' }, { environment: 'production' }]) {
    assert.throws(() => createTransferReview({ ...f.config, binding: { ...f.setup.transfer.binding, ...patch } }));
  }
  assert.throws(() => createTransferReview({ ...f.config, readBridge: f.config.readAcceptance }));
});

function transferOffice(f) {
  const office = officeFixture({ scope: f.scope, requestId: f.key.requestId });
  Object.assign(office.source, { lineRef: f.setup.coverage.mainRef, scheduleRef: f.setup.coverage.routeRef });
  const details = office.source.calls[0].details;
  Object.assign(details, { transferResult: 'pending_readback', transferAttemptId: f.key.transferAttemptId });
  const observed = () => createOfficeFollowThrough({ ...office.config,
    readTransfers: async () => ({ scope: f.scope, periodId: office.source.periodId, access: 'approved',
      observedAt: THURSDAY, validUntil: THURSDAY + 20000, transfers: [await f.inspect()].filter(Boolean) }) }).snapshot();
  return { office, details, observed };
}

test('office-only service rules still apply and a contrary caller classification cannot borrow the bridge', async () => {
  for (const origin of ['direct_paid', 'reviewed_free_test']) {
    const f = await fixture('AlwaysOn', origin, true);
    assert.equal(f.setup.appointments, null);
    const { office, observed } = transferOffice(f);
    const [request] = (await observed()).requests;
    assert.equal(request.transferResult, 'accepted');
    const receipt = await f.inspect();
    const source = structuredClone(office.source);
    source.calls[0].analysis = { customerType: 'new' };
    assert.equal(isVerifiedTransfer(receipt, request, source), false);
    source.calls[0].analysis.customerType = 'existing';
    assert.equal(isVerifiedTransfer(receipt, request, source), true);
    f.route.reason = 'fixtures';
    assert.equal(await f.inspect(), null);
  }
});

test('a bridge alone cannot qualify unsupported work or override an office correction', async () => {
  for (const origin of ['direct_paid', 'reviewed_free_test']) {
    const f = await fixture('AlwaysOn', origin);
    const { office, details, observed } = transferOffice(f);
    const call = office.source.calls[0];
    const receipt = await f.inspect();
    assert.ok(isVerifiedTransfer(receipt));
    call.category = 'unsuitable';
    Object.assign(details, { reason: 'fixtures', eligibility: 'unsupported', intent: null });
    await assert.rejects(observed, /Office evidence requires review/);
    Object.assign(f.route, { category: call.category, reason: details.reason, eligibility: 'unsupported', intent: null });
    const pending = await observed();
    assert.equal(pending.requests[0].transferResult, 'pending_readback');
    assert.equal(pending.unresolved.length, 1);
    assert.ok(isVerifiedTransfer(receipt));
    assert.equal(isVerifiedTransfer(receipt, pending.requests[0], office.source), false);
    call.category = f.route.category = 'service_request';
    for (const item of [details, f.route]) Object.assign(item,
      { reason: 'heater', eligibility: 'eligible', intent: 'service' });
    assert.equal(await f.inspect(), null);
    details.intent = f.route.intent = 'estimate';
    assert.equal((await observed()).requests[0].transferResult, 'accepted');
    for (const key of ['contactRef', 'issueRef', 'serviceArea', 'sourceRevision']) {
      const prior = details[key];
      details[key] = 'different';
      await assert.rejects(observed, /Office evidence requires review/);
      details[key] = prior;
    }
    call.category = f.route.category = 'existing_job';
    for (const item of [details, f.route]) Object.assign(item, { jobRef: 'visit', reason: 'arrival_question', intent: null });
    assert.equal((await observed()).requests[0].transferResult, 'accepted');
    details.jobRef = 'other-visit';
    await assert.rejects(observed, /Office evidence requires review/);
  }
});

test('the office joins the verified transfer to the original call and keeps the job outcome open', async () => {
  const f = await fixture();
  const { office, details, observed } = transferOffice(f);
  const view = await observed();
  assert.equal(view.requests[0].transferResult, 'accepted');
  assert.equal(view.requests[0].state, 'open');
  assert.equal(view.callbacks.length, 0);
  assert.equal(view.issues.length, 0);
  assert.equal(view.unresolved.length, 1);
  office.source.calls[0].connectedAt++;
  await assert.rejects(observed, /Office evidence requires review/);
  office.source.calls[0].connectedAt--;
  details.transferAttemptId = 'different';
  await assert.rejects(observed, /Office evidence requires review/);
  details.transferAttemptId = f.key.transferAttemptId;
  office.source.scheduleRef = 'older-route';
  await assert.rejects(observed, /Office evidence requires review/);
});
