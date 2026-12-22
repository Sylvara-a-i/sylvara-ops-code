"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { loadConfig } = require("../lib/config");
const { handleBillingWebhook } = require("../lib/handler");
const { createCatalystIdempotencyStore } = require("../lib/idempotency");
const {
  CREATOR_DESTINATION_SHA256,
  TEST_EVENT_TIME,
  TEST_NOW_MS,
  TEST_SOURCE_REVISION,
  baseEnvironment,
  creatorEnvironment,
  signedRequest,
} = require("./helpers");

function loadCreatorConfig() {
  return loadConfig(creatorEnvironment(), {
    nowMs: TEST_NOW_MS,
    artifactCreatorDestinationSha256: CREATOR_DESTINATION_SHA256,
    artifactSourceRevision: TEST_SOURCE_REVISION,
  });
}

function loadBaseConfig() {
  return loadConfig(baseEnvironment(), {
    nowMs: TEST_NOW_MS,
    artifactSourceRevision: TEST_SOURCE_REVISION,
  });
}

function payload() {
  return {
    event_id: "event_sample_001",
    event_type: "subscription_created",
    event_time: TEST_EVENT_TIME,
    data: {
      plan_code: "starter",
      status: "active",
      customer_email: "person@example.invalid",
    },
  };
}

function storeFixture(outcome = "claimed", { markError = null } = {}) {
  const calls = { claim: [], mark: [] };
  return {
    calls,
    store: {
      async claim(input) {
        calls.claim.push(input);
        return { outcome, rowId: "1000000000001" };
      },
      async mark(...args) {
        calls.mark.push(args);
        if (markError) throw markError;
      },
    },
  };
}

function dependencies(config, store, creatorClient = null) {
  return { config, creatorClient, store, nowMs: TEST_NOW_MS };
}

test("Development register-only mode succeeds after durable completion", async () => {
  const config = loadBaseConfig();
  const { calls, store } = storeFixture();
  const result = await handleBillingWebhook(
    signedRequest(config, payload()),
    dependencies(config, store),
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.accepted, true);
  assert.equal(calls.claim[0].sourceEventId, "event_sample_001");
  assert.equal(calls.claim[0].eventFingerprint.length, 64);
  assert.deepEqual(calls.mark, [["1000000000001", "completed", "registered_only"]]);
});

test("wrong routes and invalid signatures fail before a durable claim", async () => {
  const config = loadBaseConfig();
  const routeStore = storeFixture();
  await assert.rejects(
    handleBillingWebhook(
      signedRequest(config, payload(), { url: "/other" }),
      dependencies(config, routeStore.store),
    ),
    (error) => error.publicCode === "route_not_found",
  );
  assert.equal(routeStore.calls.claim.length, 0);

  const signatureStore = storeFixture();
  const request = signedRequest(config, payload());
  request.headers["x-zoho-webhook-signature"] = "0".repeat(64);
  await assert.rejects(
    handleBillingWebhook(request, dependencies(config, signatureStore.store)),
    (error) => error.publicCode === "authentication_failed",
  );
  assert.equal(signatureStore.calls.claim.length, 0);
});

test("only exact completed duplicates are acknowledged", async () => {
  const config = loadBaseConfig();
  const completed = storeFixture("duplicate-completed");
  const completedResult = await handleBillingWebhook(
    signedRequest(config, payload()),
    dependencies(config, completed.store),
  );
  assert.equal(completedResult.body.duplicate, true);

  for (const outcome of ["duplicate-unresolved", "duplicate-conflict"]) {
    const unresolved = storeFixture(outcome);
    const result = await handleBillingWebhook(
      signedRequest(config, payload()),
      dependencies(config, unresolved.store),
    );
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "reconciliation_required");
  }
});

test("Creator receives the minimum source reference plus allowlisted fields", async () => {
  const config = loadCreatorConfig();
  const captured = [];
  const creatorClient = {
    async deliver(envelope) {
      captured.push(envelope);
      return { confirmed: true };
    },
  };
  const { calls, store } = storeFixture();
  const result = await handleBillingWebhook(
    signedRequest(config, payload()),
    dependencies(config, store, creatorClient),
  );
  assert.equal(result.status, 200);
  assert.equal(captured[0].billing_event_id, "event_sample_001");
  assert.equal(captured[0].billing_event_time, TEST_EVENT_TIME);
  assert.deepEqual(Object.keys(captured[0].fields).sort(), ["data.plan_code", "data.status"]);
  assert.doesNotMatch(JSON.stringify(captured), /customer_email|person@|signature/);
  assert.deepEqual(
    calls.mark,
    [["1000000000001", "completed", "creator_readback_confirmed"]],
  );
});

test("an uncertain Creator outcome requires a confirmed reconciliation mark", async () => {
  const config = loadCreatorConfig();
  const { calls, store } = storeFixture();
  const result = await handleBillingWebhook(
    signedRequest(config, payload()),
    dependencies(config, store, { async deliver() { throw new Error("synthetic timeout"); } }),
  );
  assert.equal(result.status, 503);
  assert.deepEqual(calls.mark, [[
    "1000000000001",
    "reconciliation_required",
    "downstream_outcome_unknown",
  ]]);

  const failedMark = storeFixture("claimed", { markError: new Error("synthetic readback failure") });
  await assert.rejects(
    handleBillingWebhook(
      signedRequest(config, payload()),
      dependencies(
        config,
        failedMark.store,
        { async deliver() { throw new Error("synthetic timeout"); } },
      ),
    ),
    /synthetic readback failure/,
  );
});

test("a completion readback failure is never acknowledged", async () => {
  const config = loadCreatorConfig();
  const failedMark = storeFixture("claimed", { markError: new Error("synthetic mismatch") });
  const result = await handleBillingWebhook(
    signedRequest(config, payload()),
    dependencies(config, failedMark.store, { async deliver() { return { confirmed: true }; } }),
  );
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "reconciliation_required");
});

function replayInbox(config) {
  // Model only the unique event-key and exact row-readback protocol. This is
  // not evidence of provider atomicity or distinct-event ordering semantics.
  let row = null;
  const updates = [];
  const table = {
    async insertRow(input) {
      if (row) {
        assert.equal(input.EVENT_KEY, row.EVENT_KEY);
        throw Object.assign(new Error("synthetic duplicate"), { code: "DUPLICATE_SAMPLE" });
      }
      row = { ...input, ROWID: "1000000000001" };
      return { ROWID: row.ROWID };
    },
    async updateRow(input) {
      assert.equal(input.ROWID, row.ROWID);
      updates.push({ ...input });
      row = { ...row, ...input };
      return { ...row };
    },
  };
  const app = {
    datastore: () => ({ table: () => table }),
    zcql: () => ({ async executeZCQLQuery(statement) {
      assert.ok(statement.includes(`WHERE EVENT_KEY = '${row.EVENT_KEY}'`) ||
        statement.endsWith(`WHERE ROWID = ${row.ROWID}`));
      return [{ [config.eventInboxTable]: { ...row } }];
    } }),
  };
  const delivered = [];
  const creator = { async deliver(envelope) { delivered.push(envelope); } };
  function handle(event, active = config) {
    const store = createCatalystIdempotencyStore(app, active);
    return handleBillingWebhook(signedRequest(active, event), dependencies(active, store, creator));
  }
  return { handle, delivered, updates, get row() { return row; } };
}

test("a signed replay across delivery modes stays held without forwarding or rewriting the claim", async () => {
  const registration = loadBaseConfig();
  const creator = loadCreatorConfig();
  // No optional fields means the same fingerprint in either mode.
  const event = { ...payload(), data: {} };
  for (const [first, other] of [[registration, creator], [creator, registration]]) {
    const inbox = replayInbox(first);
    assert.equal((await inbox.handle(event)).body.duplicate, false);
    const completed = { ...inbox.row };
    const result = await inbox.handle(event, other);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "reconciliation_required");
    assert.equal((await inbox.handle(event)).body.duplicate, true);
    assert.deepEqual(inbox.row, completed);
    assert.equal(inbox.updates.length, 1);
    assert.equal(inbox.delivered.length, first === creator ? 1 : 0);
  }
});

test("signed conflicting replays cannot redeliver changed plan/status or rewrite completed evidence", async () => {
  const inbox = replayInbox(loadCreatorConfig());
  const { handle, delivered, updates } = inbox;
  const original = payload();
  assert.equal((await handle(original)).body.duplicate, false);
  const completed = { ...inbox.row };
  assert.equal(completed.STATUS, "completed");
  assert.equal((await handle(structuredClone(original))).body.duplicate, true);
  for (const changed of [
    { ...original, data: { ...original.data, plan_code: "synthetic-other-plan" } },
    { ...original, data: { ...original.data, status: "cancelled" } },
    { ...original, event_type: "payment_declined" },
    { ...original, event_time: "2026-08-04T11:58:00Z" },
  ]) {
    const result = await handle(changed);
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "reconciliation_required");
    assert.deepEqual(inbox.row, completed);
  }
  assert.equal(delivered.length, 1);
  assert.equal(updates.length, 1);
  assert.deepEqual({ ...delivered[0].fields }, {
    "data.plan_code": original.data.plan_code, "data.status": original.data.status,
  });
});
