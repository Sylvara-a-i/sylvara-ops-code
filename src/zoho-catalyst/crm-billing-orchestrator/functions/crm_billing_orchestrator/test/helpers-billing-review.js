"use strict";

const { randomBytes } = require("node:crypto");
const { deriveOperationIdentity } = require("../lib/idempotency");
const { fixture } = require("./helpers-commercial-v2");
const { input, scope: source, january } = require("./helpers-usage-allowance");
const { deriveUsagePolicyReviewContractV2, previewUsageAllowancePeriod } = require("../../../tools/preview-usage-period");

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
  // Service is already active when the carrier answers before the first
  // January AI interval. Adjacent months keep the same paid activation.
  const startedAtMs = Date.UTC(2025, 11, 1);
  const entry = { scope: { ...scope }, kind: "direct_paid", evidenceKey: "synthetic_direct",
    approvedAtMs: startedAtMs - 3 };
  return { scenario, observedAtMs: endMs - 1,
    mapping: { ...scope, evidenceReference: "synthetic_history", activationReference, billingCustomerId: customer.customerId,
      billingSubscriptionId: subscription.subscriptionId, subscriptionReference: subscription.referenceId,
      effectiveFrom: new Date(startMs).toISOString(), effectiveTo: new Date(endMs).toISOString(),
      allowancePeriod: { startMs, endMs }, policyReviewVersion },
    snapshot: { readStatus: "complete", entry,
      service: { scope: { ...scope }, engagementType: "paid_service", origin: "direct_paid",
        activationReference, termsVersion: commercialTermsVersion, policyReviewVersion,
        entryEvidenceKey: entry.evidenceKey, acceptedAtMs: startedAtMs - 1, startedAtMs,
        subscriptionKey: subscription.subscriptionId },
      voice: { scope: { ...scope }, subscriptionKey: subscription.subscriptionId, activationReference,
        revision: scenario.snapshot.revision, complete: true, sessions: scenario.records.map(row => session(row, scope)) },
      crm: { scope: { ...scope }, account: { id: scope.crmAccountId },
        deal: { id: scope.crmDealId, Account_Name: { id: scope.crmAccountId } } },
      billing: { scope: { ...scope }, customer, subscription,
        customerPages: page(customer), subscriptionPages: page({ customerId, subscriptionId: subscription.subscriptionId,
          referenceId: subscription.referenceId }) } } };
}

const time = january.endMs - 10_000;
const pepper = randomBytes(32);

function paidProposal(kind = "reviewed_free_test", planName = "Launch") {
  const core = fixture();
  const version = "policy-v1:" + "d".repeat(64);
  for (const name of Object.keys(core.policyVersions)) core.policyVersions[name] = version;
  for (const plan of Object.values(core.plans)) plan.scopeVersion = version;
  const { scenarioBasis, commercialTermsJson, plan, frequency, policy } = input({ core, plan: planName });
  for (const name of Object.keys(policy)) policy[name] = "synthetic_" + name;
  const terms = deriveUsagePolicyReviewContractV2(commercialTermsJson, plan, frequency, policy);
  const config = { darkMode: false, deploymentEnvironment: owner.environment,
    billingOrganizationId: owner.billingOrganizationId, billingMode: "test", idempotencyPepper: pepper };
  const { billingReference } = deriveOperationIdentity(config, "prepare_paid_subscription",
    owner.crmDealId, { accountId: owner.crmAccountId });
  const entry = { scope: { ...owner }, kind, evidenceKey: "synthetic_" + kind,
    ...(kind === "reviewed_free_test" ? { completedAtMs: time - 40, reviewedAtMs: time - 30, testStatus: "completed" }
      : { approvedAtMs: time - 30 }) };
  const acceptance = { scope: { ...owner }, engagementType: "paid_service", status: "accepted", acceptedAtMs: time - 20,
    entryKind: kind, entryEvidenceKey: entry.evidenceKey, startMs: january.endMs,
    plan, frequency, termsVersion: terms.commercialTermsVersion, policyReviewVersion: terms.reviewVersion };
  const subscription = { scope: { ...owner }, reference: billingReference, complete: true,
    state: "absent", exactMatches: 0, priorAttempt: "none", observedAtMs: time - 10 };
  const binding = { environment: owner.environment, billingMode: owner.billingMode,
    billingOrganizationId: owner.billingOrganizationId, subscriptionReference: billingReference };
  const evidence = { routeRevision: "d".repeat(64), complete: true, observedAtMs: time, binding };
  const receiver = { maxAgeMs: 60_000,
    sender: { ...structuredClone(evidence), readerId: "synthetic_sender", enabled: false, pendingDeliveries: 0 },
    audit: { ...evidence, readerId: "synthetic_audit", mode: "contained", forwarding: false, unresolved: 0,
      accessChanges: 0, serviceChanges: 0, invitations: 0, externalSends: 0 } };
  return { data: { scenarioBasis, engagementType: "paid_service", entry, acceptance,
    subscription, plan, frequency, commercialTermsJson, policy },
    ports: { config, scope: owner, receiver, nowMs: time } };
}

module.exports = { owner, month, session, paidProposal, paidReviewTime: time };
