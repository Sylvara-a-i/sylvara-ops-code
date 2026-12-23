'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { assistedOfficeJourney } = require('./helpers/assisted-office-journey');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { reviewPilotResults, summarizeOffice } = require('../lib/pilot-results-review');
const { projectRawUsageEvidence } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/raw-usage-evidence');
const { reviewCallOutcomes } = require('../../revenue-desk-analytics/tools/opportunity-value');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

function checkUsage({ activation, fixture, input }, office, summary) {
  // The complete memory table is independent of the Analytics projection
  // used by the office. Pin its scope to the verified deployment, not a row.
  const { environment, clientId, deploymentId, configurationVersionId, configurationVersion } = activation;
  const { store, config } = fixture.runtime;
  const usage = projectRawUsageEvidence({
    scope: { environment, clientId, deploymentId, configurationVersionId, configurationVersion },
    rows: store.rows.get(config.tables.CANONICAL_CALL_TABLE), complete: true,
  });
  assert.deepEqual(usage.holds, []);
  assert.deepEqual(usage.completeness, { scopedReadComplete: true,
    population: 'internal_accepted_calls', providerCompleteness: 'unproven' });
  for (const item of [usage, ...usage.calls]) {
    assert.equal(item.billingAuthority, false);
    assert.equal(item.billableMinutes, null);
    assert.equal(item.chargeMinor, null);
  }
  const facts = new Map(input.calls.map(row => ['call_' + row.CALL_KEY, row]));
  const records = new Map(office.calls.map(row => ['call_' + row.callId, row]));
  assert.deepEqual(new Set(usage.calls.map(row => row.callKey)), new Set(activation.countedCallKeys));
  assert.equal(usage.calls.length, summary.connectedCalls);
  for (const call of usage.calls) {
    const fact = facts.get(call.callKey);
    const record = records.get(call.callKey);
    assert.equal(call.rawEvidenceComplete, true);
    assert.equal(call.engagementType, 'free_test');
    assert.equal(call.startedAt, fact.STARTED_AT);
    assert.equal(call.endedAt, fact.ENDED_AT);
    assert.equal(Date.parse(call.startedAt), record.connectedAt);
    assert.equal(call.durationMs, 60000); // Original eventPayload duration, including repeats and spam.
    assert.equal(call.durationMs, fact.DURATION_MILLISECONDS);
    assert.equal(call.durationMs, record.connectedMs);
  }
  assert.equal(usage.calls.reduce((ms, call) => ms + call.durationMs, 0), summary.connectedMs);
  return usage;
}

async function resolveCorrectedCallback(journey, office, summary, usage) {
  const { f, fixture: { now, runtime } } = journey;
  const [original] = office.callbacks;
  const { requestId: id, ownerId: actorId } = original;
  const calls = structuredClone(f.source.calls);
  const changes = structuredClone(f.changes);
  const actions = createOfficeFollowThrough(f.config).actions({
    periodId: office.periodId, kind: 'request', id,
    authorize: async target => ({ target, actorId, access: 'office_update',
      formToken: 'd'.repeat(64), observedAt: now(), validUntil: now() + 30000 }),
    async append({ target, expectedVersion, next, deadline }, signal) {
      const current = await f.snapshot();
      const request = current.requests.find(row => row.requestId === id);
      if (signal.aborted || now() >= deadline || current.version !== expectedVersion
          || target.periodId !== office.periodId || target.id !== id || next.requestId !== id
          || next.previous !== request?.evidenceId || f.source.changeIds.includes(next.evidenceId)) return false;
      f.changes.push(next);
      f.source.changeIds.push(next.evidenceId);
      return true;
    },
  });
  for (const action of ['claim', 'close']) {
    const { status, actions: allowed, formToken, version } = await actions.open();
    assert.equal(status, 'ready');
    assert.ok(allowed.includes(action));
    assert.equal((await actions.save({ formToken, version, action })).status, 'saved');
  }
  const closed = await f.snapshot();
  const request = closed.requests.find(row => row.requestId === id);
  assert.deepEqual(f.source.calls, calls);
  assert.deepEqual(f.changes.slice(0, -2), changes);
  assert.deepEqual(request.callIds, original.callIds);
  assert.equal(request.contactRef, original.contactRef);
  assert.deepEqual(request.history.slice(0, -2), original.history);
  assert.deepEqual(request.history.slice(-2).map(row => [row.action, row.actorId]), [['claim', actorId], ['close', actorId]]);
  assert.equal(request.state, 'closed');
  assert.equal(request.nextStep, 'none');
  assert.equal(closed.callbacks.length, 0);
  const after = summarizeOffice(closed);
  assert.deepEqual(after, { ...summary, openCallbacks: 0, closedWithoutBooking: 1 });
  assert.equal(after.paidJobs, null);
  assert.equal(after.collections, null);
  assert.deepEqual(checkUsage(journey, closed, after), usage);
  assert.equal(runtime.mailAccesses, 0);
}

for (const mode of ['elapsed', 'count']) {
  test('the assisted office uses the settled gateway cohort after stopping by ' + mode, async () => {
    const journey = await assistedOfficeJourney(mode);
    const { f, activation, fixture, input, details, outcomes, correctedRef, before } = journey;
    const { runtime, h } = fixture;
    const { store, config } = runtime;
    const expected = mode === 'count' ? 26 : 4;
    const end = Date.parse(activation.stoppedAt);
    const expiry = Date.parse(activation.expiresAt);
    assert.equal(expiry - Date.parse(activation.actualStartAt), 168 * 3600000);
    assert.equal(mode === 'count' ? end < expiry : end === expiry, true);
    assert.equal(activation.handledCount, expected);
    assert.equal(activation.reportReconciliationStatus, 'Completed');
    assert.equal(input.finalResult.IN_FLIGHT_OVERSHOOT, expected === 26 ? 1 : 0);
    assert.equal(new Set(activation.countedCallKeys).size, expected);
    assert.deepEqual(new Set(activation.countedCallKeys), new Set(input.calls.map(row => 'call_' + row.CALL_KEY)));
    assert.equal(before.callbacks.length, 0);
    const office = await f.snapshot();
    assert.equal(office.callbacks.length, 1);
    assert.equal(office.callbacks[0].contactRef, correctedRef);
    assert.equal(office.callbacks[0].callIds.length, 2);
    assert.equal(office.callbacks[0].history.at(-1).action, 'correct_contact');
    assert.equal(office.existingJobs[0].arrivalTime, null);
    assert.equal(office.existingJobs[0].nextStep, 'check_existing_job');
    assert.deepEqual(new Set(office.calls.map(row => row.callId)), new Set(input.calls.map(row => row.CALL_KEY)));
    const summary = summarizeOffice(office);
    assert.equal(summary.connectedCalls, expected);
    assert.equal(summary.connectedMs, input.calls.reduce((sum, row) => sum + row.DURATION_MILLISECONDS, 0));
    assert.equal(summary.bookedByOffice + summary.verifiedAiBookings, 0);
    assert.equal(summary.flaggedCalls, expected - 3);
    assert.equal(summary.repeatCalls, 1);
    assert.equal(summary.eligibleRequests, 1);
    const usage = checkUsage(journey, office, summary);

    // A replay goes through the worker again. It must not create another
    // notification, report operation, Analytics fact or call in either company.
    const deployments = store.rows.get(config.tables.DEPLOYMENT_TABLE);
    const other = deployments.find(row => row.CLIENT_ID !== activation.clientId);
    assert.equal(other.HANDLED_COUNT, 0);
    const beforeReplay = structuredClone(store.rows);
    const terminal = store.rows.get(config.tables.EVENT_RECEIPT_TABLE)
      .find(row => row.EVENT_TYPE === 'call_analyzed' && row.STATUS === 'Completed');
    const duplicate = await h.job({ mode: 'process_event', event_key: terminal.EVENT_KEY });
    assert.equal(duplicate.duplicate, true);
    assert.ok(require('node:util').isDeepStrictEqual(beforeReplay, store.rows));
    assert.equal((await h.inbound('A')).body.call_inbound.reject, true);
    assert.deepEqual(checkUsage(journey, office, summary), usage);
    assert.deepEqual(other, beforeReplay.get(config.tables.DEPLOYMENT_TABLE).find(row => row.ROWID === other.ROWID));
    assert.equal(runtime.mailAccesses, 0);
    assert.ok(fixture.analyticsStore.rows.every(row => row.SYNC_STATUS === 'Succeeded'));

    const budget = createReportAttemptBudget({ timeoutMs: 5000, limits: REPORT_ATTEMPT_MAXIMUMS });
    try {
      const report = { input, details, budget };
      const result = await reviewCallOutcomes(report, outcomes);
      assert.equal(result.capturedCalls, summary.connectedCalls);
      assert.equal(result.qualifiedOpportunities, summary.eligibleRequests);
      assert.equal(result.repeatCalls, summary.repeatCalls);
      assert.equal(result.spamCalls, summary.flaggedCalls);
      assert.equal(result.confirmedBookings, null);
      // This gateway harness does not observe the original provider line or
      // the report destination. A reconciled count cannot stand in for either.
      let attempts = 0;
      await assert.rejects(reviewPilotResults(office, report, { ...outcomes, readClosure: async () => {
        attempts += 1;
        return null;
      } }), /Results Review requires reconciliation/);
      assert.equal(attempts, 1);
    } finally { budget.close(); }
    if (mode === 'elapsed') await resolveCorrectedCallback(journey, office, summary, usage);
  });
}
