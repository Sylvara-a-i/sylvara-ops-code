'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { projectTwilioVoice, reviewTwilioConnectivity } = require('../lib/twilio-usage-review');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { owner, month } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-billing-review');
const { input, call, january } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');

test.after(() => { assert.deepEqual(guard.blocked, []); guard.restore(); });

const sid = index => 'CA' + index.toString(16).padStart(32, 'a');
const utc = time => new Date(time).toUTCString().replace('GMT', '+0000');
const accountSid = 'AC' + 'b'.repeat(32);
const at = january.endMs + 500;
const review = ({ pin, voice, evidence }) => projectTwilioVoice(pin, voice, evidence, () => at);

function fixture({ transferLeadMs = 0, mediaTailMs = 0 } = {}) {
  const scenario = input({ plan: 'Launch' });
  scenario.smsRecords = [];
  scenario.records = [call('first', 30250), call('second', 29750, january.startMs + 80000)];
  const batch = month(scenario);
  batch.observedAtMs = at;
  const voice = batch.snapshot.voice;
  const { scope, activationReference, subscriptionKey, revision } = voice;
  const pin = { scope, activationReference, subscriptionKey, accountSid, currency: 'USD',
    period: { ...january }, maxAgeMs: 500 };
  const evidence = { scope: { ...scope }, activationReference, subscriptionKey, revision, accountSid,
    period: { ...january }, complete: true, observedAtMs: at, bindings: [], calls: [] };
  for (const [index, session] of voice.sessions.entries()) {
    const { callKey, sessionKey, version, carrierConnectedAtMs, connectedAtMs, closedAtMs } = session;
    const parentSid = sid(3 * index), sipSid = sid(3 * index + 1);
    const transferSid = index ? null : sid(3 * index + 2);
    if (transferSid) {
      session.handoffAtMs = closedAtMs;
      session.closedAtMs += mediaTailMs;
      session.supplierSeconds = Math.ceil((session.closedAtMs - connectedAtMs) / 1000);
      session.carrierEndedAtMs += 90000;
    }
    const leg = (id, start, end, price) => {
      const duration = Math.ceil((end - start) / 1000);
      evidence.calls.push({ account_sid: accountSid, sid: id, parent_call_sid: id === parentSid ? null : parentSid,
        status: 'completed', direction: id === parentSid ? 'inbound' : 'outbound-dial',
        start_time: utc(start), end_time: utc(end), duration: String(duration), price, price_unit: 'USD' });
      return duration;
    };
    const parentSeconds = leg(parentSid, carrierConnectedAtMs - 1000, session.carrierEndedAtMs, '-0.0031');
    const sipSeconds = leg(sipSid, connectedAtMs - 700, session.closedAtMs, '-0.000000000012');
    if (transferSid) leg(transferSid, session.handoffAtMs - transferLeadMs, session.carrierEndedAtMs, '-0.020');
    evidence.bindings.push({ callKey, sessionKey, version, parentSid, sipSid, transferSid, parentSeconds, sipSeconds });
  }
  return { batch, pin, voice, evidence };
}

function held(data, reason) {
  const result = review(data);
  assert.equal(result.evidenceStatus, 'held');
  assert.equal(result.reason, reason);
  assert.equal(result.voice, undefined);
  assert.equal(result.connectivity, undefined);
  assert.equal(result.billingAuthority, false);
  assert.equal(result.chargeMinor, null);
}

const costs = ({ pin, voice, evidence }) => reviewTwilioConnectivity(pin, voice, evidence, () => at);

function attempted(status = 'completed') {
  const data = fixture({ transferLeadMs: 3000 });
  data.voice.sessions[0].handoffAtMs = null;
  if (status !== 'completed') {
    Object.assign(data.evidence.calls[2], { status, duration: null, end_time: null, price: null, price_unit: null });
  }
  return data;
}

test('whole inbound and office legs stay separate from AI time and the total counts each leg once', () => {
  const data = fixture();
  const usage = review(data);
  const cost = costs(data);
  assert.equal(cost.evidenceStatus, 'cost_review');
  assert.deepEqual(cost.connectivity, usage.connectivity);
  assert.deepEqual(cost.byLeg, {
    inbound: { currency: 'USD', legs: 2, estimate: '0.0062', pending: 0 },
    sip: { currency: 'USD', legs: 2, estimate: '0.000000000024', pending: 0 },
    officeHandoffs: { currency: 'USD', legs: 1, estimate: '0.02', pending: 0 },
    otherOfficeAttempts: { currency: 'USD', legs: 0, estimate: null, pending: 0 },
  });
  assert.equal(cost.voice, undefined);
  assert.ok(Object.isFrozen(cost.byLeg) && Object.isFrozen(cost.byLeg.officeHandoffs));
  assert.deepEqual(review(data), usage);
});

test('a completed office leg without a verified handoff is a supplier cost only', () => {
  const data = attempted();
  const original = structuredClone(data);
  held(data, 'binding');
  const cost = costs(data);
  assert.deepEqual(data, original);
  assert.equal(cost.evidenceStatus, 'cost_review');
  assert.equal(cost.voice, undefined);
  assert.equal(cost.billingAuthority, false);
  assert.equal(cost.synchronizationAttempted, false);
  assert.equal(cost.postingCapability, false);
  assert.equal(cost.chargeMinor, null);
  assert.equal(cost.connectivity.estimate, '0.026200000024');
  assert.equal(cost.byLeg.officeHandoffs.legs, 0);
  assert.deepEqual(cost.byLeg.otherOfficeAttempts, { currency: 'USD', legs: 1, estimate: '0.02', pending: 0 });
  assert.doesNotMatch(JSON.stringify(cost), /CA[a]{20}|AC[b]{32}|session|callKey|handoffAtMs|start_time|account_sid/);
  data.evidence.calls.push(structuredClone(data.evidence.calls[2]));
  data.evidence.bindings.push(structuredClone(data.evidence.bindings[0]));
  data.evidence.calls.reverse();
  assert.deepEqual(costs(data), cost);
  held(data, 'binding');
});

test('unanswered attempts never supply AI usage and a missing price is never a zero', () => {
  for (const status of ['busy', 'failed', 'no-answer', 'canceled']) {
    const data = attempted(status);
    const attempt = data.evidence.calls[2];
    held(data, 'call');
    const result = costs(data);
    assert.equal(result.voice, undefined);
    assert.deepEqual(result.connectivity, { legs: 5, currency: 'USD', estimate: null, pending: 1 });
    assert.equal(result.byLeg.inbound.estimate, '0.0062');
    assert.equal(result.byLeg.otherOfficeAttempts.pending, 1);
    assert.equal(result.byLeg.officeHandoffs.legs, 0);
    Object.assign(attempt, { price: '0', price_unit: 'USD' });
    const priced = costs(data);
    assert.equal(priced.byLeg.otherOfficeAttempts.estimate, '0');
    assert.equal(priced.connectivity.estimate, '0.006200000024');
    assert.equal(priced.voice, undefined);
    held(data, 'call');
  }
});

test('only a matching terminal attempt can be costed and it cannot substitute for a connected leg', () => {
  for (const change of [
    d => { d.evidence.calls[2].parent_call_sid = sid(3); },
    d => { d.evidence.calls[2].account_sid = 'AC' + 'c'.repeat(32); },
    d => { d.evidence.calls[2].direction = 'outbound-api'; },
    d => { d.evidence.calls[2].start_time = null; },
    d => { d.evidence.calls[2].start_time = utc(d.voice.sessions[0].connectedAtMs - 5000); },
    d => { d.evidence.calls[2].start_time = utc(d.voice.sessions[0].closedAtMs + 5000); },
    d => { d.evidence.calls[2].end_time = utc(d.voice.sessions[0].closedAtMs); },
    d => { d.evidence.calls[2].duration = '4'; },
    d => { d.evidence.calls[2].status = 'ringing'; },
    d => { d.evidence.calls[2].status = 'completed'; },
    d => { d.evidence.calls[2].price_unit = 'EUR'; },
    d => { d.evidence.calls[2].price = '0'; },
    d => { d.evidence.calls.push({ ...d.evidence.calls[2], status: 'busy' }); },
    d => { d.evidence.bindings[0].transferSid = null; },
    d => { d.evidence.bindings[1].transferSid = sid(2); },
    d => { d.voice.sessions[0].handoffAtMs = d.voice.sessions[0].closedAtMs; },
    d => { d.voice.sessions[0].engagementType = 'free_test'; },
    d => { d.evidence.complete = false; },
    d => { d.evidence.observedAtMs -= d.pin.maxAgeMs + 1; },
    ...[0, 1].map(i => d => { Object.assign(d.evidence.calls[i], {
      status: 'failed', end_time: null, duration: null }); }),
  ]) {
    const data = attempted('no-answer');
    change(data);
    const result = costs(data);
    assert.equal(result.evidenceStatus, 'held');
    assert.equal(result.connectivity, undefined);
    assert.equal(result.byLeg, undefined);
    assert.equal(result.voice, undefined);
    assert.equal(result.chargeMinor, null);
  }
});

test('one unknown office leg prevents a partial estimate without erasing a confirmed handoff', () => {
  const data = fixture();
  const binding = data.evidence.bindings[1];
  binding.transferSid = sid(5);
  const last = data.voice.sessions[1];
  data.evidence.calls.push({ ...data.evidence.calls[2], sid: binding.transferSid, parent_call_sid: binding.parentSid,
    status: 'busy', start_time: utc(last.connectedAtMs + 3000), end_time: null, duration: null, price: null });
  const cost = costs(data);
  assert.deepEqual(cost.connectivity, { legs: 6, currency: 'USD', pending: 1, estimate: null });
  assert.equal(cost.byLeg.officeHandoffs.estimate, '0.02');
  assert.equal(cost.byLeg.otherOfficeAttempts.pending, 1);
  assert.equal(cost.voice, undefined);
  held(data, 'call');
  data.evidence.calls.push({ ...data.evidence.calls.at(-1), sid: sid(6) });
  assert.equal(costs(data).evidenceStatus, 'held');
});

test('two calls with five carrier legs produce one aggregate AI minute, preserving sub-cent supplier costs', t => {
  const data = fixture();
  const { batch, evidence, voice } = data;
  const original = structuredClone(data);
  const result = review(data);
  assert.equal(result.evidenceStatus, 'projected');
  assert.deepEqual(result.connectivity, { legs: 5, currency: 'USD', estimate: '0.026200000024', pending: 0 });
  assert.deepEqual(data, original);
  assert.equal(result.voice.sessions.length, 2);
  assert.ok(Object.isFrozen(result.voice.sessions[0]));
  assert.equal(voice.carrierAccountKey, undefined);
  assert.doesNotMatch(JSON.stringify(result), /AC[b]{32}|CA[a]{20}|parentSid|sipSid|price_unit/);
  assert.equal(result.synchronizationAttempted, false);
  assert.equal(result.postingCapability, false);
  assert.equal(result.billingAuthority, false);
  assert.equal(result.chargeMinor, null);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  batch.snapshot.voice = result.voice;
  const first = ledger.reviewMonth(batch);
  assert.equal(first.added, 2);
  assert.equal(first.monthlyVoice.durationMs, 60000);
  assert.equal(first.monthlyVoice.minutes, 1);
  assert.equal(first.chargeMinor, null);
  evidence.calls.reverse();
  evidence.calls.push(structuredClone(evidence.calls[0]));
  evidence.bindings.push(structuredClone(evidence.bindings[0]));
  voice.sessions.push(structuredClone(voice.sessions[0]));
  const replay = review(data);
  assert.deepEqual(replay, result);
  batch.snapshot.voice = replay.voice;
  assert.equal(ledger.reviewMonth(batch).added, 0);
  const revised = fixture();
  const originalKey = revised.voice.sessions[0].callKey;
  revised.evidence.bindings[0].callKey = revised.batch.scenario.records[0].callKey = 'different';
  revised.evidence.bindings[0].sessionKey = 'renamed';
  Object.assign(revised.voice.sessions[0], { callKey: 'different', sessionKey: 'renamed' });
  assert.notEqual(originalKey, revised.voice.sessions[0].callKey);
  revised.batch.snapshot.voice = review(revised).voice;
  assert.deepEqual(ledger.reviewMonth(revised.batch).holds, ['carrier_parent_owner_conflict']);
});

test('a connected warm transfer preserves the exact handoff before media cleanup and supplier rounding', t => {
  const data = fixture({ transferLeadMs: 3000, mediaTailMs: 5000 });
  const result = review(data);
  assert.equal(result.evidenceStatus, 'projected');
  assert.equal(result.connectivity.legs, 5);
  const [first, second] = result.voice.sessions;
  assert.equal(first.handoffAtMs - first.connectedAtMs, 30250);
  assert.equal(first.closedAtMs - first.handoffAtMs, 5000);
  assert.equal(first.supplierSeconds, 36);
  assert.equal(second.handoffAtMs, null);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  data.batch.snapshot.voice = result.voice;
  const summary = ledger.reviewMonth(data.batch);
  assert.equal(summary.monthlyVoice.durationMs, 60000);
  assert.equal(summary.monthlyVoice.minutes, 1);
  assert.equal(summary.chargeMinor, null);
  assert.equal(ledger.reviewMonth(data.batch).added, 0);
});

test('an earlier AI close still ends usage when office acceptance follows on the same transfer', t => {
  const data = fixture({ transferLeadMs: 3000 });
  const session = data.voice.sessions[0];
  session.handoffAtMs += 1000;
  const result = review(data);
  assert.equal(result.evidenceStatus, 'projected');
  assert.equal(result.voice.sessions[0].closedAtMs, session.handoffAtMs - 1000);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  data.batch.snapshot.voice = result.voice;
  const summary = ledger.reviewMonth(data.batch);
  assert.equal(summary.monthlyVoice.durationMs, 60000);
  assert.equal(summary.monthlyVoice.minutes, 1);
  assert.equal(summary.chargeMinor, null);
});

test('carrier seconds may straddle the exact handoff but cannot contradict it', () => {
  // Acceptance is 250 ms into its second. The carrier cannot order events inside that second.
  const sameSecond = fixture({ transferLeadMs: 100 });
  assert.equal(review(sameSecond).evidenceStatus, 'projected');
  const data = fixture({ transferLeadMs: 3000 });
  const { handoffAtMs } = data.voice.sessions[0];
  const transfer = data.evidence.calls[2];
  Object.assign(transfer, { end_time: utc(handoffAtMs + 100), duration: '4' });
  assert.equal(review(data).evidenceStatus, 'projected');
  Object.assign(transfer, { end_time: utc(handoffAtMs - 250), duration: '3' });
  assert.equal(review(data).evidenceStatus, 'projected');
  Object.assign(transfer, { end_time: utc(handoffAtMs - 251), duration: '3' });
  held(data, 'timing');
  held(fixture({ transferLeadMs: -750 }), 'timing');
});

test('a transfer cannot first connect at the exact instant of human acceptance', () => {
  const data = fixture({ transferLeadMs: 100 });
  const transfer = data.evidence.calls[2];
  const session = data.voice.sessions[0];
  session.handoffAtMs = Date.parse(transfer.start_time);
  held(data, 'timing');
  // A prior second permits earlier connection even with acceptance exactly on the boundary.
  transfer.start_time = utc(session.handoffAtMs - 1);
  assert.equal(review(data).evidenceStatus, 'projected');
});

test('the connected duration has to cover the observed seconds after a warm handoff', () => {
  const data = fixture({ transferLeadMs: 3000 });
  const transfer = data.evidence.calls[2];
  transfer.duration = '1';
  held(data, 'timing');
  const seconds = Math.floor((Date.parse(transfer.end_time) - data.voice.sessions[0].handoffAtMs) / 1000);
  transfer.duration = String(seconds);
  assert.equal(review(data).evidenceStatus, 'projected');
  transfer.duration = String(seconds - 1);
  held(data, 'timing');
});

test('a changed transfer duration conflicts on replay while a delayed price leaves usage unchanged', t => {
  const data = fixture({ transferLeadMs: 3000 });
  const transfer = data.evidence.calls[2];
  const price = transfer.price;
  transfer.price = null;
  const pending = review(data);
  assert.equal(pending.connectivity.pending, 1);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  data.batch.snapshot.voice = pending.voice;
  assert.equal(ledger.reviewMonth(data.batch).added, 2);

  transfer.price = price;
  const priced = review(data);
  assert.equal(priced.connectivity.pending, 0);
  assert.deepEqual(priced.voice, pending.voice);
  data.batch.snapshot.voice = priced.voice;
  assert.equal(ledger.reviewMonth(data.batch).added, 0);

  // Both durations can cover this handoff, but they cannot describe one source revision.
  transfer.duration = String(Number(transfer.duration) - 1);
  const revised = review(data);
  assert.equal(revised.evidenceStatus, 'projected');
  const [updated, ordinary] = revised.voice.sessions;
  assert.notEqual(updated.carrierLegsKey, priced.voice.sessions[0].carrierLegsKey);
  const { sipSid, sipSeconds, parentSeconds } = data.evidence.bindings[1];
  const originalLegs = [sipSid.toLowerCase(), sipSeconds, null, parentSeconds].join(':');
  const originalKey = createHash('sha256').update('twilio-legs-v1:' + originalLegs).digest('hex');
  assert.equal(ordinary.carrierLegsKey, originalKey);
  data.batch.snapshot.voice = revised.voice;
  const conflict = ledger.reviewMonth(data.batch);
  assert.deepEqual(conflict.holds, ['conflicting_duplicate']);
  assert.equal(conflict.chargeMinor, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_history').get().n, 2);
});

test('a transfer from a different parent or conflicting transfer evidence holds the entire batch', () => {
  const data = fixture({ transferLeadMs: 3000 });
  const transfer = data.evidence.calls[2];
  transfer.parent_call_sid = data.evidence.bindings[1].parentSid;
  held(data, 'leg');
  transfer.parent_call_sid = data.evidence.bindings[0].parentSid;
  data.evidence.calls.push({ ...transfer, start_time: utc(data.voice.sessions[0].handoffAtMs) });
  held(data, 'conflict');
});

test('a missing price is pending and later supplier revisions do not change the customer interval', () => {
  const data = fixture();
  const baseline = review(data);
  const leg = data.evidence.calls[0];
  leg.price = leg.price_unit = null;
  const delayed = review(data);
  assert.deepEqual(delayed.connectivity, { legs: 5, currency: 'USD', estimate: null, pending: 1 });
  assert.deepEqual(delayed.voice, baseline.voice);
  leg.price_unit = 'USD';
  leg.price = '0.000';
  const final = review(data);
  assert.equal(final.connectivity.estimate, '0.023100000024');
  assert.deepEqual(final.voice, baseline.voice);
  for (const value of ['0.000001', '-2e-4', '-.5', '-0.1234567890123', 0, '', undefined]) {
    leg.price = value;
    held(data, 'price');
  }
  leg.price = '-1.35';
  leg.price_unit = 'EUR';
  held(data, 'currency');
});

test('a changed source, uncertain coverage or wrong month cannot project a subset', () => {
  for (const [mutate, reason] of [
    [d => { d.pin.scope = { ...owner, billingMode: 'live' }; }, 'scope'],
    [d => { d.pin.activationReference = 'unrelated'; }, 'coverage'],
    [d => { d.evidence.period.startMs++; }, 'coverage'],
    [d => { d.evidence.scope.locationKey = 'other'; }, 'coverage'],
    [d => { d.evidence.accountSid = 'AC' + 'd'.repeat(32); }, 'coverage'],
    [d => { d.evidence.complete = false; }, 'coverage'],
    [d => { d.evidence.revision = 'f'.repeat(64); }, 'coverage'],
    [d => { d.evidence.observedAtMs++; }, 'stale'],
    [d => { d.evidence.observedAtMs -= 501; }, 'stale'],
    [d => { d.evidence.calls.splice(2, 1); }, 'leg'],
    [d => { d.evidence.bindings.pop(); }, 'binding'],
    [d => { d.voice.sessions.pop(); }, 'unmatched'],
    [d => { d.voice.sessions[1].scope.clientId = 'unrelated'; }, 'session'],
    [d => { d.voice.sessions[1].finalUsageVerified = false; }, 'session'],
    [d => { d.voice.sessions[1].connectedAtMs = january.endMs; }, 'session'],
    [d => { d.evidence.bindings[1].sessionKey = 'reassigned'; }, 'binding'],
    [d => { d.evidence.bindings[1].version++; }, 'binding'],
    [d => { d.evidence.bindings[1].parentSid = sid(0); }, 'leg'],
    [d => { d.evidence.bindings[1].sipSid = sid(1); }, 'leg'],
    [d => { d.evidence.bindings[0].transferSid = null; }, 'binding'],
    [d => { d.evidence.bindings[0].transferSid = null; d.evidence.calls.splice(2, 1); }, 'binding'],
    [d => { d.evidence.period.endMs = d.pin.period.endMs = january.startMs + 82000; }, 'session'],
    [d => { d.evidence.calls.push({ ...d.evidence.calls[0], sid: sid(60) }); }, 'unmatched'],
    [d => { d.evidence.calls.push({ ...d.evidence.calls[0], price: '-0.23' }); }, 'conflict'],
    [d => { d.evidence.bindings.push({ ...d.evidence.bindings[0], parentSid: sid(40) }); }, 'conflict'],
    [d => { d.voice.sessions[0].closedAtMs = at; }, 'session'],
    [d => { d.voice.sessions.push({ ...d.voice.sessions[0], supplierSeconds: 32 }); }, 'conflict'],
    [d => { d.evidence.calls[0].extra = 'private'; }, 'call'],
    [d => { delete d.evidence.calls[0]; }, 'incomplete'],
    [d => { Object.defineProperty(d.evidence.calls[0], 'price', { get: () => assert.fail('getter') }); }, 'call'],
  ]) {
    const data = fixture();
    mutate(data);
    held(data, reason);
  }
});

test('completed parent, SIP and transfer legs must corroborate their independent bindings and times', () => {
  for (const [index, fields, reason] of [
    [0, { direction: 'outbound-dial' }, 'leg'],
    [0, { status: 'in-progress' }, 'call'],
    [0, { account_sid: 'AC' + 'c'.repeat(32) }, 'call'],
    [0, { end_time: utc(january.startMs + 80000) }, 'timing'],
    [0, { start_time: utc(january.startMs + 1000) }, 'timing'],
    [0, { duration: '1' }, 'timing'],
    [1, { duration: '31.0' }, 'call'],
    [1, { parent_call_sid: sid(3) }, 'leg'],
    [1, { start_time: 'Sun, 31 Feb 2026 00:00:00 +0000' }, 'timing'],
    [1, { start_time: utc(january.startMs + 2000) }, 'timing'],
    [1, { end_time: utc(january.startMs + 20000) }, 'timing'],
    [2, { parent_call_sid: null }, 'leg'],
    [2, { end_time: utc(at + 10000) }, 'timing'],
    [2, { start_time: utc(january.startMs - 1000) }, 'timing'],
  ]) {
    const data = fixture();
    Object.assign(data.evidence.calls[index], fields);
    held(data, reason);
  }
  const data = fixture();
  data.evidence.bindings[0].sipSeconds++;
  held(data, 'timing');
  for (const [index, field] of [[0, 'parentSeconds'], [1, 'sipSeconds']]) {
    const short = fixture();
    short.evidence.bindings[0][field] = 1;
    short.evidence.calls[index].duration = '1';
    held(short, 'timing');
  }
});

test('a projected read cannot move to a different allowance, later observation or changed leg', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  const data = fixture();
  const batch = { ...data.batch, snapshot: { ...data.batch.snapshot, voice: review(data).voice } };
  assert.equal(ledger.reviewMonth(batch).added, 2);
  assert.deepEqual(ledger.reviewMonth({ ...batch, observedAtMs: at + 1 }).holds, ['carrier_read_unverified']);
  data.pin.period.startMs = data.evidence.period.startMs = january.startMs - 60000;
  batch.snapshot.voice = review(data).voice;
  assert.deepEqual(ledger.reviewMonth(batch).holds, ['carrier_read_unverified']);
  data.pin.period.startMs = data.evidence.period.startMs = january.startMs;
  data.evidence.bindings[0].sipSid = data.evidence.calls[1].sid = sid(15);
  batch.snapshot.voice = review(data).voice;
  assert.deepEqual(ledger.reviewMonth(batch).holds, ['conflicting_duplicate']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_history').get().n, 2);
});

test('complete empty evidence covers an idle anniversary period without fabricating a supplier total', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const data = fixture();
  const period = { startMs: Date.UTC(2026, 0, 14, 6), endMs: Date.UTC(2026, 1, 14, 6) };
  const scenario = input({ plan: 'Launch', period });
  scenario.records = [];
  scenario.smsRecords = [];
  const batch = month(scenario);
  data.pin.period = data.evidence.period = period;
  data.evidence.bindings = [];
  data.evidence.calls = [];
  batch.observedAtMs = data.evidence.observedAtMs = period.endMs;
  const result = projectTwilioVoice(data.pin, batch.snapshot.voice, data.evidence, () => period.endMs);
  assert.equal(result.evidenceStatus, 'projected');
  assert.deepEqual(result.connectivity, { legs: 0, currency: 'USD', estimate: null, pending: 0 });
  batch.snapshot.voice = result.voice;
  const ledger = createMonthlyUsageLedger(db, owner);
  assert.equal(ledger.reviewMonth(batch).uniqueItems, 0);
  assert.equal(ledger.reviewEmptyMonth(batch, 'renewal').uniqueItems, 0);
  data.evidence.complete = false;
  assert.equal(projectTwilioVoice(data.pin, month(scenario).snapshot.voice, data.evidence,
    () => period.endMs).evidenceStatus, 'held');
});

test('case aliases cannot change an opaque parent owner or multiply supplier charges', () => {
  const data = fixture();
  const baseline = review(data);
  for (const leg of data.evidence.calls) {
    leg.sid = leg.sid.toUpperCase();
    leg.account_sid = leg.account_sid.toUpperCase();
    if (leg.parent_call_sid) leg.parent_call_sid = leg.parent_call_sid.toUpperCase();
  }
  data.pin.accountSid = data.pin.accountSid.toUpperCase();
  data.evidence.bindings[0].parentSid = data.evidence.bindings[0].parentSid.toUpperCase();
  data.evidence.calls.push({ ...data.evidence.calls[0], sid: sid(0) });
  assert.deepEqual(review(data), baseline);
});
