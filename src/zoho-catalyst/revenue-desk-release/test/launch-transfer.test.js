'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createTransferReview, isVerifiedTransfer } = require('../lib/launch-transfer');
const { officeFixture, THURSDAY } = require('./helpers/office-follow-through');
const { locationFixture } = require('./helpers/launch-setup');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');

async function fixture() {
  let at = THURSDAY;
  const site = locationFixture({ now: () => at });
  const setup = await site.verify();
  const { scope } = setup;
  const key = { requestId: 'drain-A', callId: 'first', transferAttemptId: 'try-A' };
  const parentLeg = 'inbound', officeLeg = 'destination', destinationId = setup.transfer.binding.destinationId;
  const connectedAt = THURSDAY - 290000;
  const route = { permission: 'current', callerType: 'existing', consentVerified: true, destinationApproved: true,
    status: 'completed', parentLeg, officeLeg, destinationId, dialedAt: connectedAt - 3000, connectedAt };
  const human = { officeLeg, destinationId, connectedAt, acceptedAt: connectedAt + 2000,
    answeredBy: 'human', status: 'accepted' };
  const bridge = { parentLeg, officeLeg, destinationId, connectedAt, bridgedAt: connectedAt + 3000,
    endedAt: connectedAt + 30000, status: 'bridged' };
  const read = record => async lookup => [{ key: lookup, observedAt: at, validUntil: at + 3000, ...record }];
  const config = { setup,
    keySecret: randomBytes(32).toString('hex'), now: () => at,
    readAttempt: read(route), readAcceptance: read(human), readBridge: read(bridge) };
  const inspect = () => createTransferReview(config).review(key);
  return { config, site, human, bridge, route, scope, key, setup, inspect, advance: ms => { at += ms; } };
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
  assert.equal(isVerifiedTransfer({ ...proof }), false);
  assert.ok(Object.isFrozen(proof));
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

test('the office joins the verified transfer to the original call and keeps the job outcome open', async () => {
  const f = await fixture();
  const office = officeFixture({ scope: f.scope, requestId: f.key.requestId });
  Object.assign(office.source, { lineRef: f.setup.coverage.mainRef, scheduleRef: f.setup.coverage.routeRef });
  const details = office.source.calls[0].details;
  Object.assign(details, { transferResult: 'pending_readback', transferAttemptId: f.key.transferAttemptId });
  const observed = () => createOfficeFollowThrough({ ...office.config,
    readTransfers: async () => ({ scope: f.scope, periodId: office.source.periodId, access: 'approved',
      observedAt: THURSDAY, validUntil: THURSDAY + 20000, transfers: [await f.inspect()] }) }).snapshot();
  const view = await observed();
  assert.equal(view.requests[0].transferResult, 'accepted');
  assert.equal(view.requests[0].state, 'open');
  assert.equal(view.callbacks.length, 0);
  assert.equal(view.issues.length, 0);
  assert.equal(view.unresolved.length, 1);
  details.transferAttemptId = 'different';
  await assert.rejects(observed, /Office evidence requires review/);
  details.transferAttemptId = f.key.transferAttemptId;
  office.source.scheduleRef = 'older-route';
  await assert.rejects(observed, /Office evidence requires review/);
});
