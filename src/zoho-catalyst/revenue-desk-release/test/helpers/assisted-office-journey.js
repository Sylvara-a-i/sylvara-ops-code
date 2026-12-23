'use strict';

const assert = require('node:assert/strict');
const { createReconciledReportFixture } = require(
  '../../../revenue-desk-analytics/functions/analytics_sync/test/helpers/reconciled-report-fixture');
const { loadDeployment } = require('../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/runtime-service');
const { sha256, canonicalJson } = require('../../../revenue-desk-analytics/functions/analytics_sync/lib/facts');
const { officeFixture, canonical } = require('./office-follow-through');
const { classifyOfficeCall } = require('../../lib/office-follow-through');

const key = value => sha256('fictional-office-' + value);
const contact = value => key('contact-' + value);

// Reuse the accepted memory gateway and Analytics job fixture, including its
// simulated activation receipts. This is not an original-line observer.
async function assistedOfficeJourney(mode = 'elapsed') {
  assert.ok(['count', 'elapsed', 'quiet'].includes(mode));
  const drain = { issue_summary: 'Blocked drain', request_kind: 'new_service_request', callback_number_confirmed: true };
  const visit = { customer_type: 'existing', outcome: 'existing_customer', issue_summary: 'Existing visit update',
    request_kind: 'existing_job_follow_up', bookable_opportunity: false };
  const spam = { outcome: 'spam', request_kind: 'unknown', callback_number_confirmed: false,
    bookable_opportunity: false, office_follow_up_required: false };
  const corrected = '+12025550124';
  const analyses = [drain, { ...drain, callback_number: corrected }, visit, spam];
  const count = mode === 'count';
  while (count && analyses.length < 26) analyses.push(spam);
  const fixture = await createReconciledReportFixture(mode === 'quiet' ? { empty: true }
    : { analyses, inFlightOvershoot: count });
  const { runtime, identity, now } = fixture;
  const { store, config } = runtime;
  const deploymentRow = await store.unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', identity.deploymentId);
  const activation = await loadDeployment(store, deploymentRow, config);
  const { input, callDetails: details } = await fixture.readInput(identity);
  const d = input.deployment;
  assert.equal(activation.approvalEvidenceValidated, true);
  assert.equal(activation.activationEvidenceValidated, true);
  assert.equal(activation.coverageMode, 'AfterHoursOnly');
  assert.equal(d.CAPABILITY_PROFILE, 'call_gap_monitor_v1');
  assert.equal(d.BILLING_MODE, 'none');
  assert.equal(d.LIMIT_POLICY, 'seven_calendar_days_or_25_connected_calls_v1');
  assert.equal(d.ACTUAL_START_AT, activation.actualStartAt);
  assert.equal(d.STOPPED_AT, activation.stoppedAt);
  assert.equal(d.STOP_REASON, count ? 'call_limit_reached' : 'seven_day_limit_reached');
  const scope = { companyId: identity.clientId, locationId: 'fictional-primary',
    environment: config.environment, profile: 'free_test' };
  const f = officeFixture({ scope, periodId: d.DEPLOYMENT_KEY, now, callSource: 'canonical' });
  const { source } = f;
  Object.assign(source, { startAt: Date.parse(d.ACTUAL_START_AT), endAt: Date.parse(d.STOPPED_AT),
    lineRef: activation.bindingId, scheduleRef: d.CONFIGURATION_VERSION, calls: [] });
  const calls = details.rows.map(({ fact, sourceVersion }) => {
    const row = store.rows.get(config.tables.CANONICAL_CALL_TABLE).find(item => item.CALL_KEY === 'call_' + fact.CALL_KEY);
    const call = JSON.parse(row.CANONICAL_CALL_JSON);
    assert.equal(call.coverageTrigger, 'AfterHours');
    const { outcome, customerType, requestKind, urgency, sensitiveDataMinimized, officeFollowUpRequired,
      configuredAnalysisComplete, callbackNumberConfirmed, bookableOpportunity } = call;
    const analysis = { outcome, customerType, requestKind, urgency, sensitiveDataMinimized,
      officeFollowUpRequired, configuredAnalysisComplete, callbackNumberConfirmed, bookableOpportunity };
    const category = classifyOfficeCall(analysis);
    assert.equal(outcome, fact.OUTCOME);
    const demand = category === 'service_request';
    const kind = demand ? (source.calls.some(row => row.details?.intent === 'service') ? 'repeat' : 'new_request')
      : fact.OUTCOME === 'existing_customer' ? 'existing_update' : 'spam';
    assert.equal(category, demand ? 'service_request' : kind === 'existing_update' ? 'existing_job' : 'likely_spam');
    const detail = demand ? { contactRef: contact(call.callbackNumber) } : {
      issueRef: 'existing-issue', requestId: 'update', jobRef: 'existing', reason: 'arrival_question',
      contactRef: null, contactStatus: 'unknown' };
    if (demand) assert.equal(call.callbackNumberConfirmed, true);
    source.calls.push(canonical(f.call(fact.CALL_KEY, category, detail, {
      connectedAt: Date.parse(fact.STARTED_AT), connectedMs: fact.DURATION_MILLISECONDS }), analysis));
    return { callKey: fact.CALL_KEY, sourceVersion, kind, intentReference: key('intent-' + fact.CALL_KEY),
      requestKind: call.requestKind, groupKey: demand ? key('drain') : null,
      callbackRequested: kind === 'new_request' || kind === 'existing_update' };
  });
  const before = await f.snapshot();
  if (calls.length) {
    const original = before.requests.find(row => row.category === 'service_request');
    assert.equal(original.contactStatus, 'unknown');
    f.adjust({ action: 'correct_contact', contactRef: contact(corrected), previous: original.evidenceId, at: now() - 2000 });
  }
  const records = input.evidence.scopes[0].analytics_readback.record_types;
  const review = { status: 'reviewed', reviewerReference: key('reviewer'),
    rowsets: Object.fromEntries(Object.entries(records).map(([type, row]) => [type, row.rowset_digest])),
    reviewedAt: new Date(now()).toISOString(), calls, confirmations: [] };
  const outcomes = {
    now, reviewDigest: sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review })),
    readOutcomes: async () => ({ bindingVerified: true, historyComplete: true, observedAt: now(), review }),
  };
  return { fixture, activation, before, f, input, details, review, outcomes, correctedRef: contact(corrected) };
}

module.exports = { assistedOfficeJourney };
