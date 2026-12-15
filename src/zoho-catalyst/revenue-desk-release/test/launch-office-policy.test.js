'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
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

test('approved transfers, ambiguous outcomes and danger never default to ordinary send', async () => {
  const { request, row } = example();
  const { review } = createLaunchOfficePolicy({ binding: request.binding, now, ruleVersion, readReview: async () => row });
  Object.assign(row, { nextAction: 'warm_transfer', transferApproved: true,
    transferDestinationId: row.officeDestinationId });
  for (const [transfer, disposition] of [['unattempted', 'review_warm_transfer'], ['uncertain', 'reconcile_transfer'],
    ['connected', 'connected'], ['unavailable', 'hold']]) {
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
