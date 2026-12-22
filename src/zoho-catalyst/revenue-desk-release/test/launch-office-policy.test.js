'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { createLaunchCatchHandoff, intakeDigest, launchOperationKey } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { openLaunchStore } = require('../../revenue-desk-call-runtime/paid-agent-acceptance/helpers/launch-store.cjs');
const { createLaunchOfficePolicy } = require('../lib/launch-office-policy');

const ruleVersion = 'synthetic-1';
const now = () => 100;

function example(company = 'A') {
  const binding = { companyId: company, agentId: 'agent-' + company, destinationId: 'office-' + company,
    environment: 'development', configurationVersion: 'c1', profile: 'launch_v1' };
  // Both contractors receive a request from the same fictional caller.
  const intake = { callbackNumber: '+12025550143', issue: 'fixture', serviceAddress: 'fixture' };
  const key = { binding, operationKey: 'launch_' + company.toLowerCase().repeat(64), payloadDigest: 'f'.repeat(64) };
  const request = { ...key, intake };
  const row = { ...structuredClone(key), ruleVersion, observedAt: 99, validUntil: 101, service: 'active',
    activationVerified: true, permission: 'current', customer: company === 'A' ? 'existing' : 'new',
    coverage: 'eligible', serviceSupported: true, callbackConfirmed: true, consentVerified: true,
    confirmedCallbackNumber: intake.callbackNumber, urgency: 'routine', office: 'available',
    officeDestinationId: binding.destinationId, nextAction: 'callback', transfer: 'unattempted',
    callbackApproved: true, callbackQueueMonitored: true };
  return { request, row };
}

test('two companies share one reader without sharing a callback, destination or approval', async () => {
  const a = example(), b = example('B');
  const rows = new Map([a, b].map(({ row }) => [row.operationKey, row]));
  const readReview = async key => {
    assert.deepEqual(Object.keys(key).sort(), ['binding', 'operationKey', 'payloadDigest', 'ruleVersion']);
    return rows.get(key.operationKey);
  };
  const make = ({ request }) => createLaunchOfficePolicy({ binding: request.binding, ruleVersion, readReview, now });
  const left = make(a), right = make(b);
  const [first, second] = await Promise.all([left.resolveEligibility(a.request), right.resolveEligibility(b.request)]);
  assert.deepEqual(first, { binding: a.request.binding, operationKey: a.request.operationKey, ruleVersion,
    payloadDigest: a.request.payloadDigest, confirmedCallbackNumber: a.request.intake.callbackNumber,
    status: 'eligible_normal_intake' });
  assert.equal(second.binding.destinationId, 'office-B');
  assert.equal(await right.resolveEligibility(a.request), null);
  assert.equal(await left.resolveEligibility({ ...b.request, binding: a.request.binding }), null);
  a.row.permission = 'revoked';
  assert.equal(await left.resolveEligibility(a.request), null);
  assert.deepEqual(await right.resolveEligibility(b.request), second);
  b.request.intake.callbackNumber = '+12025550144';
  assert.equal(await right.resolveEligibility(b.request), null);
});

test('withdrawal after claim readback spends only that company’s handoff and recovery never sends it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'launch-policy-'));
  const file = join(dir, 'claims.sqlite');
  const left = openLaunchStore(file), right = openLaunchStore(file);
  t.after(() => { left.close(); right.close(); rmSync(dir, { recursive: true, force: true }); });
  const keySecret = randomBytes(32).toString('hex');
  const logicalRequestId = 'same-request';
  const sent = [];
  function worker({ store, table }, { request: { binding, intake }, row }) {
    row.operationKey = launchOperationKey(keySecret, binding, logicalRequestId);
    row.payloadDigest = intakeDigest(keySecret, intake);
    const policy = createLaunchOfficePolicy({ binding, ruleVersion, now, readReview: async () => ({ ...row }) });
    const runtime = createLaunchCatchHandoff({ binding, store, table, keySecret, now,
      resolveEligibility: policy.resolveEligibility,
      handoff({ operationKey, binding, payloadDigest }) {
        sent.push(binding.destinationId);
        return { operationKey, binding, payloadDigest, status: 'accepted', receiptRef: 'synthetic-receipt' };
      } });
    const input = { binding, intake, logicalRequestId, action: 'capture_and_handoff' };
    return { process: () => runtime.process(input), read: () => runtime.read(input) };
  }
  const a = example(), b = example('B');
  const first = worker(left, a), second = worker(right, b);
  let withdrawnAt;
  left.faults.afterInsert = () => {
    left.faults.afterRead = () => {
      delete left.faults.afterRead;
      withdrawnAt = right.rows().find(row => row.OPERATION_KEY === a.row.operationKey)?.STATUS;
      a.row.permission = 'revoked';
    };
  };
  const [blocked, delivered] = await Promise.all([first.process(), second.process()]);
  assert.equal(withdrawnAt, 'Sending');
  assert.equal(delivered.outcome, 'adapter_accepted');
  assert.deepEqual(sent, ['office-B']);
  assert.equal(blocked.outcome, 'handoff_uncertain');
  const rows = right.rows();
  assert.equal(rows.length, 2);
  const spent = rows.find(row => row.OPERATION_KEY === a.row.operationKey);
  assert.equal(spent.STATUS, 'Ambiguous');
  assert.equal(spent.SEND_TOKEN, null);
  assert.equal(spent.ACCEPTANCE_JSON, null);
  a.row.permission = 'current';
  const recovery = worker(right, a);
  assert.deepEqual(await recovery.read(), blocked);
  assert.deepEqual(await recovery.process(), blocked);
  assert.deepEqual(right.rows(), rows);
  assert.deepEqual(sent, ['office-B']);
});

test('unsupported and unverified evidence cannot authorize an ordinary office action', async () => {
  const { request, row } = example();
  const options = { binding: request.binding, ruleVersion, now };
  const review = async change => createLaunchOfficePolicy({ ...options,
    readReview: async () => ({ ...row, ...change }) }).resolveEligibility(request);
  for (const change of [
    { binding: { ...row.binding, configurationVersion: 'c2' } }, { operationKey: 'changed' },
    { payloadDigest: 'e'.repeat(64) }, { ruleVersion: 'changed' }, { observedAt: 101 }, { validUntil: 100 },
    { service: 'paused' }, { service: 'cancelled' }, { service: 'delinquent' }, { activationVerified: false },
    { customer: 'unknown' }, { coverage: 'manual_review' }, { serviceSupported: false }, { consentVerified: false },
    { callbackConfirmed: false }, { confirmedCallbackNumber: '+12025550140' }, { urgency: 'unknown' },
    { office: 'unknown' }, { officeDestinationId: 'foreign' }, { nextAction: 'dispatch' },
    { transfer: 'uncertain' }, { callbackApproved: false }, { callbackQueueMonitored: false },
  ]) assert.equal(await review(change), null, Object.keys(change)[0]);
  const unavailable = createLaunchOfficePolicy({ ...options, readReview: async () => { throw new Error(); } });
  assert.equal(await unavailable.resolveEligibility(request), null);
  for (const binding of [{ ...row.binding, environment: 'production' }, { ...row.binding, profile: 'sales_demo_v04' }]) {
    assert.throws(() => createLaunchOfficePolicy({ ...options, binding, readReview: async () => row }));
  }
});

test('an expired or reversed lookup clock cannot authorize a callback', async () => {
  const { request, row } = example();
  for (const observedAt of [99, 110, 111]) {
    let clock = 100;
    const policy = createLaunchOfficePolicy({ binding: request.binding, ruleVersion,
      now: () => clock, timeoutMs: 10, readReview: async () => {
        clock = observedAt;
        return { ...row, observedAt, validUntil: 500 };
      } });
    assert.equal(await policy.resolveEligibility(request), null);
  }
});

test('a callback decision cannot discard an existing transfer outcome', async () => {
  const { request, row } = example();
  for (const history of [{ acceptedAt: 97 }, { answeredBy: 'voicemail' },
    { disconnectedAt: 98 }, { connection: 'active' }, { transferAttemptId: 'previous' }]) {
    const policy = createLaunchOfficePolicy({ binding: request.binding, ruleVersion, now,
      readReview: async () => ({ ...row, ...history }) });
    assert.ok(await policy.resolveEligibility(request) === null, Object.keys(history)[0]);
  }
});

test('approved transfers, ambiguous outcomes and danger never default to ordinary send', async () => {
  const { request, row } = example();
  const { review } = createLaunchOfficePolicy({ binding: request.binding, now, ruleVersion, readReview: async () => row });
  Object.assign(row, { nextAction: 'warm_transfer', transferApproved: true,
    transferDestinationId: row.officeDestinationId });
  for (const [transfer, disposition] of [['unattempted', 'review_warm_transfer'], ['uncertain', 'reconcile_transfer'],
    ['connected', 'reconcile_transfer'], ['unavailable', 'hold']]) {
    row.transfer = transfer;
    assert.deepEqual(await review(request), { disposition, eligibility: null });
  }
  row.callbackFallbackApproved = true;
  assert.equal((await review(request)).disposition, 'callback');
  row.transferDestinationId = 'elsewhere';
  assert.equal((await review(request)).disposition, 'hold');
  row.transferDestinationId = row.officeDestinationId;
  row.urgency = 'urgent';
  assert.equal((await review(request)).eligibility.status, 'urgent_destination_unavailable');
  Object.assign(row, { nextAction: 'callback', transfer: 'unattempted' });
  assert.deepEqual(await review(request), { disposition: 'review_on_call_escalation', eligibility: null });
  row.office = 'unavailable';
  assert.equal((await review(request)).eligibility.status, 'urgent_destination_unavailable');
  Object.assign(row, { urgency: 'immediate_danger', coverage: 'needs_clarification', callbackConfirmed: false });
  assert.deepEqual(await review(request), { disposition: 'safety_escalation', eligibility: null });
});

function handoff(company = 'A') {
  const { request, row } = example(company);
  const transferAttemptId = 'attempt-' + company;
  Object.assign(row, { nextAction: 'warm_transfer', transferApproved: true, callbackFallbackApproved: true,
    transfer: 'connected', transferAttemptId, transferDestinationId: row.officeDestinationId,
    connectedAt: 90, observedAt: 100, validUntil: 500 });
  const proof = { binding: structuredClone(row.binding), ruleVersion, operationKey: row.operationKey,
    payloadDigest: row.payloadDigest, transferAttemptId, transferDestinationId: row.transferDestinationId,
    connectedAt: 90, acceptedAt: 95, observedAt: 100, validUntil: 200,
    answeredBy: 'human', status: 'accepted', connection: 'active' };
  const policy = overrides => createLaunchOfficePolicy({ binding: request.binding, ruleVersion, now,
    readReview: async () => row, readAcceptance: async () => [proof], ...overrides });
  return { request, row, proof, policy };
}

const accepted = { disposition: 'human_accepted', eligibility: null };
const reconcile = { disposition: 'reconcile_transfer', eligibility: null };

test('only the human response to this company and exact transfer can complete a handoff', async () => {
  const a = handoff(), b = handoff('B');
  const lookups = [];
  const readAcceptance = async (key, signal) => {
    lookups.push({ key, signal });
    return [key.transferAttemptId === a.proof.transferAttemptId ? a.proof : b.proof];
  };
  for (const visit of [a, b]) {
    const policy = visit.policy({ readAcceptance });
    assert.deepEqual(await policy.review(visit.request), accepted);
    const { key, signal } = lookups.at(-1);
    assert.ok(signal instanceof AbortSignal && Object.isFrozen(key) && Object.isFrozen(key.binding));
    const { binding, operationKey, payloadDigest, transferAttemptId } = visit.proof;
    assert.deepEqual(key, { binding, operationKey, payloadDigest, ruleVersion, transferAttemptId });
    assert.equal(await policy.resolveEligibility(visit.request), null);
  }
  const foreign = a.policy({ readAcceptance: async () => [b.proof] });
  assert.deepEqual(await foreign.review(a.request), reconcile);
  assert.equal(await foreign.resolveEligibility(a.request), null);
});

test('a carrier answer, voicemail, stale proof or any ambiguous attempt cannot release a callback', async () => {
  const { request, proof, policy, row } = handoff();
  for (const change of [
    { binding: { ...proof.binding, companyId: 'B' } }, { binding: { ...proof.binding, configurationVersion: 'c2' } },
    { transferDestinationId: 'office-B' }, { transferAttemptId: 'attempt-B' }, { ruleVersion: 'synthetic-2' },
    { operationKey: 'launch_' + 'b'.repeat(64) }, { payloadDigest: 'a'.repeat(64) }, { connectedAt: 91 },
    { answeredBy: 'voicemail' }, { answeredBy: 'machine' }, { status: 'declined' }, { status: 'revoked' },
    { connection: 'disconnected' }, { acceptedAt: 89 }, { acceptedAt: 90 }, { acceptedAt: 101 },
    { observedAt: 99 }, { observedAt: 101 }, { validUntil: 100 }, { disconnectedAt: 96 },
  ]) {
    const review = policy({ readAcceptance: async () => [{ ...proof, ...change }] });
    assert.deepEqual(await review.review(request), reconcile, Object.keys(change)[0]);
  }
  for (const readAcceptance of [undefined, async () => [], async () => [proof, proof],
    async () => Object.assign([proof], { complete: false }),
    async () => { throw Error('synthetic reader unavailable'); }]) {
    assert.deepEqual(await policy({ readAcceptance }).review(request), reconcile);
  }
  for (const transfer of ['uncertain', 'voicemail', 'machine', 'disconnected', 'unavailable', 'unattempted']) {
    row.transfer = transfer;
    assert.deepEqual(await policy().review(request), reconcile);
  }
  row.nextAction = 'callback';
  assert.equal(await policy().resolveEligibility(request), null);
});

test('conflicting connection history and a changed acceptance never qualify a fallback or completed handoff', async () => {
  const { row, request, proof, policy } = handoff();
  for (const change of [{ answeredBy: 'voicemail' }, { disconnectedAt: 96 }, { transferAttemptId: '' },
    { transferAttemptId: undefined }, { connectedAt: 101 }, { connectedAt: undefined }]) {
    const changed = policy({ readReview: async () => ({ ...row, ...change }) });
    assert.deepEqual(await changed.review(request), reconcile);
  }
  const original = structuredClone(row);
  let reviews = 0;
  const changed = policy({ readReview: async () => {
    if (++reviews === 2) proof.status = 'revoked';
    return row;
  } });
  assert.deepEqual(await changed.review(request), reconcile);
  assert.deepEqual(row, original);
  row.transfer = 'unavailable';
  delete row.connectedAt;
  assert.deepEqual(await policy().review(request), reconcile);
});

test('an immediate response outside its read deadline cannot certify a transfer', async () => {
  for (const stall of ['acceptance', 'final']) {
    const { request, policy, proof, row } = handoff();
    let clock = 100, visits = 0;
    const office = policy({ now: () => clock, timeoutMs: 10,
      readReview: async () => {
        if (++visits === 2 && stall === 'final') clock += 11;
        return { ...row, observedAt: clock };
      },
      readAcceptance: async () => {
        if (stall === 'acceptance') clock += 11;
        return [{ ...proof, observedAt: clock }];
      } });
    assert.deepEqual(await office.review(request), reconcile);
  }
});

test('a slow acceptance cannot outlive its evidence, permission, active connection or safety decision', async () => {
  for (const change of [{ permission: 'revoked' }, { service: 'paused' }, { consentVerified: false },
    { transfer: 'unavailable' }, { transferAttemptId: 'replacement' }, { connectedAt: 91 },
    { callbackConfirmed: false }, { transferApproved: false }, { office: 'unavailable' },
    { nextAction: 'callback' }, { observedAt: 99 }, { urgency: 'immediate_danger' }]) {
    const { request, row, policy } = handoff();
    let reads = 0;
    const result = await policy({ readReview: async () => ++reads === 1 ? row : { ...row, ...change } }).review(request);
    assert.equal(reads, 2);
    assert.equal(result.eligibility, null);
    assert.notEqual(result.disposition, 'human_accepted');
    if (change.urgency) assert.equal(result.disposition, 'safety_escalation');
  }
  const { request, row, policy } = handoff();
  for (const at of [99, 200, 500]) {
    let clock = 100, reads = 0;
    const check = policy({ now: () => clock, readReview: async () => {
      if (++reads === 2) clock = at;
      return row;
    } });
    assert.deepEqual(await check.review(request), reconcile);
  }
  let signal;
  const timeout = policy({ timeoutMs: 10, readAcceptance: async (_, active) => {
    signal = active;
    return new Promise(() => {});
  } });
  assert.deepEqual(await timeout.review(request), reconcile);
  assert.equal(signal.aborted, true);
});
