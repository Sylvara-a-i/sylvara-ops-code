"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const test = require("node:test");
const { installOfflineGuard } = require("../../../../revenue-desk-release/test/helpers/offline-guard");
const guard = installOfflineGuard();
const { reviewPaidEligibility } = require("../../../tools/paid-eligibility");
const { deriveUsagePolicyReviewContractV2 } = require("../../../tools/preview-usage-period");
const { deriveOperationIdentity } = require("../lib/idempotency");
const { fixture } = require("./helpers-commercial-v2");
const { input, january } = require("./helpers-usage-allowance");
const { owner } = require("./helpers-billing-review");
test.after(() => { assert.deepEqual(guard.blocked, []); guard.restore(); });

const time = january.endMs - 10_000;
const pepper = randomBytes(32);
const sha = value => createHash("sha256").update(value).digest("hex");

function proposal(kind = "reviewed_free_test", planName = "Launch") {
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

function synced() {
  const candidate = proposal("direct_paid");
  const { sender, audit } = candidate.ports.receiver;
  const { billingOrganizationId, subscriptionReference } = sender.binding;
  const binding = sha(JSON.stringify([billingOrganizationId, subscriptionReference, sender.routeRevision]));
  const scope = { billing: "TEST", creator: "Development", binding };
  const sourceAlias = "SyntheticBillingSource";
  const accounts = [{ ID: "301", Customer_ID: "201" }];
  const sequence = [["subscription_created", "Trial"], ["subscription_activation", "Live"],
    ["subscription_unpaid", "Unpaid"], ["subscription_cancelled", "Canceled"]];
  sender.enabled = true;
  sender.eventTypes = sequence.map(([type]) => type);
  Object.assign(audit, { mode: "sync_only", forwarding: true, signatureVerified: true, durableClaims: true });
  let previousRows = [];
  audit.steps = sequence.map(([type, status], index) => {
    const id = String(101 + index);
    const event = { id, type, time: new Date(time - 5000 + index).toISOString(), fingerprint: sha(id),
      key: sha(["development", sourceAlias, id].join("\0")) };
    const fields = { Customer_ID: "201", Subscription_ID: "202", Subscription_Status: status };
    if (index === 3) fields.Cancellation_Date = event.time.slice(0, 10);
    const plan = { fields, accountId: "301", subscriptionId: index === 0 ? null : "302" };
    const receipt = { accountId: "301", subscriptionId: "302", projectionDigest: sha(JSON.stringify([
      "201", "202", status, fields.Cancellation_Date ?? null, "301", plan.subscriptionId])) };
    const evidence = { scope, eventKey: event.key, complete: true };
    const subscriptions = [{ ID: "302", Account: { ID: "301" }, ...fields }];
    const changes = index === 0 ? { ...fields, Account: "301" } : { Subscription_Status: status };
    if (index === 3) changes.Cancellation_Date = fields.Cancellation_Date;
    const writes = [{ form: "Subscriptions", action: index === 0 ? "insert" : "update", id: "302", changes }];
    const observations = {
      before: { ...evidence, accounts, subscriptions: previousRows },
      after: { ...evidence, accounts, subscriptions },
      journal: { ...evidence, records: [{ state: "confirmed", event, plan, receipt }] },
      audit: { ...evidence, writes, invitations: [], accessChanges: [], serviceChanges: [] },
    };
    previousRows = subscriptions;
    // Separate every projection so damaged evidence cannot rewrite its own expectation.
    return { approved: { scope, sourceAlias, event, ...plan }, readbackBeforeAck: true,
      observations: JSON.parse(JSON.stringify(observations)) };
  });
  return candidate;
}

function decide({ data, ports }) {
  const result = reviewPaidEligibility(data, ports);
  for (const key of ["conversionConfirmed", "billingAuthority", "paidExecutionEligible",
    "postingCapability", "automaticBilling"]) assert.equal(result[key], false);
  assert.equal(result.chargeMinor, null);
  return result;
}

function held(candidate, reason) {
  const result = decide(candidate);
  assert.equal(result.status, "held");
  assert.equal(result.attribution, null);
  assert.deepEqual(result.holds, [reason]);
}

test("post-review and direct paid have truthful, distinct attribution under one stable Deal key", () => {
  const reviewed = decide(proposal());
  const direct = decide(proposal("direct_paid"));
  for (const row of [reviewed, direct]) {
    assert.equal(row.status, "eligible_for_review");
    assert.equal(row.receiver, "contained");
    assert.ok(row.holds.includes("operator_review_required"));
  }
  assert.deepEqual(reviewed.attribution, { path: "reviewed_free_test", origin: "free_test",
    target: "paid_service", resultsReviewAtMs: time - 30 });
  assert.deepEqual(direct.attribution, { path: "direct_paid", origin: "direct_paid",
    target: "paid_service", resultsReviewAtMs: null });
  assert.equal(direct.operationKey, reviewed.operationKey);
  assert.notEqual(direct.operationFingerprint, reviewed.operationFingerprint);
  const changed = proposal();
  changed.data.acceptance.acceptedAtMs++;
  const revised = decide(changed);
  assert.equal(revised.operationKey, reviewed.operationKey);
  assert.notEqual(revised.operationFingerprint, reviewed.operationFingerprint);
});

test("direct paid requires explicit approval and cannot acquire free-test credit", () => {
  for (const edit of [
    e => { delete e.approvedAtMs; }, e => { e.testStatus = "completed"; },
    e => { e.reviewedAtMs = time - 25; }, e => { e.approvedAtMs = time; },
  ]) {
    const candidate = proposal("direct_paid");
    edit(candidate.data.entry);
    held(candidate, "entry_evidence_invalid");
  }
  for (const edit of [
    e => { e.testStatus = "in_progress"; }, e => { e.completedAtMs = time - 25; },
    e => { e.reviewedAtMs = time; }, e => { delete e.reviewedAtMs; },
  ]) {
    const candidate = proposal();
    edit(candidate.data.entry);
    held(candidate, "entry_evidence_invalid");
  }
});

test("all three snapshots must match the selected company, configuration and TEST owner", () => {
  for (const engagement of ["sales_demo", "free_test", "pilot", undefined]) {
    const candidate = proposal("direct_paid");
    candidate.data.engagementType = candidate.data.acceptance.engagementType = engagement;
    held(candidate, "ownership_unverified");
  }
  for (const key of ["entry", "acceptance", "subscription"]) {
    for (const field of ["crmAccountId", "clientId", "configurationVersion", "billingOrganizationId"]) {
      const candidate = proposal();
      candidate.data[key].scope[field] = "foreign";
      held(candidate, "ownership_unverified");
    }
  }
  const production = proposal("direct_paid");
  production.ports.config.deploymentEnvironment = "production";
  held(production, "ownership_unverified");
  const live = proposal();
  live.ports.config.billingMode = "live";
  held(live, "ownership_unverified");
});

test("acceptance must cover the exact entry, v2 plan, policy, version and UTC start", () => {
  held(proposal("direct_paid", "Growth"), "acceptance_unverified");
  for (const edit of [
    d => { d.acceptance.termsVersion = "old"; }, d => { d.policy.rounding = "changed"; },
    d => { d.acceptance.engagementType = "sales_demo"; },
    d => { d.policy.disputes = null; }, d => { d.frequency = "annual"; },
    d => { d.plan = "Scale"; }, d => { d.acceptance.entryKind = "direct_paid"; },
    d => { d.acceptance.entryEvidenceKey = "other"; }, d => { d.acceptance.status = "canceled"; },
    d => { d.acceptance.startMs = january.startMs; }, d => { d.acceptance.acceptedAtMs = time + 1; },
  ]) {
    const candidate = proposal();
    edit(candidate.data);
    held(candidate, "acceptance_unverified");
  }
});

test("ambiguous, duplicate, prior, canceled or stale subscription evidence never releases another preparation",
  () => {
    for (const change of [{ state: "canceled" }, { state: "active" }, { complete: false },
      { exactMatches: 2 }, { priorAttempt: "lost_response" }, { reference: "other" },
      { observedAtMs: time - 60_000 }, { observedAtMs: time + 1 }]) {
      const candidate = proposal("direct_paid");
      Object.assign(candidate.data.subscription, change);
      held(candidate, "subscription_reconciliation_required");
    }
    const expired = proposal();
    expired.ports.nowMs += 59_995;
    held(expired, "subscription_reconciliation_required");
  });

test("no sender flags, shared readers, unbound receipts or stale route can prove containment", () => {
  for (const change of [
    r => { delete r.sender; }, r => { r.audit = r.sender; },
    r => { r.audit = { ok: true, status: 204 }; }, r => { r.maxAgeMs = Number.NaN; },
    r => { r.sender.pendingDeliveries = 1; }, r => { r.sender.enabled = true; },
    ...[{ readerId: "synthetic_sender" }, { observedAtMs: time - 60_000 }, { complete: false },
      { routeRevision: "a".repeat(64) }, { binding: {} }, { forwarding: true }, { unresolved: 1 }]
      .map(patch => r => Object.assign(r.audit, patch)),
  ]) {
    const candidate = proposal();
    candidate.data.receiverHealthy = true;
    change(candidate.ports.receiver);
    held(candidate, "receiver_unverified");
  }
});

test("sync-only proof requires four linked exact readbacks, no repeat writes and no access changes", () => {
  const ok = decide(synced());
  assert.equal(ok.receiver, "sync_only");
  for (const edit of [
    a => { a.steps.pop(); }, a => { a.steps.reverse(); },
    a => {
      const fingerprint = a.steps[0].approved.event.fingerprint;
      a.steps[1].approved.event.fingerprint = fingerprint;
      a.steps[1].observations.journal.records[0].event.fingerprint = fingerprint;
    },
    a => { a.steps[0].approved.subscriptionId = "302"; },
    a => { a.steps[1].observations.before.subscriptions[0].Account.ID = "999"; },
    a => { a.steps[2].observations.journal.records[0].state = "pending"; },
    a => { a.steps[3].observations.after.subscriptions[0].Cancellation_Date = "2026-02-31"; },
    a => { a.steps[0].observations.audit.writes.pop(); },
    a => { a.steps[1].observations.audit.writes.push({}); },
    a => { a.steps[3].readbackBeforeAck = false; },
    a => { a.durableClaims = false; }, a => { a.signatureVerified = false; },
    a => { a.serviceChanges = 1; }, a => { a.invitations = 1; }, a => { a.externalSends = 1; },
  ]) {
    const candidate = synced();
    edit(candidate.ports.receiver.audit);
    held(candidate, "receiver_unverified");
  }
  const other = synced();
  other.ports.receiver.sender.routeRevision = other.ports.receiver.audit.routeRevision = "a".repeat(64);
  held(other, "receiver_unverified");
});
