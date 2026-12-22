"use strict";

const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { loadConfig } = require("../../lib/config");
const { handleBillingWebhook } = require("../../lib/handler");
const { createCatalystIdempotencyStore } = require("../../lib/idempotency");
const { normalizeEvent } = require("../../lib/normalize-event");
const { reconcileSyncOnly } = require("../../tools/reconcile-sync-only");
const { creatorEnvironment, signedRequest, CREATOR_DESTINATION_SHA256,
  TEST_SOURCE_REVISION } = require("../helpers");

const sequence = [
  ["subscription_created", "Trial"],
  ["subscription_activation", "Live"],
  ["subscription_unpaid", "Unpaid"],
  ["subscription_cancelled", "Canceled"],
];
const accounts = [{ ID: "301", Customer_ID: "201" }];
const rowId = "302";
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");

// Only the table is simulated. Claim conflicts, ambiguous updates and duplicate
// decisions belong to the gateway store. This cannot prove hosted atomicity.
function memoryInbox(rows) {
  const table = {
    insertRow(input) {
      if (rows.has(input.EVENT_KEY)) throw Object.assign(Error("Duplicate"), { code: "DUPLICATE_SAMPLE" });
      const row = { ...input, ROWID: String(rows.size + 1) };
      rows.set(input.EVENT_KEY, row);
      return { ROWID: row.ROWID };
    },
    updateRow(input) {
      Object.assign([...rows.values()].find(row => row.ROWID === input.ROWID), input);
    },
  };
  return {
    datastore: () => ({ table: () => table }),
    zcql: () => ({ executeZCQLQuery: query => structuredClone([...rows.values()].filter(row =>
      query.endsWith("WHERE ROWID = " + row.ROWID) || query.endsWith("WHERE EVENT_KEY = '" + row.EVENT_KEY + "'"))) }),
  };
}

/** One seeded account and one subscription in memory. No SDK, transport or account creation. */
function fixedPair(binding, nowMs) {
  const scope = { billing: "TEST", creator: "Development", binding };
  const eventTypes = sequence.map(([type]) => type);
  const config = loadConfig(creatorEnvironment({ ALLOWED_EVENT_TYPES: eventTypes.join(","),
    CREATOR_FIELD_ALLOWLIST: "data.status" }), { nowMs,
    artifactCreatorDestinationSha256: CREATOR_DESTINATION_SHA256, artifactSourceRevision: TEST_SOURCE_REVISION });
  const inbox = new Map();
  const store = createCatalystIdempotencyStore(memoryInbox(inbox), config);
  const state = { accounts: structuredClone(accounts), subscriptions: [], writes: [], journal: new Map(),
    steps: [], afterComplete: true, loseAck: false, unresolved: 0 };
  const payloads = sequence.map(([type, status], index) => ({
    event_id: String(101 + index), event_type: type, event_time: new Date(nowMs - 5000 + index).toISOString(),
    data: { status },
  }));

  // The fixture's source sequence is pinned independently of the signed request.
  // Never let a changed request, even if signed, choose a target or transition.
  async function deliver(envelope) {
    const index = state.steps.length;
    const payload = payloads[index];
    if (!payload || state.unresolved) throw Error("No eligible transition");
    const expected = normalizeEvent(payload, config, { nowMs, rawBody: Buffer.from(JSON.stringify(payload)) });
    const claim = inbox.get(envelope.event_key);
    if (!isDeepStrictEqual(envelope, expected.downstreamEnvelope) || claim?.STATUS !== "processing"
      || claim.EVENT_FINGERPRINT !== expected.eventFingerprint || state.journal.has(envelope.event_key)) {
      throw Error("Unexpected claim");
    }
    const event = { key: envelope.event_key, fingerprint: claim.EVENT_FINGERPRINT, id: claim.SOURCE_EVENT_ID,
      type: claim.EVENT_TYPE, time: envelope.billing_event_time };
    const evidence = { scope, eventKey: event.key, complete: true };
    const snapshot = () => structuredClone({ ...evidence, accounts: state.accounts, subscriptions: state.subscriptions });
    const before = snapshot();
    const prior = state.steps.at(-1);
    if (!isDeepStrictEqual(before.accounts, accounts)
      || !isDeepStrictEqual(before.subscriptions, prior?.observations.after.subscriptions ?? [])
      || (prior && (!prior.readbackBeforeAck || !isDeepStrictEqual(state.journal.get(prior.approved.event.key),
        prior.observations.journal.records[0])))) throw Error("Prior state unresolved");

    const fields = { Customer_ID: accounts[0].Customer_ID, Subscription_ID: "202", Subscription_Status: payload.data.status };
    if (event.type === "subscription_cancelled") fields.Cancellation_Date = payload.event_time.slice(0, 10);
    const plan = { fields, accountId: accounts[0].ID, subscriptionId: index ? rowId : null };
    const approved = structuredClone({ scope, sourceAlias: config.billingSourceKey, event, ...plan });
    const record = { state: "in_flight", event, plan };
    state.journal.set(event.key, record);
    const changes = index ? { Subscription_Status: fields.Subscription_Status } : { ...fields, Account: plan.accountId };
    if (fields.Cancellation_Date) changes.Cancellation_Date = fields.Cancellation_Date;
    const offset = state.writes.length;
    state.writes.push({ form: "Subscriptions", action: index ? "update" : "insert", id: rowId, changes });
    if (index) Object.assign(state.subscriptions[0], changes);
    else state.subscriptions.push({ ...changes, ID: rowId, Account: { ID: changes.Account } });

    const after = snapshot();
    const expectedRows = [{ ID: rowId, Account: { ID: plan.accountId }, ...fields }];
    if (!state.afterComplete || !isDeepStrictEqual(after.subscriptions, expectedRows)) {
      throw Error("Subscription readback incomplete");
    }
    // The insert plan has no prior row ID. The receipt must also attest to
    // the physical row returned by the separate post-write read.
    record.receipt = { accountId: after.accounts[0].ID, subscriptionId: after.subscriptions[0].ID,
      projectionDigest: digest([fields.Customer_ID, fields.Subscription_ID, fields.Subscription_Status,
        fields.Cancellation_Date ?? null, plan.accountId, plan.subscriptionId]) };
    record.state = "confirmed";
    const observations = { before, after,
      journal: structuredClone({ ...evidence, records: [state.journal.get(event.key)] }),
      audit: structuredClone({ ...evidence, writes: state.writes.slice(offset), invitations: [], accessChanges: [], serviceChanges: [] }) };
    if (reconcileSyncOnly(approved, observations) !== "matched") throw Error("Unverified transition");
    state.steps.push({ approved, observations, readbackBeforeAck: false });
    if (state.loseAck) throw Error("Lost acknowledgment");
  }

  async function send(index, override) {
    const request = signedRequest(config, { ...payloads[index], ...override });
    const result = await handleBillingWebhook(request, { config, store, creatorClient: { deliver }, nowMs });
    if (result.status !== 200) state.unresolved++;
    else if (!result.body.duplicate) state.steps.at(-1).readbackBeforeAck = true;
    return result;
  }

  // Re-read the inbox, journal and pair at review time. A past positive
  // response cannot mask missing evidence or a later unrelated mutation.
  function observe() {
    const { steps, writes, journal, unresolved } = state;
    const latest = steps.at(-1)?.observations.after;
    const complete = state.afterComplete && isDeepStrictEqual(state.accounts, latest?.accounts)
      && isDeepStrictEqual(state.subscriptions, latest?.subscriptions)
      && isDeepStrictEqual(writes, steps.flatMap(step => step.observations.audit.writes));
    const signatureVerified = steps.length === sequence.length && steps.every(({ approved: { event } }) =>
      inbox.get(event.key)?.EVENT_FINGERPRINT === event.fingerprint);
    const durableClaims = steps.length === journal.size && steps.every(({ approved, observations }) =>
      inbox.get(approved.event.key)?.STATUS === "completed"
      && isDeepStrictEqual(journal.get(approved.event.key), observations.journal.records[0]));
    return { mode: "sync_only", forwarding: true, complete, signatureVerified, durableClaims,
      unresolved, steps: structuredClone(steps) };
  }
  return { send, state, eventTypes, observe };
}

module.exports = { fixedPair };
