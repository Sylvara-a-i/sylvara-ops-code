"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { IdempotencyError, createCatalystIdempotencyStore } = require("../lib/idempotency");

const TABLE = "Billing_Webhook_Inbox";

function fixture({ insert, queryResponses = [], update, deliveryMode = "register-only" } = {}) {
  const calls = { insert: [], query: [], update: [] };
  const table = {
    async insertRow(row) {
      calls.insert.push(row);
      if (insert instanceof Error) throw insert;
      return insert ?? { ROWID: "1000000000001" };
    },
    async updateRow(row) {
      calls.update.push(row);
      if (update instanceof Error) throw update;
      return update ?? row;
    },
  };
  const responses = [...queryResponses];
  const app = {
    datastore() {
      return { table: () => table };
    },
    zcql() {
      return {
        async executeZCQLQuery(statement) {
          calls.query.push(statement);
          return responses.shift() ?? [];
        },
      };
    },
  };
  const config = {
    eventInboxTable: TABLE,
    deliveryMode,
    sourceRevision: "test-revision-001",
    deploymentEnvironment: "development",
    duplicateErrorCodes: Object.freeze(["DUPLICATE_SAMPLE"]),
    platformOperationTimeoutMs: 100,
  };
  return { calls, store: createCatalystIdempotencyStore(app, config) };
}

function claimInput(character = "a", overrides = {}) {
  return {
    eventKey: character.repeat(64),
    eventFingerprint: "f".repeat(64),
    eventType: "subscription_created",
    sourceEventId: "event_sample_001",
    ...overrides,
  };
}

function nestedRow(row) {
  return [{ [TABLE]: row }];
}

test("claims a durable row and independently reads back completion", async () => {
  const { calls, store } = fixture({
    queryResponses: [nestedRow({
      ROWID: "1000000000001",
      STATUS: "completed",
      LAST_OUTCOME: "registered_only",
    })],
  });
  const result = await store.claim(claimInput());
  assert.deepEqual(result, { outcome: "claimed", rowId: "1000000000001" });
  assert.equal(calls.insert[0].STATUS, "processing");
  assert.equal(calls.insert[0].SOURCE_EVENT_ID, "event_sample_001");
  assert.equal(calls.insert[0].EVENT_FINGERPRINT, "f".repeat(64));
  await store.mark("1000000000001", "completed", "registered_only");
  assert.equal(calls.update[0].STATUS, "completed");
  assert.match(calls.query[0], /WHERE ROWID = 1000000000001$/);
});

test("classifies only an exact verified duplicate after durable readback", async () => {
  const duplicate = Object.assign(new Error("conflict"), { code: "DUPLICATE_SAMPLE" });
  const completed = fixture({
    insert: duplicate,
    queryResponses: [nestedRow({
      ROWID: "1000000000001",
      STATUS: "completed",
      LAST_OUTCOME: "registered_only",
      EVENT_KEY: "b".repeat(64),
      EVENT_FINGERPRINT: "f".repeat(64),
      EVENT_TYPE: "subscription_created",
      SOURCE_EVENT_ID: "event_sample_001",
    })],
  });
  assert.deepEqual(
    await completed.store.claim(claimInput("b")),
    { outcome: "duplicate-completed", rowId: "1000000000001" },
  );
  assert.match(completed.calls.query[0], /^SELECT .*\bLAST_OUTCOME\b.* FROM /);

  const unresolved = fixture({
    insert: duplicate,
    queryResponses: [nestedRow({
      ROWID: "1000000000002",
      STATUS: "processing",
      LAST_OUTCOME: "registered_only",
      EVENT_KEY: "c".repeat(64),
      EVENT_FINGERPRINT: "f".repeat(64),
      EVENT_TYPE: "subscription_created",
      SOURCE_EVENT_ID: "event_sample_001",
    })],
  });
  assert.equal(
    (await unresolved.store.claim(claimInput("c"))).outcome,
    "duplicate-unresolved",
  );
});

test("completed duplicates require the exact durable outcome for the active mode", async () => {
  const duplicate = Object.assign(new Error("conflict"), { code: "DUPLICATE_SAMPLE" });
  for (const [deliveryMode, expected] of [
    ["register-only", "registered_only"],
    ["creator", "creator_readback_confirmed"],
  ]) {
    for (const outcome of [undefined, "downstream_outcome_unknown", [expected], expected]) {
      const { store, calls } = fixture({
        deliveryMode,
        insert: duplicate,
        queryResponses: [nestedRow({
          ROWID: "1000000000001",
          STATUS: "completed",
          EVENT_KEY: "a".repeat(64),
          EVENT_FINGERPRINT: "f".repeat(64),
          EVENT_TYPE: "subscription_created",
          SOURCE_EVENT_ID: "event_sample_001",
          ...(outcome === undefined ? {} : { LAST_OUTCOME: outcome }),
        })],
      });
      assert.equal((await store.claim(claimInput())).outcome,
        outcome === expected ? "duplicate-completed" : "duplicate-unresolved");
      assert.equal(calls.query.length, 1);
      assert.deepEqual(calls.update, []);
    }
  }
});

test("a valid outcome for a different or malformed event cannot confirm the duplicate", async () => {
  const input = claimInput();
  const completed = {
    ROWID: "1000000000001", STATUS: "completed", LAST_OUTCOME: "registered_only",
    EVENT_KEY: input.eventKey, EVENT_TYPE: input.eventType,
    EVENT_FINGERPRINT: input.eventFingerprint, SOURCE_EVENT_ID: input.sourceEventId,
  };
  for (const changed of [
    { EVENT_KEY: "b".repeat(64) }, { EVENT_KEY: undefined },
    { EVENT_FINGERPRINT: [input.eventFingerprint] }, { SOURCE_EVENT_ID: [input.sourceEventId] },
    { EVENT_TYPE: [input.eventType] },
  ]) {
    const { store, calls } = fixture({
      insert: Object.assign(new Error("conflict"), { code: "DUPLICATE_SAMPLE" }),
      queryResponses: [nestedRow({ ...completed, ...changed })],
    });
    assert.equal((await store.claim(input)).outcome, "duplicate-conflict");
    assert.match(calls.query[0], /^SELECT .*\bEVENT_KEY\b.* FROM /);
    assert.deepEqual(calls.update, []);
  }
});

test("a reused event key with a conflicting semantic fingerprint fails closed", async () => {
  const duplicate = Object.assign(new Error("conflict"), { code: "DUPLICATE_SAMPLE" });
  const conflict = fixture({
    insert: duplicate,
    queryResponses: [nestedRow({
      ROWID: "1000000000003",
      STATUS: "completed",
      LAST_OUTCOME: "registered_only",
      EVENT_KEY: "d".repeat(64),
      EVENT_FINGERPRINT: "e".repeat(64),
      EVENT_TYPE: "subscription_created",
      SOURCE_EVENT_ID: "event_sample_001",
    })],
  });
  assert.equal(
    (await conflict.store.claim(claimInput("d"))).outcome,
    "duplicate-conflict",
  );
});

test("unknown store errors and incomplete duplicate reads fail closed", async () => {
  const unknown = fixture({ insert: Object.assign(new Error("unknown"), { code: "OTHER" }) });
  await assert.rejects(unknown.store.claim(claimInput("e")), IdempotencyError);

  const duplicate = Object.assign(new Error("conflict"), { code: "DUPLICATE_SAMPLE" });
  const incomplete = fixture({ insert: duplicate, queryResponses: [[]] });
  await assert.rejects(incomplete.store.claim(claimInput("a")), IdempotencyError);
});

test("an ambiguous update succeeds only when exact readback matches", async () => {
  const recovered = fixture({
    update: new Error("synthetic timeout"),
    queryResponses: [nestedRow({
      ROWID: "1000000000004",
      STATUS: "reconciliation_required",
      LAST_OUTCOME: "downstream_outcome_unknown",
    })],
  });
  await recovered.store.mark(
    "1000000000004",
    "reconciliation_required",
    "downstream_outcome_unknown",
  );

  const mismatch = fixture({
    queryResponses: [nestedRow({
      ROWID: "1000000000005",
      STATUS: "processing",
      LAST_OUTCOME: "claimed",
    })],
  });
  await assert.rejects(
    mismatch.store.mark("1000000000005", "completed", "registered_only"),
    IdempotencyError,
  );
});

test("only the intended row with scalar completion evidence resolves an uncertain update", async () => {
  const row = { ROWID: "1000000000001", STATUS: "completed", LAST_OUTCOME: "registered_only" };
  for (const changed of [
    { ROWID: "1000000000002" }, { ROWID: [row.ROWID] },
    { STATUS: [row.STATUS] }, { LAST_OUTCOME: [row.LAST_OUTCOME] },
  ]) {
    const { store, calls } = fixture({
      update: new Error("synthetic timeout"),
      queryResponses: [nestedRow({ ...row, ...changed })],
    });
    await assert.rejects(store.mark(row.ROWID, row.STATUS, row.LAST_OUTCOME), IdempotencyError);
    assert.equal(calls.update.length, 1);
    assert.equal(calls.query.length, 1);
  }
});

test("unsafe numeric row identifiers fail closed", async () => {
  const unsafe = fixture({ insert: { ROWID: Number.MAX_SAFE_INTEGER + 10 } });
  await assert.rejects(unsafe.store.claim(claimInput("a")), IdempotencyError);
});
