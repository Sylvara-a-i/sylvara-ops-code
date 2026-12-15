"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const test = require("node:test");
const { normalizeEvent } = require("../lib/normalize-event");
const { reconcileSyncOnly } = require("../tools/reconcile-sync-only");
const { TEST_EVENT_TIME, TEST_NOW_MS } = require("./helpers");

const sequence = [
  ["subscription_created", null, "Trial"],
  ["subscription_activation", "Trial", "Live"],
  ["subscription_unpaid", "Live", "Unpaid"],
  ["subscription_cancelled", "Unpaid", "Canceled"],
];

function fixture(step = 1, sourceAlias = "SyntheticBillingSource") {
  const [type, previous, status] = sequence[step];
  const payload = { event_id: String(101 + step), event_type: type, event_time: TEST_EVENT_TIME };
  const normalized = normalizeEvent(payload, {
    deploymentEnvironment: "development", billingSourceKey: sourceAlias,
    eventFingerprintSecret: randomBytes(32), allowedEventTypes: [type],
    maxEventAgeSeconds: 300, maxFutureSkewSeconds: 30,
  }, { rawBody: Buffer.from(JSON.stringify(payload)), nowMs: TEST_NOW_MS });
  const event = {
    id: normalized.sourceEventId, type: normalized.eventType, time: normalized.downstreamEnvelope.billing_event_time,
    key: normalized.eventKey, fingerprint: normalized.eventFingerprint,
  };
  const scope = { billing: "TEST", creator: "Development", binding: "a".repeat(64) };
  const fields = { Customer_ID: "201", Subscription_ID: "202", Subscription_Status: status };
  if (step === 3) fields.Cancellation_Date = "2026-08-04";
  const plan = { fields, accountId: "301", subscriptionId: step === 0 ? null : "302" };
  const approved = { scope, sourceAlias, event, ...plan };
  const projectionDigest = createHash("sha256").update(JSON.stringify([
    "201", "202", status, fields.Cancellation_Date ?? null, "301", step === 0 ? null : "302",
  ])).digest("hex");
  const receipt = { accountId: "301", subscriptionId: "302", projectionDigest };
  const evidence = { scope, eventKey: event.key, complete: true };
  const accounts = [{ ID: "301", Customer_ID: "201" }];
  const row = { ID: "302", Account: { ID: "301" }, Customer_ID: "201", Subscription_ID: "202" };
  const changes = step === 0 ? { ...fields, Account: "301" } : { Subscription_Status: status };
  if (step === 3) changes.Cancellation_Date = "2026-08-04";
  const write = { form: "Subscriptions", action: step === 0 ? "insert" : "update", id: "302", changes };
  // Use separate values for every read so corrupting one cannot update the expectation.
  return [approved, JSON.parse(JSON.stringify({
    before: { ...evidence, accounts, subscriptions: step === 0 ? [] : [{ ...row, Subscription_Status: previous }] },
    after: { ...evidence, accounts, subscriptions: [{ ...row, ...fields }] },
    journal: { ...evidence, records: [{ state: "confirmed", event, plan, receipt }] },
    audit: { ...evidence, writes: [write], invitations: [], accessChanges: [], serviceChanges: [] },
  }))];
}

for (const [step, [type]] of sequence.entries()) {
  test(`independent sync-only evidence matches ${type} without changing its input`, () => {
    const input = fixture(step);
    const original = structuredClone(input);
    assert.equal(reconcileSyncOnly(...input), "matched");
    assert.deepEqual(input, original);
  });
}

test("matching projections cannot authorize an alias rejected by the gateway", () => {
  for (const alias of ["0Source", "Source-name", "_Source", "A".repeat(65)]) {
    assert.equal(reconcileSyncOnly(...fixture(1, alias)), "reconciliation_required");
  }
});

const invalid = [
  ["unknown source", (_, a) => { a.sourceAlias = "Other"; }],
  ["cross-run journal", o => { o.journal.scope.binding = "b".repeat(64); }],
  ["different event", o => { o.journal.records[0].event.fingerprint = "f".repeat(64); }],
  ["duplicate seal", o => { o.journal.records.push(o.journal.records[0]); }],
  ["lost acknowledgment with no seal", o => { o.journal.records[0].state = "in_flight"; }],
  ["wrong plan", o => { o.journal.records[0].plan.fields.Customer_ID = "999"; }],
  ["wrong insert receipt", o => { o.journal.records[0].receipt.subscriptionId = "999"; }, 0],
  ["changed projection", o => { o.journal.records[0].receipt.projectionDigest = "0".repeat(64); }],
  ["different target account", o => { o.after.subscriptions[0].Account.ID = "999"; }],
  ["moved subscription", o => { o.after.subscriptions[0].ID = "997"; }],
  ["duplicate customer", o => { o.before.accounts.push(o.before.accounts[0]); }],
  ["duplicate subscription", o => { o.after.subscriptions.push(o.after.subscriptions[0]); }],
  ["wrong terminal status", o => { o.after.subscriptions[0].Subscription_Status = "Live"; }, 2],
  ["out of order", o => { o.before.subscriptions[0].Subscription_Status = "Unpaid"; }],
  ["postimage already matched", o => { o.before = o.after; }],
  ["active with stale cancellation", o => { o.after.subscriptions[0].Cancellation_Date = "2026-08-01"; }],
  ["wrong cancellation date", o => { o.after.subscriptions[0].Cancellation_Date = "2026-08-02"; }, 3],
  ["missing account", o => { o.before.accounts = []; }],
  ["partial query", o => { o.after.complete = false; }],
  ["partial audit", o => { delete o.audit.invitations; }],
  ["unresolved outcome", o => { o.ambiguous = true; }],
  ["no audit", o => { delete o.audit; }],
  ["duplicate write", o => { o.audit.writes.push(o.audit.writes[0]); }],
  ["no write", o => { o.audit.writes = []; }],
  ["unauthorized write field", o => { o.audit.writes[0].changes.Provision = true; }],
  ["unknown effect", o => { o.audit.other = true; }],
  ...["invitations", "serviceChanges", "accessChanges"].map(key =>
    [key, o => { o.audit[key].push({ reversed: true }); }]),
];

for (const [name, corrupt, step] of invalid) {
  test(`holds sync-only reconciliation on ${name}`, () => {
    const [approved, observations] = fixture(step);
    corrupt(observations, approved);
    assert.equal(reconcileSyncOnly(approved, observations), "reconciliation_required");
  });
}

test("a matching journal or acknowledgment alone cannot confirm the business result", () => {
  const [approved, { journal }] = fixture();
  for (const input of [undefined, { journal }, { accepted: true, authoritative_readback: true }]) {
    assert.equal(reconcileSyncOnly(approved, input), "reconciliation_required");
  }
});

test("agreement on the wrong environment or malformed event still requires reconciliation", () => {
  for (const [property, value] of [["billing", "LIVE"], ["creator", "Production"], ["binding", ""]]) {
    const [approved, observations] = fixture();
    approved.scope[property] = value;
    for (const read of Object.values(observations)) read.scope[property] = value;
    assert.equal(reconcileSyncOnly(approved, observations), "reconciliation_required");
  }
  for (const [property, value] of [["type", "other"], ["time", "2026-02-30T11:59:00Z"], ["id", 101]]) {
    const [approved, observations] = fixture();
    approved.event[property] = value;
    observations.journal.records[0].event[property] = value;
    assert.equal(reconcileSyncOnly(approved, observations), "reconciliation_required");
  }
});
