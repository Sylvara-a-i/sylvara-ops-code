'use strict';

const { createHash } = require('node:crypto');
const { fixture } = require('../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-commercial-v2');
const { input, january } = require('../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');
const { month, owner } = require('../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-billing-review');

// Reuse the original fictional rates. These policy references are synthetic
// inputs to the offline comparison, never evidence of a provider approval.
function launchFixture(options = {}) {
  const tag = options.tag ?? 'one';
  const scope = { ...(options.scope ?? (options.tag ? { ...owner, clientId: 'client_' + tag,
    crmAccountId: 'account_' + tag, crmDealId: 'deal_' + tag, deploymentId: 'deployment_' + tag } : owner)) };
  const policy = { policyRef: 'synthetic_installation', includedBusinesses: 2,
    periodRule: 'synthetic_utc_anniversary', ...options.policy };
  const core = structuredClone(options.core ?? fixture());
  const version = 'policy-v1:' + 'b'.repeat(64);
  for (const name of Object.keys(core.policyVersions)) core.policyVersions[name] ??= version;
  core.plans.Launch.scopeVersion ??= version;
  const firstPeriod = { ...(options.firstPeriod ?? options.scenario?.period ?? january) };
  const base = input({ plan: 'Launch', core, period: firstPeriod });
  base.records = [];
  base.smsRecords = [];
  for (const name of Object.keys(base.policy)) base.policy[name] = 'synthetic_' + name;
  const template = { ...base, ...structuredClone(options.scenario ?? {}) };
  const setup = { businessRef: scope.crmAccountId, decisionRef: 'decision_' + tag, policyRef: policy.policyRef,
    approvedAtMs: firstPeriod.startMs - 2, status: 'approved', kind: 'standard', lineRef: 'line_' + tag,
    pairRef: 'pair_' + tag, supported: true, decision: 'included', amountMinor: 0, quoteRef: null, ...options.setup };

  function periodBatch(period, overrides = {}) {
    const scenario = structuredClone({ ...template, records: [], smsRecords: [], ...overrides, period });
    scenario.scope = { accountKey: scope.crmAccountId, configurationVersion: scope.configurationVersion,
      subscriptionKey: options.scenario?.scope?.subscriptionKey ?? 'subscription_' + tag };
    for (const row of [...scenario.records, ...scenario.smsRecords]) row.scope = { ...scenario.scope };
    const batch = month(scenario, scope, 'customer_' + scope.crmAccountId);
    const { service, billing } = batch.snapshot;
    const start = firstPeriod.startMs;
    const reviewed = options.entryKind === 'reviewed_free_test';
    const entry = { scope: { ...scope }, kind: options.entryKind ?? 'direct_paid', evidenceKey: 'entry_' + tag,
      ...(reviewed ? { testStatus: 'completed', completedAtMs: start - 90000, reviewedAtMs: start - 4500 }
        : { approvedAtMs: start - 4 }) };
    batch.snapshot.entry = entry;
    if (reviewed) {
      const { clientId, locationKey, crmAccountId, crmDealId, billingOrganizationId } = scope;
      const key = name => createHash('sha256').update(name + '/' + tag).digest('hex');
      const second = ms => new Date(ms - ms % 1000).toISOString();
      Object.assign(batch.snapshot.crm.deal, { Test_Status: 'Completed',
        Test_End_At: second(entry.completedAtMs), Results_Review_At: second(entry.reviewedAtMs) });
      batch.snapshot.reviewedTest = { source: 'independent_readback',
        clientId, locationKey, crmAccountId, crmDealId, billingOrganizationId,
        testRef: key('test'), closeoutRef: key('closure'), evidenceKey: entry.evidenceKey,
        completedAtMs: entry.completedAtMs, verifiedAtMs: start - 30000, reviewedAtMs: entry.reviewedAtMs };
    }
    Object.assign(service, { startedAtMs: start, acceptedAtMs: start - 1, origin: entry.kind,
      paidAcceptanceId: 'accepted_' + tag,
      entryEvidenceKey: entry.evidenceKey });
    const reference = 'reference_' + tag;
    batch.mapping.subscriptionReference = billing.subscriptionPages[0].items[0].referenceId = reference;
    Object.assign(billing.subscription, { referenceId: reference, activationReference: service.activationReference,
      periodReadback: 'independent', period: { ...period } });
    return batch;
  }

  const batch = periodBatch(firstPeriod, template);
  const { service, entry } = batch.snapshot;
  const acceptance = { scope: { ...scope }, engagementType: 'paid_service', status: 'accepted',
    acceptedAtMs: service.acceptedAtMs, startMs: service.startedAtMs, plan: template.plan, frequency: template.frequency,
    entryKind: entry.kind, entryEvidenceKey: entry.evidenceKey, paidAcceptanceId: service.paidAcceptanceId,
    termsVersion: service.termsVersion,
    policyReviewVersion: service.policyReviewVersion, setupDecisionRef: setup.decisionRef,
    setupDecision: structuredClone(setup) };
  return { scope, policy, setup, batch, acceptance, month: periodBatch };
}

// Synthetic statement slices. Supply independently expected quantities
// and unit prices, never derive them from the ledger result under test.
function statementPair(closed, following, agreementRef, { base, setup, excess, rate }) {
  const first = closed.snapshot.service.startedAtMs === closed.scenario.period.startMs;
  function doc(batch, original) {
    const { mapping, observedAtMs, scenario: { period } } = batch;
    const invoiceKey = 'document_' + period.startMs;
    const lines = [];
    function line(kind, quantity, rateMinor, interval) {
      lines.push({ lineKey: invoiceKey + '_' + kind, kind, period: { ...interval },
        quantity, rateMinor, amountMinor: quantity * rateMinor });
    }
    line('base', 1, base, period);
    if (original && setup) line('setup', 1, setup, period);
    if (!original && excess) line('voice', excess, rate, closed.scenario.period);
    return { source: 'independent_readback', scope: { ...batch.snapshot.service.scope }, complete: true,
      status: original ? 'original_base' : 'pending_preview', observedAtMs, invoiceKey,
      customerKey: mapping.billingCustomerId, subscriptionKey: mapping.billingSubscriptionId,
      activationReference: mapping.activationReference, agreementRef, basePeriod: { ...period },
      usagePeriod: original ? null : { ...closed.scenario.period }, currency: 'USD',
      usageRevision: original ? null : closed.scenario.snapshot.revision,
      automaticCollection: false, automaticDelivery: false,
      subtotalMinor: lines.reduce((sum, row) => sum + row.amountMinor, 0), lines };
  }
  return { closed, following, initial: first ? doc(closed, true) : null, pending: doc(following, false) };
}

module.exports = { launchFixture, statementPair };
