"use strict";

const { input, scope: source, january } = require("./helpers-usage-allowance");
const { previewUsageAllowancePeriod } = require("../../../tools/preview-usage-period");

const owner = Object.freeze({
  environment: "development", clientId: "synthetic_client", locationKey: "synthetic_location",
  deploymentId: "synthetic_deployment",
  configurationVersionId: "synthetic_configuration_id", configurationVersion: source.configurationVersion,
  crmAccountId: source.accountKey, crmDealId: "10000001",
  billingOrganizationId: "synthetic_organization", billingMode: "test",
});

const activationFor = subscriptionKey => "activation_" + subscriptionKey;

function session(row, scope = owner) {
  return { callKey: row.callKey, sessionKey: "session_" + row.callKey, version: row.version,
    scope: { ...scope }, engagementType: "paid_service", activationReference: activationFor(row.scope.subscriptionKey),
    subscriptionKey: row.scope.subscriptionKey,
    carrierConnectedAtMs: row.startMs - 5000, carrierEndedAtMs: row.endMs,
    noticeCompletedAtMs: row.startMs - 2000, consentAtMs: row.startMs - 1000,
    connectedAtMs: row.startMs, closedAtMs: row.endMs, handoffAtMs: null,
    finalUsageVerified: true, supplierSeconds: Math.ceil(row.durationMs / 1000) };
}

function month(scenario = input(), scope = owner, customerId = "synthetic_customer") {
  const { startMs, endMs } = scenario.period;
  const customer = { customerId, crmAccountId: scope.crmAccountId };
  const subscription = { subscriptionId: scenario.scope.subscriptionKey, customerId: customer.customerId,
    referenceId: "synthetic_reference", status: "active", cancellationAtMs: null, termChangeAtMs: null };
  const page = item => [{ page: 1, hasMorePage: false, items: [structuredClone(item)] }];
  const { policyReviewVersion, commercialTermsVersion } = previewUsageAllowancePeriod(scenario);
  const activationReference = activationFor(subscription.subscriptionId);
  // Adjacent allowance periods belong to the original paid activation.
  const entry = { scope: { ...scope }, kind: "direct_paid", evidenceKey: "synthetic_direct",
    approvedAtMs: january.startMs - 3 };
  return { scenario, observedAtMs: endMs - 1,
    mapping: { ...scope, evidenceReference: "synthetic_history", activationReference, billingCustomerId: customer.customerId,
      billingSubscriptionId: subscription.subscriptionId, subscriptionReference: subscription.referenceId,
      effectiveFrom: new Date(startMs).toISOString(), effectiveTo: new Date(endMs).toISOString(),
      allowancePeriod: { startMs, endMs }, policyReviewVersion },
    snapshot: { readStatus: "complete", entry,
      service: { scope: { ...scope }, engagementType: "paid_service", origin: "direct_paid",
        activationReference, termsVersion: commercialTermsVersion, policyReviewVersion,
        entryEvidenceKey: entry.evidenceKey, acceptedAtMs: january.startMs - 1, startedAtMs: january.startMs,
        subscriptionKey: subscription.subscriptionId },
      voice: { scope: { ...scope }, subscriptionKey: subscription.subscriptionId, activationReference,
        revision: scenario.snapshot.revision, complete: true, sessions: scenario.records.map(row => session(row, scope)) },
      crm: { scope: { ...scope }, account: { id: scope.crmAccountId },
        deal: { id: scope.crmDealId, Account_Name: { id: scope.crmAccountId } } },
      billing: { scope: { ...scope }, customer, subscription,
        customerPages: page(customer), subscriptionPages: page({ customerId, subscriptionId: subscription.subscriptionId,
          referenceId: subscription.referenceId }) } } };
}

module.exports = { owner, month, session };
