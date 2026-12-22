'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('../../../../revenue-desk-release/test/helpers/offline-guard');
const guard = installOfflineGuard();
const { privateCallLedgerFixture } = require('./helpers/private-call-ledger-fixture');
const { buildFreeTestReport } = require('../../../tools/build-free-test-report');
const { reviewCallOutcomes } = require('../../../tools/opportunity-value');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require('../lib/report-attempt-budget');
const { canonicalJson, sha256 } = require('../lib/facts');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const key = label => sha256('synthetic-outcome:' + label);
const pin = review => sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review }));
const held = { code: 'OUTCOME_REVIEW_REQUIRED', message: 'OUTCOME_REVIEW_REQUIRED' };

async function emptyLedger() {
  const { fixture: reportInput, refreshDigests, NOW } = require('./helpers/free-test-report-fixture');
  const { scopeInventoryDigest } = require('../../../tools/evaluate-dashboard-pre-render-gate');
  const { queryClientCallDetails } = require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/reporting');
  const { runtimeFixture } = require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/test/runtime-fixture');
  const { store, config } = runtimeFixture();
  const snapshot = await queryClientCallDetails(store, config, 'client_A', 'deployment_A', NOW);
  const input = reportInput(true);
  const scope = input.evidence.scopes[0];
  const identity = { CLIENT_KEY: snapshot.clientKey, DEPLOYMENT_KEY: snapshot.deploymentKey };
  for (const fact of [input.deployment, input.finalResult]) Object.assign(fact, identity,
    { RECORD_KEY: snapshot.deploymentKey, CONFIGURATION_VERSION: snapshot.configurationVersionId });
  Object.assign(scope, identity);
  const digest = scopeInventoryDigest([scope]);
  input.evidence.scope_inventory.catalyst_scope_digest = digest;
  input.evidence.scope_inventory.analytics_scope_digest = digest;
  input.approval.approved_scope_inventory_digest = digest;
  refreshDigests(input);
  return { input, snapshot, now: NOW };
}

async function fixture(analyses = [{}, {}, { outcome: 'existing_customer' }, { outcome: 'spam' }]) {
  const { input, snapshot: details, now } = await (analyses.length ? privateCallLedgerFixture(analyses) : emptyLedger());
  const at = offset => new Date(now + offset).toISOString();
  const types = input.evidence.scopes[0].analytics_readback.record_types;
  let demand = 0;
  const calls = details.rows.map(({ fact, sourceVersion }, index) => {
    const kind = fact.OUTCOME === 'potential_job' ? (++demand === 1 ? 'new_request' : 'repeat')
      : fact.OUTCOME === 'existing_customer' ? 'existing_update'
        : fact.OUTCOME === 'spam' ? 'spam' : 'unsuitable';
    const grouped = ['new_request', 'repeat'].includes(kind);
    return { callKey: fact.CALL_KEY, kind, sourceVersion, intentReference: key('intent' + index),
      callbackRequested: kind === 'new_request' || kind === 'existing_update',
      requestKind: grouped ? 'new_service_request' : kind === 'existing_update' ? 'existing_job_follow_up' : 'unknown',
      groupKey: grouped ? key('service') : null };
  });
  const review = { status: 'reviewed',
    rowsets: Object.fromEntries(Object.entries(types).map(([type, value]) => [type, value.rowset_digest])),
    reviewedAt: at(0), reviewerReference: key('reviewer'), calls, confirmations: [] };
  function event(kind, id, callKind = 'new_request', changes = {}) {
    const ledger = ['collected', 'invoiced'].includes(kind);
    return { recordKey: key('record-' + id), evidenceReference: key('event-' + id),
      callKey: calls.find(row => row.kind === callKind).callKey, kind, revision: 1, previous: null,
      observedAt: at(-5000), status: 'confirmed', source: ledger ? 'customer_ledger' : 'customer_crm',
      ...(ledger ? { amountMinorUnits: 12500, currency: 'USD' } : {}), ...changes };
  }
  function revise(row, changes) {
    return { ...row, evidenceReference: key(row.evidenceReference), revision: row.revision + 1,
      observedAt: at(-5000 + row.revision), previous: row.evidenceReference, ...changes };
  }
  const source = { bindingVerified: true, historyComplete: true, observedAt: now, review };
  const permission = () => ({ approved: true, bindingVerified: true, reviewDigest: pin(review),
    authorizerReference: key('authorizer'), purpose: 'private_financial_outcomes', observedAt: now, expiresAt: now + 1000 });
  const history = [];
  async function run(changes = {}, request = {}) {
    const budget = createReportAttemptBudget({ timeoutMs: 2500, limits: REPORT_ATTEMPT_MAXIMUMS });
    const read = (name, value) => async options => {
      assert.deepEqual(Object.keys(options), ['signal']);
      assert.equal(options.signal, budget.signal);
      history.push(name);
      return value;
    };
    try {
      return await reviewCallOutcomes({ input, details, budget, ...request }, { now: () => now,
        reviewDigest: pin(review), readOutcomes: read('review', source), ...changes });
    } finally { budget.close(); }
  }
  const approved = (patch = {}) => run({ readFinancialPermission: async () => {
    history.push('permission');
    return { ...permission(), ...patch };
  } });
  return { input, details, now, at, calls, review, source, event, revise, history, run, approved, permission };
}

test('four connected calls can represent one new opportunity, one repeat and two callback requests', async () => {
  const f = await fixture();
  const original = buildFreeTestReport(f.input, f.now, f.details);
  const summary = await f.run();
  assert.deepEqual(summary, { capturedCalls: 4, spamCalls: 1, staffTestCalls: 0, unsuitableCalls: 0,
    existingUpdates: 1, repeatCalls: 1, unclassifiedCalls: 0, qualifiedOpportunities: 1, callbackRequests: 2,
    completedCallbacks: null, completedFollowUps: null, confirmedBookings: null, recoveredJobs: null,
    invoiced: null, collected: null });
  assert.deepEqual(f.history, ['review']);
  assert.ok(Object.isFrozen(summary));
  assert.deepEqual(buildFreeTestReport(f.input, f.now, f.details), original);
  assert.equal(original.duringTest.handoff.completedCallbackCalls, null);
});

test('a verified empty cohort has no opportunities and does not imply zero revenue', async () => {
  const f = await fixture([]);
  const empty = await f.run();
  assert.equal(empty.capturedCalls, 0);
  assert.equal(empty.qualifiedOpportunities, 0);
  assert.equal(empty.collected, null);
  f.input.evidence.scopes[0].analytics_readback.record_types.call.empty_source_verified = false;
  await assert.rejects(f.run(), held);
});

test('staff and unsuitable calls cannot create demand and an unknown review keeps totals open', async () => {
  const f = await fixture([{}, { outcome: 'unsupported_service' }, { outcome: 'out_of_area' }]);
  const sample = f.calls.find(row => row.kind === 'new_request');
  Object.assign(sample, { kind: 'staff_test', callbackRequested: false, groupKey: null });
  const result = await f.run();
  assert.equal(result.qualifiedOpportunities, 0);
  assert.equal(result.staffTestCalls, 1);
  assert.equal(result.unsuitableCalls, 2);
  Object.assign(sample, { kind: 'unknown', callbackRequested: null });
  assert.equal((await f.run()).qualifiedOpportunities, null);
  assert.equal((await f.run()).callbackRequests, null);
});

test('an explicit callback can be completed outside service coverage without crediting a job', async () => {
  for (const outcome of ['out_of_area', 'unsupported_service', 'unresolved']) {
    const f = await fixture([{ outcome, request_kind: 'new_service_request' }]);
    const kind = outcome === 'unresolved' ? 'unknown' : 'unsuitable';
    Object.assign(f.calls[0], { kind, requestKind: 'new_service_request', callbackRequested: true });
    f.review.confirmations = [f.event('callback_completed', 'response', kind)];
    const summary = await f.run();
    assert.equal(summary.callbackRequests, 1);
    assert.equal(summary.completedCallbacks, 1);
    assert.equal(summary.completedFollowUps, 1);
    assert.equal(summary.qualifiedOpportunities, kind === 'unknown' ? null : 0);
    for (const type of ['booked', 'attributed_job_completed', 'invoiced', 'collected']) {
      f.review.confirmations = [f.event(type, 'credit', kind)];
      await assert.rejects(f.approved(), held);
    }
  }
});

test('an existing job cannot become new demand by substituting intent or copying the private snapshot', async () => {
  const f = await fixture([{ request_kind: 'existing_job_follow_up', bookable_opportunity: false }]);
  assert.equal(f.input.calls[0].OUTCOME, 'potential_job');
  assert.equal(JSON.stringify(f.details).includes('existing_job_follow_up'), false);
  await assert.rejects(f.run(), held);
  Object.assign(f.calls[0], { kind: 'existing_update', groupKey: null, requestKind: 'existing_job_follow_up' });
  assert.equal((await f.run()).qualifiedOpportunities, 0);
  for (const details of [{ ...f.details }, structuredClone(f.details)]) {
    await assert.rejects(f.run({}, { details }), held);
  }
  f.review.confirmations = [f.event('collected', 'payment', 'existing_update')];
  await assert.rejects(f.approved(), held);
});

test('each contractor outcome requires its own record and repeated calls cannot multiply jobs', async () => {
  const f = await fixture();
  const confirmations = f.review.confirmations;
  confirmations.push(f.event('callback_completed', 'callback'), f.event('follow_up_completed', 'follow-up'),
    f.event('follow_up_completed', 'update', 'existing_update'));
  const callbacks = await f.run();
  assert.equal(callbacks.completedCallbacks, 1);
  assert.equal(callbacks.completedFollowUps, 2);
  assert.equal(callbacks.confirmedBookings, null);
  confirmations.push(f.event('booked', 'booking'));
  assert.equal((await f.run()).recoveredJobs, null);
  confirmations.push(f.event('attributed_job_completed', 'job'), f.event('attributed_job_completed', 'repeat', 'repeat'));
  const complete = await f.run();
  assert.equal(complete.recoveredJobs, 1);
  assert.equal(complete.collected, null);
});

test('all rowsets, current source versions, unabridged membership and explicit intent are mandatory', async () => {
  const f = await fixture();
  const original = structuredClone(f.review);
  const request = f.review.calls.find(row => row.kind === 'new_request');
  const initial = pin(f.review);
  request.callbackRequested = false;
  await assert.rejects(f.run({ reviewDigest: initial }), held);
  for (const change of [
    r => { r.status = 'pending'; }, r => { r.calls.pop(); }, r => { r.calls[0].sourceVersion++; },
    r => { r.calls[0] = r.calls[1]; }, r => { r.calls[0].intentReference = r.calls[0].callKey; },
    r => { r.calls[0].intentReference = r.calls[1].intentReference; },
    r => { r.calls.find(row => row.kind === 'new_request').requestKind = 'unknown'; },
    r => { r.calls.find(row => row.kind === 'repeat').kind = 'new_request'; },
    r => { r.calls.find(row => row.kind === 'repeat').groupKey = key('different'); },
    r => { r.calls.find(row => row.kind === 'spam').kind = 'unknown'; },
    r => { r.reviewedAt = f.at(-1); }, r => { r.reviewedAt = f.at(1); },
    ...Object.keys(original.rowsets).map(type => r => { r.rowsets[type] = key('old'); }),
  ]) {
    Object.assign(f.review, structuredClone(original));
    change(f.review);
    await assert.rejects(f.run(), held);
  }
  Object.assign(f.review, original);
  await assert.rejects(f.run({}, { details: structuredClone(f.details) }), held);
  f.input.calls.push(f.input.calls[0]);
  await assert.rejects(f.run(), held);
});

test('a private review cannot credit an unmatched callback, receipt, invoice or response before the call ended', async () => {
  const f = await fixture();
  for (const event of [
    f.event('callback_completed', 'x', 'repeat'), f.event('booked', 'x', 'existing_update'),
    f.event('follow_up_completed', 'x', 'spam'), f.event('notification_accepted', 'x'),
    f.event('callback_completed', 'x', undefined, { source: 'mail' }),
    f.event('booked', 'x', undefined, { observedAt: f.at(-90000) }),
    f.event('collected', 'x', undefined, { source: 'customer_crm' }),
    f.event('invoiced', 'x', undefined, { amountMinorUnits: 1.5 }),
  ]) {
    f.review.confirmations = [event];
    await assert.rejects(f.approved(), held);
  }
  assert.equal(f.history.includes('permission'), false);
});

test('financial reporting requires an independent current grant for the exact reviewed history', async () => {
  const f = await fixture();
  f.review.confirmations.push(f.event('collected', 'payment'));
  await assert.rejects(f.run(), held);
  for (const patch of [{ approved: false }, { bindingVerified: false }, { observedAt: f.now - 1 },
    { expiresAt: f.now }, { purpose: 'estimate' }, { authorizerReference: f.review.reviewerReference },
    { reviewDigest: key('different') }]) await assert.rejects(f.approved(patch), held);
  const prior = f.permission();
  f.review.confirmations.push(f.event('invoiced', 'invoice'));
  await assert.rejects(f.approved(prior), held);
  const result = await f.approved();
  assert.equal(result.recoveredJobs, null);
  assert.equal(result.completedCallbacks, null);
  assert.ok(!JSON.stringify(result).includes(f.calls[0].callKey));
});

test('corrections replace the same source record once, reversal removes it and currencies stay separate', async () => {
  const f = await fixture();
  const sale = f.event('invoiced', 'invoice');
  const corrected = f.revise(sale, { amountMinorUnits: 11000 });
  const payment = f.event('collected', 'payment', 'repeat');
  f.review.confirmations.push(sale, corrected, payment,
    f.event('invoiced', 'other', undefined, { currency: 'EUR', amountMinorUnits: 0 }));
  const result = await f.approved();
  assert.deepEqual(result.invoiced, [{ currency: 'EUR', amountMinorUnits: 0 }, { currency: 'USD', amountMinorUnits: 11000 }]);
  assert.deepEqual(result.collected, [{ currency: 'USD', amountMinorUnits: 12500 }]);
  assert.ok(Object.isFrozen(result.invoiced[0]));
  f.review.confirmations.push(f.revise(payment, { status: 'reversed' }));
  assert.equal((await f.approved()).collected, null);
});

test('a reversal arriving during permission lookup invalidates the earlier amount', async () => {
  const f = await fixture();
  const payment = f.event('collected', 'received');
  f.review.confirmations = [payment];
  await assert.rejects(f.run({ readFinancialPermission() {
    const grant = f.permission();
    f.review.confirmations.push(f.revise(payment, { status: 'reversed' }));
    return grant;
  } }), held);
  assert.deepEqual(f.history, ['review', 'review']);
});

test('revocation or grant substitution during history recheck blocks financial disclosure', async () => {
  for (const patch of [{ approved: false }, { authorizerReference: key('other') },
    { expiresAt: 1 }, { expiresAt: Number.MAX_SAFE_INTEGER }, { purpose: 'estimate' },
    { reviewDigest: key('another') }, { bindingVerified: false }]) {
    const f = await fixture();
    f.review.confirmations = [f.event('invoiced', 'invoice')];
    let reads = 0, permissions = 0;
    const grant = f.permission();
    await assert.rejects(f.run({
      readOutcomes() {
        if (++reads === 2) Object.assign(grant, patch);
        return f.source;
      },
      readFinancialPermission() { permissions++; return grant; },
    }), held);
    assert.deepEqual([reads, permissions], [2, 2]);
  }
});

test('replays, conflicting revisions, cross-call corrections and unsafe totals all hold', async () => {
  const f = await fixture();
  const first = f.event('collected', 'one');
  const second = f.event('collected', 'two');
  const reversed = f.revise(first, { status: 'reversed' });
  for (const sequence of [[first, first], [first, { ...second, evidenceReference: first.evidenceReference }],
    [first, { ...second, recordKey: first.recordKey }], [reversed], [first, reversed, f.revise(reversed)],
    [first, f.revise(first, { revision: 3 })], [first, f.revise(first, { previous: key('other') })],
    [first, f.revise(first, { callKey: f.calls.find(row => row.kind === 'repeat').callKey })],
    [first, f.revise(first, { currency: 'EUR' })], [first, f.revise(first, { kind: 'invoiced' })],
    [first, { ...reversed, amountMinorUnits: 500 }], [first, { ...second, amountMinorUnits: Number.MAX_SAFE_INTEGER }]]) {
    f.review.confirmations = sequence;
    await assert.rejects(f.approved(), held);
  }
});

test('cancellation, stale reads, changed source and private errors cannot expose a result', async () => {
  const f = await fixture();
  for (const readOutcomes of [() => ({ ...f.source, observedAt: f.now - 1 }),
    () => ({ ...f.source, bindingVerified: false }), () => ({ ...f.source, historyComplete: false }),
    () => { throw new Error('private provider text'); }]) {
    await assert.rejects(f.run({ readOutcomes }), held);
  }
  const controller = new AbortController();
  const budget = createReportAttemptBudget({ signal: controller.signal, timeoutMs: 2500, limits: REPORT_ATTEMPT_MAXIMUMS });
  try {
    await assert.rejects(f.run({ readOutcomes() { controller.abort(); return new Promise(() => {}); } }, { budget }), held);
    assert.equal(budget.snapshot().source_read, 1);
  } finally { budget.close(); }
  f.review.confirmations = [f.event('invoiced', 'invoice')];
  await assert.rejects(f.run({ readFinancialPermission() {
    f.input.finalResult.CALLS_CAPTURED++;
    return f.permission();
  } }), held);
});
