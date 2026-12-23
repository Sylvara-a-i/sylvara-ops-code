'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { officeFixture, development, THURSDAY } = require('./helpers/office-follow-through');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { summarizeOffice, reviewPilotResults } = require('../lib/pilot-results-review');
const { assistedOfficeJourney } = require('./helpers/assisted-office-journey');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');
const { sha256, canonicalJson } = require('../../revenue-desk-analytics/functions/analytics_sync/lib/facts');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const key = value => sha256('fictional-review-' + value);
const held = /Results Review requires reconciliation/;
const paid = { ...development, profile: 'launch_v1' };

async function bookedOffice(t) {
  const { appointmentFixture } = require('./helpers/launch-appointment');
  const { locationFixture } = require('./helpers/launch-setup');
  const { createLaunchAppointment } = require('../lib/launch-appointment');
  const requestId = 'heater-estimate';
  const subject = { issueRef: 'heater-issue', intent: 'estimate', reason: 'heater' };
  let at = THURSDAY + 60000;
  const site = locationFixture({ companyId: paid.companyId, locationId: paid.locationId, now: () => at });
  const setup = await site.verify();
  const connectedAt = at - 44000;
  const a = appointmentFixture({ ...setup.appointments, coverage: setup.coverage, logicalRequestId: requestId,
    intent: subject.intent, issueRef: subject.issueRef, nowMs: connectedAt, connectedAtMs: connectedAt });
  a.clock.now = at;
  t.after(a.close);
  const workflow = createLaunchAppointment({ ...a.config, setup });
  const saved = await workflow.select(a.selection(await workflow.offer(a.request)));
  assert.equal(saved.outcome, 'booked');
  at += 100;
  a.clock.now = at;
  a.endCall();
  const f = officeFixture({ scope: setup.scope, requestId, now: () => at,
    ownerId: setup.ownerId, backupOwnerId: setup.backupOwnerId });
  Object.assign(f.source, { lineRef: setup.coverage.mainRef, scheduleRef: setup.coverage.routeRef });
  Object.assign(f.source.calls[0], { connectedAt, connectedMs: at - connectedAt });
  Object.assign(f.source.calls[0].details, subject, { saveStatus: 'pending_readback', bookingOperationKey: saved.operationKey });
  const join = read => createOfficeFollowThrough({ ...f.config, readBookings: async () => ({
    scope: setup.scope, periodId: f.source.periodId, observedAt: at, validUntil: at + 60000,
    access: 'approved', bookings: [await read()] }) });
  const reader = join(() => workflow.reconcile(a.request));
  return { a, f, subject, saved, join, reader, advance(ms) { at += ms; a.clock.now = at; } };
}

test('the office cannot credit another call or a choice made after the caller left', async t => {
  const { f, reader } = await bookedOffice(t);
  const [call] = f.source.calls;
  for (const patch of [{ callId: 'different' }, { connectedMs: 44000 }, { connectedMs: 41000 }]) {
    f.source.calls[0] = { ...call, ...patch };
    const view = await reader.snapshot();
    assert.equal(summarizeOffice(view).unverifiedSaves, 1);
    assert.equal(summarizeOffice(view).verifiedAiBookings, 0);
    assert.equal(view.unresolved[0].nextStep, 'review');
    assert.equal(view.callbacks.length, 0);
  }
});

test('a conflicting handoff leaves one accountable review even when both saves can be read', async t => {
  const { f, reader, a } = await bookedOffice(t);
  for (const transferResult of ['pending_readback', 'uncertain', 'failed', 'blocked']) {
    const details = f.source.calls[0].details;
    details.transferResult = transferResult;
    if (transferResult === 'pending_readback') details.transferAttemptId = 'unsettled';
    else delete details.transferAttemptId;
    const view = await reader.snapshot();
    assert.equal(summarizeOffice(view).verifiedAiBookings, 0);
    assert.equal(summarizeOffice(view).unverifiedSaves, 1);
    assert.equal(view.unresolved.length, 1);
    assert.equal(view.unresolved[0].ownerId, a.config.ownerId);
    assert.equal(view.unresolved[0].nextStep, 'review');
    assert.equal(view.callbacks.length, 0);
  }
  assert.deepEqual(a.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('a paid owner review separates verified AI and office bookings, unclaimed work, unknown and closed requests', async t => {
  const { f, saved, join, reader, advance } = await bookedOffice(t);
  for (const requestId of ['office', 'unknown', 'closed', 'open', 'unassigned']) {
    f.source.calls.push(f.call(requestId, 'service_request', { requestId, issueRef: requestId,
      ...(requestId === 'unassigned' ? { ownerId: null } : {}) }));
  }
  f.adjust({ action: 'office_booking', requestId: 'office', source: 'customer_fsm', appointmentRef: 'staff-visit' });
  f.adjust({ action: 'close', requestId: 'closed' });
  f.adjust({ action: 'unknown', requestId: 'unknown' });
  const view = await reader.snapshot();
  const summary = summarizeOffice(view);
  assert.equal(summary.eligibleRequests, 6);
  assert.equal(summary.verifiedAiBookings, 1);
  assert.equal(summary.bookedByOffice, 1);
  assert.equal(summary.closedWithoutBooking, 1);
  assert.equal(summary.openCallbacks, 1);
  assert.equal(summary.unknownOutcomes, 2);
  assert.equal(summary.unassigned, 1);
  assert.equal(summary.collections, null);
  assert.equal(view.requests.find(r => r.bookingStatus === 'verified_ai').intent, 'estimate');
  assert.equal(JSON.stringify(summary).includes('staff-visit'), false);
  assert.throws(() => summarizeOffice(structuredClone(view)), held);
  await assert.rejects(join(() => structuredClone(saved)).snapshot(), /Office evidence/);
  advance(1);
  await assert.rejects(join(() => saved).snapshot(), /Office evidence/);
  assert.equal(await reader.isCurrent(view), true);
  f.source.calls[0].details.bookingOperationKey = 'different';
  await assert.rejects(reader.snapshot(), /Office evidence/);
});

test('a technically verified appointment without the installed release cannot credit this location', async t => {
  const { appointmentFixture } = require('./helpers/launch-appointment');
  const { createPairingExercise, isVerifiedBooking } = require('../lib/launch-appointment');
  const { a, f, saved, subject, reader, join } = await bookedOffice(t);
  const replay = await createPairingExercise(a.config).reconcile(a.request);
  assert.equal(isVerifiedBooking(replay), false);
  await assert.rejects(join(() => replay).snapshot(), /Office evidence/);
  // Even a valid standalone pair with the same identifiers lacks this
  // installation's independently checked location and routing approval.
  const separate = appointmentFixture({ ...a.config, ...a.request, intent: subject.intent, issueRef: subject.issueRef });
  t.after(separate.close);
  const unbound = createPairingExercise(separate.config);
  const receipt = await unbound.select(separate.selection(await unbound.offer(separate.request)));
  assert.ok(isVerifiedBooking(receipt));
  assert.equal(receipt.operationKey, saved.operationKey);
  await assert.rejects(join(() => receipt).snapshot(), /Office evidence/);
  for (const field of ['lineRef', 'scheduleRef']) {
    const saved = f.source[field];
    f.source[field] = 'different-release';
    await assert.rejects(reader.snapshot(), /Office evidence/);
    f.source[field] = saved;
  }
  assert.equal(summarizeOffice(await reader.snapshot()).verifiedAiBookings, 1);
  assert.deepEqual(a.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('a repeat about the booked estimate joins the original, while a different issue or contact holds without writes', async t => {
  const { a, f, subject, reader, advance } = await bookedOffice(t);
  const before = await reader.snapshot();
  const original = before.requests[0];
  assert.equal(original.bookingStatus, 'verified_ai');
  assert.equal(original.reason, 'heater');
  advance(2000);
  const repeat = f.call('repeat', 'service_request', subject, { connectedAt: THURSDAY + 60100, connectedMs: 1000 });
  f.source.calls.push(repeat);
  const updated = await reader.snapshot();
  assert.equal(updated.requests.length, 1);
  assert.deepEqual(updated.requests[0].callIds, ['first', 'repeat']);
  assert.equal(updated.requests[0].appointmentRef, original.appointmentRef);
  assert.equal(summarizeOffice(updated).verifiedAiBookings, 1);
  assert.equal(updated.callbacks.length, 0);
  for (const patch of [{ contactRef: 'other' }, { sourceRevision: 'revision-two' }, { issueRef: 'other' }]) {
    const prior = repeat.details;
    repeat.details = { ...prior, ...patch };
    await assert.rejects(reader.snapshot(), /Office evidence/);
    repeat.details = prior;
  }
  f.source.calls.pop();
  const initial = f.source.calls[0];
  for (const patch of [{ reason: 'drain' }, { intent: 'service' }, { issueRef: 'drain-issue' },
    { sourceRevision: 'revision-two' }, { contactRef: 'other' }, { contactRef: null, contactStatus: 'declined' }]) {
    const prior = initial.details;
    initial.details = { ...prior, ...patch };
    await assert.rejects(reader.snapshot(), /Office evidence/);
    initial.details = prior;
  }
  f.adjust({ action: 'correct_contact', contactRef: 'changed' });
  await assert.rejects(reader.snapshot(), /Office evidence/);
  f.adjust({ action: 'correct_contact', contactRef: original.contactRef });
  await assert.rejects(reader.snapshot(), /Office evidence/);
  assert.deepEqual(a.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

// Unit-only closure answers exercise the positive review contract. The
// connected gateway journey explicitly lacks an original-line observation.
async function pilot(quiet = false) {
  const { f, input, details, review, fixture, outcomes, activation } =
    await assistedOfficeJourney(quiet ? 'quiet' : 'elapsed');
  const now = fixture.now();
  const { scope, periodId, lineRef, scheduleRef, startAt, endAt } = f.source;
  const closure = { scope, periodId, lineRef, scheduleRef, access: 'approved', validUntil: now + 60000,
    observedAt: now, clientKey: input.deployment.CLIENT_KEY, deploymentKey: input.deployment.DEPLOYMENT_KEY,
    verifiedActivationAt: startAt, stoppedAt: endAt,
    originalRouteRef: key('original-route'), restoredRouteRef: key('original-route'),
    approvedInventory: input.approval.approved_scope_inventory_digest,
    deploymentId: activation.deploymentId, configurationVersion: activation.configurationVersion,
    dealId: activation.crmDealId, originalRecipientDigest: key('original-recipient'), manifestSha256: key('manifest'),
    settledAt: now, restorationVerifiedAt: now, capacity: 'available',
    connectedMs: input.calls.reduce((sum, fact) => sum + fact.DURATION_MILLISECONDS, 0),
    comparison: { scope, lineRef, scheduleRef, startAt: startAt - 604800000, endAt: endAt - 604800000,
      evidenceClass: 'verified_business_records', connectedCalls: 4, eligibleRequests: 2, missedRequests: 1 } };
  // Shape accepted by the existing private delivery reader. This invented
  // snapshot has no transport, customer record, original line or permission.
  const destination = {
    binding: { clientId: activation.clientId, deploymentId: activation.deploymentId, dealId: activation.crmDealId,
      accountId: 'account', contactId: 'contact', configurationVersion: activation.configurationVersion,
      periodStart: input.deployment.ACTUAL_START_AT.slice(0, 10), periodEnd: input.deployment.STOPPED_AT.slice(0, 10) },
    nativeRelationshipEvidenceSha256: key('relationship'),
    recipient: { contactId: 'contact', explicitlySelected: true, verified: true, eligible: true, suppressed: null,
      suppressionStatus: 'provider_enforcement_pending', verificationDigest: key('original-recipient'),
      address: 'fictional@example.invalid', consentEvidenceDigest: key('consent'), preflightEvidenceDigest: key('check'),
      verifiedAt: startAt - 1000, expiresAt: now + 30000 },
    report: { completed: true, fresh: true, validated: true, generationKey: key('bundle'),
      sourceRevisionDigest: key('snapshot'), manifestSha256: key('manifest'), summary: { role: 'summary',
        generationKey: key('summary'), documentSha256: key('summary-file'), privateReceiptKey: key('receipt') } },
  };
  async function run(options = {}) {
    const budget = createReportAttemptBudget({ timeoutMs: 5000, limits: REPORT_ATTEMPT_MAXIMUMS });
    try {
      return await reviewPilotResults(await f.snapshot(), { input, details, budget }, {
        ...outcomes, readClosure: async () => closure,
        readSnapshot: async ({ dealId, signal }) => {
          assert.equal(signal.aborted, false);
          assert.equal(dealId, activation.crmDealId);
          return destination;
        },
        reviewDigest: sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review })),
        ...options });
    } finally { budget.close(); }
  }
  return { f, review, input, closure, destination, run };
}

test('the existing reconciled report and office trace yield one opportunity with no booking or forecast', async () => {
  const { run } = await pilot();
  const result = await run();
  assert.equal(result.totals.connectedCalls, 4);
  assert.equal(result.totals.eligibleRequests, 1);
  assert.equal(result.totals.repeatCalls, 1);
  assert.equal(result.totals.existingJobCalls, 1);
  assert.equal(result.totals.flaggedCalls, 1);
  assert.equal(result.totals.openCallbacks, 1);
  assert.equal(result.totals.bookedByOffice + result.totals.verifiedAiBookings, 0);
  assert.equal(result.completedJobs, null);
  assert.equal(result.completedCallbacks, null);
  assert.equal(result.revenueForecast, null);
  assert.equal(result.recommendation, 'gather_more_evidence');
});

test('the call breakdown includes out-of-area work without adding it to booking or callback counts', async () => {
  const f = officeFixture();
  f.source.calls.push(f.call('outside', 'unsuitable', {
    issueRef: 'outside', requestId: 'outside', eligibility: 'outside_area',
  }));
  const totals = summarizeOffice(await f.snapshot());
  assert.equal(totals.unsuitableCalls, 1);
  assert.equal(totals.eligibleRequests, 1);
  assert.equal(totals.openCallbacks, 1);
  assert.equal(totals.connectedCalls, totals.eligibleRequests + totals.repeatCalls + totals.existingJobCalls
    + totals.flaggedCalls + totals.unsuitableCalls + totals.unclassifiedCalls);
});

test('a completed callback needs reconciliation with an open request unless the office reopened it later', async () => {
  const { f, review, run } = await pilot();
  const at = Date.parse(review.reviewedAt);
  const complete = { kind: 'callback_completed', recordKey: key('returned'), evidenceReference: key('callback-event'),
    callKey: review.calls.find(row => row.kind === 'new_request').callKey, revision: 1, previous: null,
    observedAt: new Date(at - 1000).toISOString(), status: 'confirmed', source: 'customer_crm' };
  review.confirmations.push(complete);
  await assert.rejects(run(), held);
  f.adjust({ action: 'close', at: at - 900 });
  const closed = await run();
  assert.equal(closed.completedCallbacks, 1);
  assert.equal(closed.totals.openCallbacks, 0);
  f.adjust({ action: 'reopen', at: at - 500 });
  const followUp = await run();
  assert.equal(followUp.completedCallbacks, 1);
  assert.equal(followUp.totals.openCallbacks, 1);
  complete.observedAt = review.reviewedAt;
  await assert.rejects(run(), held);
});

test('a reversal or a callback on an existing visit leaves the service callback untouched', async () => {
  const { review, run } = await pilot();
  const at = Date.parse(review.reviewedAt);
  const complete = { kind: 'callback_completed', recordKey: key('returned'), evidenceReference: key('callback-event'),
    callKey: review.calls.find(row => row.kind === 'new_request').callKey, revision: 1, previous: null,
    observedAt: new Date(at - 1000).toISOString(), status: 'confirmed', source: 'customer_crm' };
  review.confirmations.push(complete, { ...complete, revision: 2, status: 'reversed', observedAt: review.reviewedAt,
    evidenceReference: key('callback-reversed'), previous: complete.evidenceReference });
  assert.equal((await run()).completedCallbacks, null);
  review.confirmations.push({ ...complete, recordKey: key('update'), evidenceReference: key('update-event'),
    callKey: review.calls.find(row => row.kind === 'existing_update').callKey });
  const separated = await run();
  assert.equal(separated.completedCallbacks, 1);
  assert.equal(separated.totals.openCallbacks, 1);
});

test('a staff booking after a test needs the same customer record in the reviewed Analytics history', async () => {
  const { f, review, run } = await pilot();
  const appointmentRef = key('staff-appointment');
  const at = Date.parse(review.reviewedAt);
  f.adjust({ action: 'office_booking', appointmentRef, source: 'customer_crm',
    evidenceId: key('booking-event'), at: at - 1000 });
  await assert.rejects(run(), held);
  const confirmation = { kind: 'booked', recordKey: key('unrelated'), evidenceReference: key('booking-event'),
    callKey: review.calls.find(row => row.kind === 'new_request').callKey, revision: 1, previous: null,
    observedAt: new Date(at - 1000).toISOString(), status: 'confirmed', source: 'customer_crm' };
  review.confirmations.push(confirmation);
  await assert.rejects(run(), held);
  confirmation.recordKey = appointmentRef;
  const result = await run();
  assert.equal(result.totals.bookedByOffice, 1);
  assert.equal(result.totals.verifiedAiBookings, 0);
  assert.equal(result.completedJobs, null);
  f.adjust({ action: 'cancelled', appointmentRef, source: 'customer_crm', evidenceId: key('cancelled') });
  await assert.rejects(run(), held);
  const reversal = { ...confirmation, revision: 2, status: 'reversed', previous: confirmation.evidenceReference,
    observedAt: review.reviewedAt, evidenceReference: key('different-reversal') };
  review.confirmations.push(reversal);
  await assert.rejects(run(), held);
  reversal.evidenceReference = key('cancelled');
  const updated = await run();
  assert.equal(updated.totals.bookedByOffice + updated.totals.verifiedAiBookings, 0);
  assert.equal(updated.totals.cancelledAppointments, 1);
  assert.equal(updated.totals.openCallbacks, 0);
  assert.equal(updated.recommendation, 'gather_more_evidence');
});

test('only comparable business records and capacity support a coverage recommendation', async () => {
  const { f, run, closure } = await pilot();
  f.adjust({ action: 'close' });
  assert.equal((await run()).recommendation, 'consider_coverage');
  closure.capacity = 'none';
  assert.equal((await run()).recommendation, 'keep_current_setup');
  closure.capacity = 'available';
  closure.comparison.missedRequests = 0;
  assert.equal((await run()).recommendation, 'keep_current_setup');
  const baseline = closure.comparison;
  for (const change of [{ evidenceClass: 'customer_supplied_estimate' }, { scheduleRef: 'days' },
    { startAt: baseline.startAt - 1000 }, { endAt: baseline.endAt - 1000 }]) {
    closure.comparison = { ...baseline, ...change };
    const result = await run();
    assert.equal(result.comparison, null);
    assert.equal(result.recommendation, 'gather_more_evidence');
  }
});

test('restoration pending, incomplete settlement, stale readback or a different ledger hold the review', async () => {
  const { closure, run, f } = await pilot();
  for (const patch of [{ restorationVerifiedAt: null }, { settledAt: closure.stoppedAt - 1 },
    { restoredRouteRef: key('other') }, { originalRouteRef: null }, { approvedInventory: key('unapproved') },
    { clientKey: key('other') }, { connectedMs: 15000 },
    { validUntil: closure.observedAt }, { access: 'revoked' }]) {
    await assert.rejects(run({ readClosure: async () => ({ ...closure, ...patch }) }), held);
  }
  let reads = 0;
  await assert.rejects(run({ readClosure: async () => (++reads === 1 ? closure
    : { ...closure, capacity: 'none' }) }), held);
  f.source.calls[0].callId = key('replacement');
  await assert.rejects(run(), held);
});

test('an office decision during the final restoration read invalidates the open callback totals', async () => {
  const { f, run, closure } = await pilot();
  let reads = 0;
  await assert.rejects(run({ readClosure: async () => {
    if (++reads === 2) {
      f.adjust({ action: 'claim' });
      f.adjust({ action: 'close' });
    }
    return closure;
  } }), held);
  assert.equal(reads, 2);
  const revised = await run();
  assert.equal(revised.totals.openCallbacks, 0);
  assert.equal(revised.totals.closedWithoutBooking, 1);
  assert.equal(revised.totals.bookedByOffice, 0);
  assert.equal(revised.completedCallbacks, null);
});

test('the original restored line, audience and current private report must all belong to this test', async () => {
  const { run, closure, destination } = await pilot();
  const result = await run();
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|recipient|manifestSha256|dealId|address/);
  for (const [part, patch] of [
    ['binding', { clientId: 'another-company' }], ['binding', { deploymentId: 'another-run' }],
    ['binding', { dealId: 'another-deal' }], ['binding', { configurationVersion: 'previous' }],
    ['binding', { periodStart: '2020-01-02' }], ['report', { manifestSha256: key('superseded') }],
    ['report', { fresh: false }], ['recipient', { eligible: false }],
    ['recipient', { explicitlySelected: false }], ['recipient', { expiresAt: closure.observedAt }],
    ['recipient', { verifiedAt: closure.verifiedActivationAt + 1 }],
    ['recipient', { verificationDigest: key('different-recipient') }],
  ]) {
    const changed = structuredClone(destination);
    Object.assign(changed[part], patch);
    await assert.rejects(run({ readSnapshot: async () => changed }), held);
  }
  await assert.rejects(run({ readSnapshot: undefined }), held);
  await assert.rejects(run({ readSnapshot: async () => { throw new Error('private lookup failed'); } }), held);
});

test('the four calls must match individually even when the connected total and call keys agree', async () => {
  const { f, run } = await pilot();
  const [first, second] = f.source.calls;
  first.connectedMs -= 1000;
  second.connectedMs += 1000;
  await assert.rejects(run(), held);
  first.connectedMs += 1000;
  second.connectedMs -= 1000;
  first.connectedAt += 1000;
  await assert.rejects(run(), held);
});

test('a partial or different deployment cannot select a closure reader', async () => {
  const { input, closure, run } = await pilot();
  const original = input.deployment;
  let reads = 0;
  for (const patch of [{ DEPLOYMENT_STATUS: 'live' }, { CONFIGURATION_VERSION: 'other' },
    { HANDLED_COUNT: original.HANDLED_COUNT - 1 }, { EXPIRES_AT: original.ACTUAL_START_AT },
    { STOP_REASON: 'call_limit_reached' }, { STOP_REASON: 'unknown' }]) {
    input.deployment = { ...original, ...patch };
    await assert.rejects(run({ readClosure: async () => { reads += 1; return closure; } }), held);
  }
  assert.equal(reads, 0);
});

test('the current free runtime profile is required before any closure or outcome lookup', async () => {
  const { input, run, closure } = await pilot();
  const original = input.deployment;
  let reads = 0;
  for (const patch of [{ BILLING_MODE: 'disabled' }, { BILLING_MODE: 'paid' }, { CAPABILITY_PROFILE: 'free_test' },
    { CAPABILITY_PROFILE: 'launch_v1' }, { PLAN_TIER: 'launch' }, { LIMIT_POLICY: 'seven_days_or_25' },
    { ENGAGEMENT_TYPE: 'paid_service' }, { ENVIRONMENT: 'production' }, { METRIC_VERSION: 'revenue_desk_metrics_v1' },
    { SCHEMA_VERSION: 2 }]) {
    input.deployment = { ...original, ...patch };
    await assert.rejects(run({ readClosure: async () => { reads += 1; return closure; } }), held);
  }
  assert.equal(reads, 0);
});

test('a quiet seven-day test needs verified empty Analytics and cannot support a revenue forecast', async () => {
  const { run, input } = await pilot(true);
  const result = await run();
  assert.equal(result.totals.connectedCalls, 0);
  assert.equal(result.totals.paidJobs, null);
  assert.equal(result.totals.collections, null);
  assert.equal(result.revenueForecast, null);
  assert.equal(result.recommendation, 'gather_more_evidence');
  input.evidence.scopes[0].analytics_readback.record_types.call.empty_source_verified = false;
  await assert.rejects(run(), held);
});

test('one in-flight overshoot at the count boundary stays in the period despite filtering and duplicate delivery', async () => {
  const f = officeFixture();
  const at = THURSDAY - 30000;
  f.source.endAt = at;
  const { calls } = f.source;
  const threshold = f.call('threshold', 'likely_spam', {}, { connectedAt: at, connectedMs: 20000 });
  calls.push(threshold);
  await assert.rejects(f.snapshot(), /Office evidence/);
  for (let i = 0; i < 23; i++) calls.push(f.call('repeat-' + i));
  calls.push(f.call('concurrent', 'service_request', {}, { connectedAt: at, connectedMs: 30000 }));
  calls.push(structuredClone(threshold));
  const view = summarizeOffice(await f.snapshot());
  assert.equal(view.connectedCalls, 26);
  assert.equal(view.connectedMs, 24 * 45000 + 50000);
  assert.equal(view.eligibleRequests, 1);
  assert.equal(view.flaggedCalls, 1);
  assert.equal(view.openCallbacks, 1);
  threshold.connectedAt += 1;
  calls.pop();
  await assert.rejects(f.snapshot(), /Office evidence/);
});
