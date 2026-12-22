'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { installOfflineGuard } = require('../../../../revenue-desk-release/test/helpers/offline-guard');
const guard = installOfflineGuard();
const { buildFreeTestReport, factRowsetDigest } = require('../../../tools/build-free-test-report');
const { renderFreeTestReport } = require('../../../tools/render-free-test-report');
const { METHOD_ID, METHOD_VERSION, SCOPE_FIELDS } = require('../../../tools/opportunity-value');
const { createTelnyxOpportunityReviewReader, createTelnyxPrivateDraftReader,
  isTelnyxDraftReview } = require('../../../tools/read-reconciled-free-test-input');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require('../lib/report-attempt-budget');
const { privateCallLedgerFixture } = require('./helpers/private-call-ledger-fixture');
const { createReconciledReportFixture } = require('./helpers/reconciled-report-fixture');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const key = (value) => crypto.createHash('sha256').update(`synthetic-value-integration-${value}`).digest('hex');

function reviewFor(input, now) {
  return { schemaVersion: 1, methodId: METHOD_ID, methodVersion: METHOD_VERSION,
    scope: Object.fromEntries(SCOPE_FIELDS.map((field) => [field, input.deployment[field]])),
    callRowsetDigest: factRowsetDigest('call', input.calls),
    review: { status: 'reviewed', reviewedAt: new Date(now).toISOString(), reviewerReference: key('reviewer') },
    groups: [{ groupKey: key('group'), callKeys: [input.calls[0].CALL_KEY], reviewStatus: 'qualified',
      knownJobValue: { amountMinorUnits: 12500, currency: 'USD', evidenceReference: key('document'),
        effectiveDate: new Date(now).toISOString().slice(0, 10) }, averageJobValue: null }],
  };
}

const finalReadbackDigest = key('verified final readback');
const reviewPin = (review, digest = finalReadbackDigest) => crypto.createHash('sha256')
  .update(JSON.stringify({ finalReadbackDigest: digest, purpose: 'telnyx-opportunity-review-v1', review })).digest('hex');
const held = { code: 'DRAFT_RECONCILIATION_REQUIRED', message: 'DRAFT_RECONCILIATION_REQUIRED' };

async function readReview(now, review, readOpportunityReview, options = {}) {
  const read = createTelnyxOpportunityReviewReader({ now: () => now, readOpportunityReview,
    finalReadbackDigest, opportunityReviewDigest: reviewPin(review), ...options });
  const budget = createReportAttemptBudget({ timeoutMs: 1000, limits: REPORT_ATTEMPT_MAXIMUMS });
  try {
    return await read(budget);
  } finally {
    assert.equal(budget.snapshot().source_read, 1);
    budget.close();
  }
}

test('private Telnyx review pins one exact snapshot without authorizing a direct Telnyx render', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture([{}, {}, {}, { outcome: 'spam' }]);
  const review = reviewFor(input, now);
  const eligible = input.calls.filter(call => call.OUTCOME === 'potential_job');
  assert.equal(eligible.length, 3);
  review.groups[0].callKeys = eligible.slice(0, 2).map(call => call.CALL_KEY);
  const pinned = await readReview(now, review, async options => {
    assert.deepEqual(Object.keys(options), ['signal']);
    assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
    return { bindingVerified: true, observedAt: now, finalReadbackDigest, review };
  });
  review.groups[0].callKeys.push(eligible[2].CALL_KEY);
  review.groups[0].knownJobValue.amountMinorUnits *= 3;
  assert.equal(isTelnyxDraftReview(snapshot, pinned), false);
  // Exercise the same value projection with an independently trusted ordinary
  // ledger. Only the gateway's signed final read can supply a Telnyx ledger.
  const report = buildFreeTestReport(input, now, snapshot, pinned);
  assert.equal(report.duringTest.callsCaptured, 4);
  assert.equal(report.opportunityValue.qualifiedCallCount, 3);
  assert.equal(report.opportunityValue.reviewedGroupCount, 1);
  assert.equal(report.opportunityValue.ungroupedQualifiedCallCount, 1);
  assert.equal(report.opportunityValue.subtotals[0].amountMinorUnits, 12500);
  pinned.groups[0].callKeys.push(input.calls.find(call => call.OUTCOME === 'spam').CALL_KEY);
  assert.throws(() => buildFreeTestReport(input, now, snapshot, pinned), { code: 'OPPORTUNITY_MEMBER_INELIGIBLE' });
});

test('a configured private Telnyx review holds on missing, stale, unverified or changed evidence', async () => {
  const { input, now } = await privateCallLedgerFixture();
  const review = reviewFor(input, now);
  const verified = { bindingVerified: true, observedAt: now, finalReadbackDigest, review };
  for (const result of [null, { ...verified, review: null }, { ...verified, bindingVerified: false },
    { ...verified, observedAt: now - 1 }, { ...verified, observedAt: now + 1 },
    { ...verified, finalReadbackDigest: key('other deployment') }, { ...verified, ignored: true },
    { ...verified, review: { ...review, groups: [] } }]) {
    await assert.rejects(readReview(now, review, async () => result), held);
  }
  const future = { ...review, review: { ...review.review, reviewedAt: new Date(now + 1).toISOString() } };
  await assert.rejects(readReview(now, future, async () => ({ ...verified, review: future })), held);
  await assert.rejects(readReview(now, review, async () => verified,
    { opportunityReviewDigest: reviewPin(review, key('other readback')) }), held);
  await assert.rejects(readReview(now, review, async () => { throw new Error('private source failure'); }), held);
});

test('Telnyx review configuration requires distinct paired readers and observes the shared cancellation', async () => {
  const readOpportunityReview = async () => {};
  const config = { runtimeConfig: { environment: 'development', mailMode: 'dry_run' },
    analyticsStore: { getReportCheckpoint() {}, listReportRows() {} },
    inventory: { binding: {}, admissionKey: null, terminalKey: null,
      readAdmissionInventory() {}, readTerminalInventory() {} },
    crm: { readDeal() {}, readReportGuard() {} }, readCompleteScope() {},
    finalSourceDigest: key('source'), finalReadbackDigest };
  const opportunityReviewDigest = key('review');
  for (const overrides of [{ readOpportunityReview }, { opportunityReviewDigest },
    { readOpportunityReview: config.crm.readDeal, opportunityReviewDigest },
    { readOpportunityReview: config.analyticsStore.getReportCheckpoint, opportunityReviewDigest }]) {
    assert.throws(() => createTelnyxPrivateDraftReader({ ...config, ...overrides }), held);
  }
  const controller = new AbortController();
  const budget = createReportAttemptBudget({ signal: controller.signal, timeoutMs: 1000, limits: REPORT_ATTEMPT_MAXIMUMS });
  try {
    const draft = createTelnyxPrivateDraftReader({ ...config, opportunityReviewDigest,
      readOpportunityReview({ signal }) {
        assert.equal(signal, budget.signal);
        controller.abort();
        return new Promise(() => {});
      } });
    await assert.rejects(draft({ budget }), held);
    assert.equal(budget.signal.aborted, true);
    assert.equal(budget.snapshot().source_read, 1);
    assert.equal(budget.snapshot().analytics_read, 0);
  } finally { budget.close(); }
});

test('private client report joins opportunity groups using document-local call references only', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  const review = reviewFor(input, now);
  const baseline = buildFreeTestReport(input, now);
  const result = buildFreeTestReport(input, now, snapshot, review);
  assert.equal(result.opportunityValue.status, 'complete');
  assert.equal(result.opportunityValue.groups[0].groupReference, 'O-0001');
  assert.deepEqual(result.opportunityValue.groups[0].callReferences, ['C-0001']);
  assert.equal(Object.hasOwn(result.opportunityValue.groups[0], 'groupKey'), false);
  assert.equal(Object.hasOwn(result.opportunityValue.groups[0], 'callKeys'), false);
  assert.equal(result.callDetails.length, input.calls.length);
  assert.deepEqual(result.duringTest, baseline.duringTest);
  assert.deepEqual(buildFreeTestReport(input, now), baseline);
  const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
  assert.match(html, /Estimated Opportunity Value/);
  assert.match(html, /Contractor-documented known job value/);
  assert.match(html, /\$125/);
  assert.match(html, /O-0001/);
  assert.match(html, /C-0001/);
  assert.match(html, /Individual call details/);
  assert.match(html, /Leaking water heater/);
  for (const privateValue of [input.calls[0].CALL_KEY, review.groups[0].groupKey,
    review.review.reviewerReference, review.groups[0].knownJobValue.evidenceReference,
    review.scope.CLIENT_KEY, review.scope.DEPLOYMENT_KEY, review.callRowsetDigest]) {
    assert.equal(html.includes(privateValue), false);
    assert.equal(JSON.stringify(result.opportunityValue).includes(privateValue), false);
  }
});

test('an existing job update cannot inherit a new-work estimate when private intent changes', async () => {
  const sample = request_kind => privateCallLedgerFixture({ request_kind, bookable_opportunity: false });
  const initial = await sample('new_service_request');
  const review = reviewFor(initial.input, initial.now);
  assert.equal(buildFreeTestReport(initial.input, initial.now, initial.snapshot, review)
    .opportunityValue.valuedGroupCount, 1);
  const { input, snapshot, now } = await sample('existing_job_follow_up');
  // The minimized Analytics facts omit request kind. The same digest alone
  // cannot prove that the original call still represents new work.
  assert.equal(input.calls[0].OUTCOME, 'potential_job');
  assert.equal(factRowsetDigest('call', input.calls), review.callRowsetDigest);
  assert.throws(() => renderFreeTestReport(input, { now, audience: 'client',
    callDetails: snapshot, opportunityReview: review }), { code: 'OPPORTUNITY_MEMBER_INELIGIBLE' });
  const result = buildFreeTestReport(input, now, snapshot);
  assert.equal(result.duringTest.callsCaptured, 1);
  assert.equal(result.callDetails.length, 1);
  assert.equal(result.opportunityValue.qualifiedCallCount, 0);
  assert.equal(result.opportunityValue.ungroupedQualifiedCallCount, 0);
  assert.deepEqual(result.opportunityValue.subtotals, []);
  assert.equal(result.duringTest.callMix[0].calls, 0);
  assert.equal(result.duringTest.callMix[1].calls, 1);
  assert.equal(result.duringTest.callMix.length, 6);
  assert.equal(buildFreeTestReport(input, now).duringTest.callMix[0].calls, 1);
  assert.equal(input.finalResult.QUALIFIED_OPPORTUNITIES, 1);
  assert.equal(factRowsetDigest('call', input.calls), review.callRowsetDigest);
});

test('the estimate keeps a repeat request and an existing job update distinct even at the same time', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture([
    { customer_type: 'existing', request_kind: 'new_service_request', issue_summary: 'Synthetic new request' },
    { customer_type: 'existing', request_kind: 'existing_job_follow_up', bookable_opportunity: false,
      issue_summary: 'Synthetic update' },
    { request_kind: 'new_service_request', issue_summary: 'Synthetic repeat' },
  ]);
  const review = reviewFor(input, now);
  const group = review.groups[0];
  const update = snapshot.rows.find(row => row.issueSummary === 'Synthetic update');
  group.callKeys = snapshot.rows.filter(row => row !== update).map(row => row.fact.CALL_KEY);
  assert.equal(group.callKeys.length, 2);
  input.calls.reverse();
  const result = buildFreeTestReport(input, now, snapshot, review);
  assert.equal(result.duringTest.callsCaptured, 3);
  assert.equal(result.opportunityValue.qualifiedCallCount, 2);
  assert.equal(result.opportunityValue.reviewedGroupCount, 1);
  assert.equal(result.opportunityValue.ungroupedQualifiedCallCount, 0);
  assert.equal(result.opportunityValue.status, 'complete');
  const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
  assert.match(html, /Synthetic update/);
  assert.match(html, /<dt>Potential New-Job Calls<\/dt><dd>2<\/dd>/);
  assert.match(html, /<td>Existing Job Update<\/td>/);
  assert.doesNotMatch(html, /existing_job_follow_up|new_service_request/);
  const summary = renderFreeTestReport(input, { now, audience: 'client', packetRole: 'summary',
    callDetails: snapshot, opportunityReview: review });
  assert.match(summary, /Potential new-job inquiries: <strong>2<\/strong>/);
  assert.match(summary, /Synthetic (?:new request|repeat)/);
  assert.doesNotMatch(summary, /Synthetic update/);
  group.callKeys.push(update.fact.CALL_KEY);
  assert.throws(() => buildFreeTestReport(input, now, snapshot, review), { code: 'OPPORTUNITY_MEMBER_INELIGIBLE' });
});

test('the full call chart keeps urgent and existing updates separate from new demand', async () => {
  const update = { request_kind: 'existing_job_follow_up', bookable_opportunity: false };
  const fixture = await createReconciledReportFixture({ analyses: [
    { ...update, outcome: 'urgent_potential_job', urgency: 'urgent', issue_summary: 'Synthetic urgent update' },
    { ...update, outcome: 'existing_customer' },
    { ...update, outcome: 'unresolved' },
    { outcome: 'spam', bookable_opportunity: false },
    ...Array.from({ length: 21 }, () => ({ customer_type: 'existing', request_kind: 'new_service_request' })),
  ] });
  const { input, callDetails } = await fixture.readInput(fixture.identity);
  const report = buildFreeTestReport(input, fixture.now(), callDetails);
  assert.equal(report.duringTest.callsCaptured, 25);
  assert.deepEqual(report.duringTest.callMix.map(group => group.calls), [21, 2, 0, 1, 0, 1]);
  assert.equal(report.duringTest.urgentRequests, 1);
  assert.equal(report.opportunityValue.qualifiedCallCount, 21);
  assert.equal(report.callDetails.filter(row => row.outcome === 'existing_job_update').length, 2);
  const summary = renderFreeTestReport(input, { now: fixture.now(), audience: 'client',
    packetRole: 'summary', callDetails, synthetic: true });
  assert.match(summary, /class="call-chart"/);
  assert.match(summary, /Potential new-job inquiries<\/span><strong>21<\/strong>/);
  assert.match(summary, /2 job updates/);
  assert.doesNotMatch(summary, /Synthetic urgent update/);
});

test('trusted details without review explicitly show unknown while default report stays unchanged', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  const report = buildFreeTestReport(input, now, snapshot);
  assert.equal(report.opportunityValue.status, 'not_available');
  assert.equal(report.opportunityValue.ungroupedQualifiedCallCount, 1);
  assert.deepEqual(report.opportunityValue.subtotals, []);
  const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot });
  assert.match(html, /Unknown — no reviewed opportunity group/);
  assert.match(html, /No explicit opportunity groups are recorded/);
  assert.match(html, /Individual call details/);
  assert.doesNotMatch(html, /\$0/);
  const defaults = buildFreeTestReport(input, now);
  assert.equal(Object.hasOwn(defaults, 'opportunityValue'), false);
  assert.doesNotMatch(renderFreeTestReport(input, { now }), /Estimated Opportunity Value/);
  assert.equal(renderFreeTestReport(input, { now }), renderFreeTestReport(input, { now, opportunityReview: null }));
});

test('opportunity review cannot bypass trusted details or enter the internal audience', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  const review = reviewFor(input, now);
  assert.throws(() => buildFreeTestReport(input, now, null, review), { code: 'REPORT_OPPORTUNITY_DETAILS_REQUIRED' });
  for (const options of [
    { audience: 'client', opportunityReview: review },
    { audience: 'internal', opportunityReview: review },
    { audience: 'internal', callDetails: snapshot, opportunityReview: review },
  ]) assert.throws(() => renderFreeTestReport(input, { now, ...options }), { code: 'REPORT_RENDER_OPTIONS_INVALID' });
  assert.throws(() => buildFreeTestReport(input, now, JSON.parse(JSON.stringify(snapshot)), review),
    { code: 'REPORT_DETAILS_SOURCE_REQUIRED' });
  review.callRowsetDigest = key('stale-rowset');
  assert.throws(() => buildFreeTestReport(input, now, snapshot, review), { code: 'OPPORTUNITY_ROWSET_CONFLICT' });
});

test('client money formatting respects currency minor units without floating-point loss', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  for (const [currency, amountMinorUnits, expected] of [
    ['JPY', 12500, '¥12,500'], ['KWD', 12500, 'KWD 12.500'],
    ['USD', Number.MAX_SAFE_INTEGER, '$90,071,992,547,409.91'],
  ]) {
    const review = reviewFor(input, now);
    Object.assign(review.groups[0].knownJobValue, { currency, amountMinorUnits });
    const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
    assert.equal(html.includes(expected), true);
  }
  const unsupported = reviewFor(input, now);
  unsupported.groups[0].knownJobValue.currency = 'ZZZ';
  assert.throws(() => renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot,
    opportunityReview: unsupported }), { code: 'REPORT_VALUE_CURRENCY_UNSUPPORTED' });
});

test('incomplete groups stay unvalued and applicable average basis is explicit', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  const review = reviewFor(input, now);
  review.groups[0].averageJobValue = { ...review.groups[0].knownJobValue };
  review.groups[0].knownJobValue = null;
  const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
  assert.match(html, /Contractor-documented applicable average job value/);
  review.groups[0].reviewStatus = 'incomplete';
  const incomplete = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
  assert.match(incomplete, /Unknown — group review incomplete/);
  assert.doesNotMatch(incomplete, /\$125/);
  assert.match(incomplete, /Individual call details/);
});

test('three observed calls retain every ledger row while repeat calls share one valued group', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture([
    { issue_summary: 'Synthetic leaking water heater request' },
    { issue_summary: 'Synthetic repeat update about the same water heater' },
    { issue_summary: 'Synthetic separate drain request with value unknown' },
  ]);
  const review = reviewFor(input, now);
  const repeatRows = snapshot.rows.filter((row) => row.issueSummary.includes('water heater'));
  const separateRow = snapshot.rows.find((row) => row.issueSummary.includes('drain'));
  assert.equal(repeatRows.length, 2);
  review.groups[0].callKeys = repeatRows.map((row) => row.fact.CALL_KEY);
  review.groups.push({ groupKey: key('separate-group'), callKeys: [separateRow.fact.CALL_KEY],
    reviewStatus: 'qualified', knownJobValue: null, averageJobValue: null });
  const report = buildFreeTestReport(input, now, snapshot, review);
  assert.equal(report.duringTest.callsCaptured, 3);
  assert.equal(report.callDetails.length, 3);
  assert.equal(report.opportunityValue.status, 'partial');
  assert.equal(report.opportunityValue.valuedGroupCount, 1);
  assert.equal(report.opportunityValue.unknownGroupCount, 1);
  assert.equal(report.opportunityValue.ungroupedQualifiedCallCount, 0);
  assert.deepEqual(report.opportunityValue.subtotals,
    [{ currency: 'USD', amountMinorUnits: 12500, valuedGroupCount: 1 }]);
  assert.deepEqual(report.opportunityValue.groups.map((group) => group.callReferences.length).sort(), [1, 2]);
  const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
  assert.match(html, /Partial coverage — the amounts below are documented subtotals/);
  const summary = html.slice(html.indexOf('<div class="summary-overview">'), html.indexOf('<caption>Connected-call breakdown'));
  assert.match(summary, /<dt>Calls Handled<\/dt><dd>3<\/dd>/);
  assert.match(summary, /<dt>Reviewed Opportunity Groups<\/dt><dd>2<\/dd>/);
  assert.match(summary, /Estimated Opportunity Value — Partial coverage/);
  assert.match(summary, /\$125 — Partial Subtotal/);
  assert.match(summary, /Valued groups: 1 · Unknown \/ incomplete groups excluded: 1 · Potential new-job calls not yet grouped: 0/);
  assert.match(summary, /estimate, not revenue; unknown values are excluded, not treated as zero/);
  assert.match(html, /<th scope="row">Potential New-Job Calls<\/th><td>3<\/td>/);
  assert.doesNotMatch(html, /New job opportunities/);
  const groups = html.slice(html.indexOf('<div class="opportunity-groups">'), html.indexOf('<h3>Value limitations'));
  for (const row of snapshot.rows) assert.ok(groups.includes(row.issueSummary));
  for (const group of report.opportunityValue.groups) {
    assert.ok(groups.includes(group.groupReference));
    assert.ok(groups.includes(`<td>${group.callReferences.join(', ')}</td>`));
  }
  assert.equal((groups.match(/\$125/g) || []).length, 1);
  assert.equal((html.match(/<section class="call-detail">/g) || []).length, 3);
  for (const reference of ['C-0001', 'C-0002', 'C-0003']) assert.equal(html.includes(reference), true);
  for (const row of snapshot.rows) assert.equal(html.includes(row.issueSummary), true);
  assert.doesNotMatch(html, /\$250|\$375/);
  assert.match(html, /grid-template-rows: 1fr auto/);
  assert.match(html, /counter\(page\).*counter\(pages\)/);
  assert.match(html, /\.call-detail \{ break-inside: avoid; \}/);
  // A keep-with-next rule alone allows the introduction itself to split.
  const intro = html.match(/<h2 id="call-detail">Individual call details<\/h2>\s*<p>(.*?)<\/p>\s*<section class="call-detail"><table><caption>(.*?)<\/caption>/);
  assert.ok(intro, 'the complete introduction immediately precedes the first call record');
  assert.equal(intro[1], 'References apply to this draft only. Each record is one observed call, not necessarily a distinct job. Unknown means evidence is unavailable. An alert accepted by the provider is not proof of inbox receipt or completed office work.');
  assert.equal(intro[2], 'C-0001 — Call record');
  assert.match(html, /#call-detail \{ page-break-after: avoid; \}/);
  const introStyle = html.match(/#call-detail \+ p \{([^}]+)\}/)[1];
  for (const property of ['break-inside', 'page-break-inside', 'break-after', 'page-break-after']) {
    assert.match(introStyle, new RegExp(`(?:^|;)\\s*${property}: avoid;`));
  }
});

test('multi-call synthetic fixture remains bounded to one through four local analyses', async () => {
  for (const invalid of [[], Array.from({ length: 5 }, () => ({})), [null], [[]]]) {
    await assert.rejects(privateCallLedgerFixture(invalid), { message: 'SYNTHETIC_LEDGER_INPUT_INVALID' });
  }
  const { input, snapshot, now } = await privateCallLedgerFixture([{}, {}, {}, { outcome: 'spam' }]);
  const report = buildFreeTestReport(input, now, snapshot);
  assert.equal(report.callDetails.length, 4);
  assert.equal(report.duringTest.callsCaptured, 4);
  assert.equal(report.opportunityValue.qualifiedCallCount, 3);
});

test('client presentation uses the exact product name and disambiguated symbols without changing canonical currencies', async () => {
  const { input, snapshot, now } = await privateCallLedgerFixture();
  for (const [currency, expected] of [['USD', '$1,250'], ['CAD', 'CA$1,250'],
    ['AUD', 'A$1,250'], ['EUR', '\u20ac1,250'], ['GBP', '\u00a31,250']]) {
    const review = reviewFor(input, now);
    Object.assign(review.groups[0].knownJobValue, { currency, amountMinorUnits: 125000 });
    const report = buildFreeTestReport(input, now, snapshot, review);
    assert.equal(report.opportunityValue.subtotals[0].currency, currency);
    assert.equal(report.opportunityValue.subtotals[0].amountMinorUnits, 125000);
    const html = renderFreeTestReport(input, { now, audience: 'client', callDetails: snapshot, opportunityReview: review });
    assert.ok(html.includes(expected));
    assert.match(html, /<h1>7-Day Revenue Leak Test<\/h1>/);
    assert.match(html, /Private Review Draft - Not for delivery/);
    assert.doesNotMatch(html, /USD 1,250|Seven-Day Free Test Results/);
  }
});
