'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { assistedOfficeJourney } = require('./helpers/assisted-office-journey');
const { reviewPilotResults, summarizeOffice } = require('../lib/pilot-results-review');
const { reviewCallOutcomes } = require('../../revenue-desk-analytics/tools/opportunity-value');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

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
  });
}
