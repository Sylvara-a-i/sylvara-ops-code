"use strict";

const { isDeepStrictEqual } = require("node:util");
const { createHash } = require("node:crypto");
const { deriveUsagePolicyReviewContractV2 } = require("./preview-usage-period");
const { freeze } = require("./usage-allowance-scenario");
const { deriveOperationIdentity } = require("../functions/crm_billing_orchestrator/lib/idempotency");
const { validReviewOwner } = require("./billing-review-scope");
const { reconcileSyncOnly } = require("../../billing-webhook-gateway/tools/reconcile-sync-only");

const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const dayMs = 86_400_000;
const evidenceKey = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const events = ["subscription_created", "subscription_activation", "subscription_unpaid", "subscription_cancelled"];
const disabled = { paidExecutionEligible: false, billingAuthority: false, postingCapability: false,
  conversionConfirmed: false, automaticBilling: false, chargeMinor: null };

function held(reason) {
  return freeze({ ...disabled, status: "held", holds: [reason], attribution: null });
}

function validEntry(entry, acceptedAtMs) {
  if (!evidenceKey(entry.evidenceKey)) return false;
  if (entry.kind === "direct_paid") {
    // Direct sales have their own approval. Never infer one from an absent test.
    return isDeepStrictEqual(Object.keys(entry).sort(),
      ["approvedAtMs", "evidenceKey", "kind", "scope"])
      && timestamp(entry.approvedAtMs) && entry.approvedAtMs <= acceptedAtMs;
  }
  return entry.kind === "reviewed_free_test"
    && isDeepStrictEqual(Object.keys(entry).sort(),
      ["completedAtMs", "evidenceKey", "kind", "reviewedAtMs", "scope", "testStatus"])
    && entry.testStatus === "completed" && timestamp(entry.completedAtMs)
    && timestamp(entry.reviewedAtMs) && entry.completedAtMs <= entry.reviewedAtMs
    && entry.reviewedAtMs <= acceptedAtMs;
}

// Reuse the gateway's exact TEST sequence and receipt checks. In particular,
// the create step binds a null pre-insert ID and the resulting physical ID.
function verifiedSequence(sender, audit, binding) {
  if (audit.signatureVerified !== true || audit.durableClaims !== true
    || !Array.isArray(sender.eventTypes) || !isDeepStrictEqual([...sender.eventTypes].sort(), [...events].sort())
    || !Array.isArray(audit.steps) || audit.steps.length !== events.length) return false;
  const expected = createHash("sha256").update(JSON.stringify([binding.billingOrganizationId,
    binding.subscriptionReference, sender.routeRevision])).digest("hex");
  const keys = new Set();
  let pair, previous;
  for (const [index, step] of audit.steps.entries()) {
    if (step?.readbackBeforeAck !== true
      || reconcileSyncOnly(step.approved, step.observations) !== "matched") return false;
    const { event, sourceAlias, scope } = step.approved;
    const { before, after } = step.observations;
    const current = { sourceAlias, accounts: before.accounts };
    if (event.type !== events[index] || scope.binding !== expected || keys.has(event.key)
      || Date.parse(event.time) > audit.observedAtMs || (previous && (Date.parse(event.time) < previous.time
        || !isDeepStrictEqual(before.subscriptions, previous.subscriptions) || !isDeepStrictEqual(pair, current)))) {
      return false;
    }
    keys.add(event.key);
    pair = current;
    previous = { subscriptions: after.subscriptions, time: Date.parse(event.time) };
  }
  return true;
}

function receiverStatus(receiver, binding, at) {
  const { sender, audit, maxAgeMs } = receiver;
  for (const read of [sender, audit]) {
    if (read?.complete !== true || !isDeepStrictEqual(read.binding, binding)
      || !evidenceKey(read.readerId) || typeof read.routeRevision !== "string"
      || !/^[a-f0-9]{64}$/.test(read.routeRevision) || !timestamp(read.observedAtMs)
      || read.observedAtMs > at || at - read.observedAtMs >= maxAgeMs) return null;
  }
  if (sender.readerId === audit.readerId || sender.routeRevision !== audit.routeRevision
    || sender.pendingDeliveries !== 0 || audit.unresolved !== 0 || audit.accessChanges !== 0
    || audit.serviceChanges !== 0 || audit.invitations !== 0 || audit.externalSends !== 0) return null;
  if (sender.enabled === false && audit.mode === "contained" && audit.forwarding === false) return "contained";
  if (sender.enabled === true && audit.mode === "sync_only" && audit.forwarding === true
    && verifiedSequence(sender, audit, binding)) return "sync_only";
  return null;
}

/** Compare synthetic, independent snapshots without accepting any transport or
 * write adapter. Eligibility releases only local review, never a subscription.
 */
function reviewPaidEligibility(input, { scope, config, receiver, nowMs: time } = {}) {
  if (!input || !validReviewOwner(scope) || !timestamp(time)) return held("ownership_unverified");
  const { entry, acceptance, subscription, commercialTermsJson, plan, frequency, policy } = input;
  if (input.scenarioBasis !== "synthetic" || input.engagementType !== "paid_service"
    || !config || config.billingMode !== "test"
    || !Buffer.isBuffer(config.idempotencyPepper) || config.idempotencyPepper.length < 32
    || !/^[1-9][0-9]{7,29}$/.test(scope.crmDealId)
    || scope.billingOrganizationId !== config.billingOrganizationId
    || scope.environment !== config.deploymentEnvironment || config.darkMode !== false
    || ![entry, acceptance, subscription].every(row => isDeepStrictEqual(row?.scope, scope))) {
    return held("ownership_unverified");
  }
  let terms;
  try { terms = deriveUsagePolicyReviewContractV2(commercialTermsJson, plan, frequency, policy); }
  catch { return held("acceptance_unverified"); }
  const today = Math.floor(time / dayMs) * dayMs;
  if (plan !== "Launch" || frequency !== "monthly" || acceptance.status !== "accepted"
    || acceptance.engagementType !== input.engagementType
    || !timestamp(acceptance.acceptedAtMs)
    || acceptance.acceptedAtMs > time || !timestamp(acceptance.startMs)
    || acceptance.startMs % dayMs !== 0 || acceptance.startMs < today || acceptance.startMs > today + 366 * dayMs
    || acceptance.entryKind !== entry.kind
    || acceptance.entryEvidenceKey !== entry.evidenceKey
    || acceptance.plan !== plan || acceptance.frequency !== frequency
    || acceptance.termsVersion !== terms.commercialTermsVersion
    || acceptance.policyReviewVersion !== terms.reviewVersion
    || terms.unresolvedPolicyChoices.length || !terms.commercialTermsPreview.scopeVersion
    || Object.values(terms.commercialTermsPreview.policyVersions).includes(null)) {
    return held("acceptance_unverified");
  }
  if (!validEntry(entry, acceptance.acceptedAtMs)) return held("entry_evidence_invalid");

  // Retain the same Deal/action reference across paths, corrections and retries.
  // The fingerprint changes on a different accepted proposal, never the key.
  const identity = deriveOperationIdentity(config, "prepare_paid_subscription", scope.crmDealId, {
    accountId: scope.crmAccountId, clientId: scope.clientId, billingOrganizationId: scope.billingOrganizationId,
    locationKey: scope.locationKey,
    deploymentId: scope.deploymentId, configurationVersionId: scope.configurationVersionId,
    configurationVersion: scope.configurationVersion, entryKind: entry.kind, entryEvidenceKey: entry.evidenceKey,
    entryAtMs: entry.reviewedAtMs ?? entry.approvedAtMs, completedAtMs: entry.completedAtMs ?? 0,
    acceptedAtMs: acceptance.acceptedAtMs, startMs: acceptance.startMs,
    termsVersion: terms.commercialTermsVersion, policyReviewVersion: terms.reviewVersion, plan, frequency,
  });
  if (!Number.isSafeInteger(receiver?.maxAgeMs) || receiver.maxAgeMs <= 0) return held("receiver_unverified");
  if (subscription.complete !== true || subscription.reference !== identity.billingReference
    || subscription.state !== "absent" || subscription.priorAttempt !== "none"
    || subscription.exactMatches !== 0 || !timestamp(subscription.observedAtMs)
    || subscription.observedAtMs < acceptance.acceptedAtMs || subscription.observedAtMs > time
    || time - subscription.observedAtMs >= receiver.maxAgeMs) {
    return held("subscription_reconciliation_required");
  }
  const { kind: path, reviewedAtMs } = entry;
  const safety = receiverStatus(receiver, {
    environment: scope.environment, billingMode: scope.billingMode,
    billingOrganizationId: scope.billingOrganizationId, subscriptionReference: identity.billingReference,
  }, time);
  if (!safety) return held("receiver_unverified");
  const reviewed = path === "reviewed_free_test";
  return freeze({ ...disabled, status: "eligible_for_review", receiver: safety,
    operationKey: identity.operationKey, operationFingerprint: identity.operationFingerprint,
    attribution: { path, origin: reviewed ? "free_test" : "direct_paid",
      target: "paid_service", resultsReviewAtMs: reviewed ? reviewedAtMs : null },
    holds: [...terms.commercialTermsPreview.holds, "operator_review_required"] });
}

module.exports = { reviewPaidEligibility };
