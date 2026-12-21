"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  OUTBOX_IMMUTABLE,
  conversionStatusFact,
  createAnalyticsOutboxStore,
  createOutboxRow,
  outboxKey,
  sha256,
} = require("../lib/analytics-outbox");
const { loadConfig } = require("../lib/config");
const { REVISION, baseEnvironment } = require("./helpers");
const { tables } = require("../../../../revenue-desk-analytics/config/datastore-schema.json");

function outboxColumns() {
  return tables.find((table) => table.api_name === "AnalyticsSyncOutbox").columns.map(
    ({ api_name, mandatory, unique, type, max_length, audit_consent }) => ({
      column_name: api_name, is_mandatory: mandatory, is_unique: unique,
      data_type: type === "encrypted_text" ? "encrypted text" : type, max_length: max_length ?? 19,
      audit_consent: audit_consent === true, search_index_enabled: false,
    }),
  );
}

function evidence(overrides = {}) {
  return {
    deal: {
      id: "100000000000001",
      Modified_Time: "2026-08-21T10:01:00-05:00",
      Billing_Automation_Status: "Paid Verified",
      Subscription_Status: "Active",
      Test_Status: "Completed",
      Subscription_Acceptance_Status: "Accepted",
      ...overrides.deal,
    },
    accountId: "100000000000002",
    deploymentId: "deployment_A",
    configurationVersion: "cfg_A_v1",
    billingStatus: "Active",
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== "deal")),
  };
}

function quotedValue(statement, column) {
  const value = new RegExp(`${column} = '((?:''|[^'])*)'`).exec(statement)?.[1];
  return value?.replaceAll("''", "'");
}

function memoryApp(initialRows = []) {
  const rows = initialRows.map((row, index) => ({
    ROWID: String(index + 1), ...row,
  }));
  const statements = [];
  return {
    rows,
    statements,
    app: {
      datastore() {
        return { table: () => ({
          getAllColumns: outboxColumns,
          async insertRow(row) {
            if (rows.some((item) => item.OUTBOX_KEY === row.OUTBOX_KEY)) {
              throw Object.assign(new Error("synthetic duplicate"), { code: "DUPLICATE" });
            }
            rows.push({ ...row, ROWID: String(rows.length + 1) });
            return rows.at(-1);
          },
        }) };
      },
      zcql() {
        return { async executeZCQLQuery(statement) {
          statements.push(statement);
          assert.match(statement, / LIMIT 2$/);
          let matches;
          if (statement.includes(" OUTBOX_KEY = ")) {
            matches = rows.filter((row) => (
              row.OUTBOX_KEY === quotedValue(statement, "OUTBOX_KEY")
            ));
          } else {
            matches = rows.filter((row) => Number(row.ROW_SCHEMA_VERSION) === 2
              && row.RECORD_TYPE === quotedValue(statement, "RECORD_TYPE")
              && row.ENVIRONMENT === quotedValue(statement, "ENVIRONMENT")
              && row.CLIENT_KEY === quotedValue(statement, "CLIENT_KEY")
              && row.DEPLOYMENT_KEY === quotedValue(statement, "DEPLOYMENT_KEY")
              && row.RECORD_KEY === quotedValue(statement, "RECORD_KEY")
              && row.SOURCE_MODIFIED_AT === quotedValue(statement, "SOURCE_MODIFIED_AT"));
          }
          return matches.slice(0, 2)
            .map((row) => ({ AnalyticsSyncOutbox: { ...row } }));
        } };
      },
    },
  };
}

test("conversion producer preserves its bounded fact and derives the single outbox key", () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const fact = conversionStatusFact(config, evidence());
  const createdAt = "2026-08-21T15:02:00.000Z";
  const local = createOutboxRow(fact, createdAt);
  const expectedKey = sha256([
    "analytics-provider-version-v1", "conversion_status", fact.ENVIRONMENT,
    fact.CLIENT_KEY, fact.DEPLOYMENT_KEY, fact.RECORD_KEY, fact.SOURCE_MODIFIED_AT,
  ].join("\0"));
  assert.equal(local.OUTBOX_KEY, expectedKey);
  assert.equal(outboxKey(fact), expectedKey);
  assert.deepEqual({
    originEngagement: fact.ENGAGEMENT_TYPE,
    targetEngagement: fact.TARGET_ENGAGEMENT_TYPE,
    crm: fact.CRM_CONVERSION_STATUS,
    billing: fact.BILLING_CONVERSION_STATUS,
    review: fact.RESULTS_REVIEW_STATUS,
    acceptance: fact.PAID_ACCEPTANCE_STATUS,
  }, {
    originEngagement: "free_test", targetEngagement: "paid_service",
    crm: "paid_verified", billing: "active",
    review: "completed", acceptance: "accepted",
  });
  assert.doesNotMatch(local.PAYLOAD_JSON,
    /10000000000000|deployment_A|ZZZ|name|email|phone|secret|token|billing_customer/i);
});

test("conversion producer converges an exact replay by OUTBOX_KEY", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const memory = memoryApp();
  const store = createAnalyticsOutboxStore(memory.app, config);
  const createdAt = "2026-08-21T15:02:00.000Z";
  const first = await store.ensureConversionStatus(evidence(), createdAt);
  const replay = await store.ensureConversionStatus(evidence(), createdAt);
  assert.equal(first.inserted, true);
  assert.equal(replay.inserted, false);
  assert.equal(memory.rows.length, 1);
  assert.equal(OUTBOX_IMMUTABLE.every(
    (column) => replay.row[column] === first.row[column],
  ), true);
});

test("check the V2 insert schema afresh and never gate recovery on a new metadata lookup", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const memory = memoryApp();
  const table = memory.app.datastore().table();
  memory.app.datastore = () => ({ table: () => table });
  let reads = 0;
  table.getAllColumns = async () => {
    reads++;
    const system = ["ROWID", "CREATEDTIME", "MODIFIEDTIME", "CREATORID"];
    return reads === 1
      ? [...system.map((column_name) => ({ column_name })), ...outboxColumns().reverse()
        .map((c) => ({ ...c, max_length: String(c.max_length), default_value: null }))]
      : [...outboxColumns(), { column_name: "Status", is_mandatory: false, default_value: "Pending" }];
  };
  const insert = table.insertRow;
  let attempts = 0;
  table.insertRow = async (row) => {
    attempts++;
    await insert(row);
    throw new Error("lost synthetic acknowledgment");
  };
  const store = createAnalyticsOutboxStore(memory.app, config);
  const at = "2026-08-21T15:02:00.000Z";
  const recovered = await store.ensureConversionStatus(evidence(), at);
  assert.equal(recovered.inserted, false);
  assert.deepEqual((await store.ensureConversionStatus(evidence(), at)).row, recovered.row);
  assert.equal(reads, 1);
  const newer = evidence({ deal: { Modified_Time: "2026-08-21T15:02:00.000Z" } });
  await assert.rejects(store.ensureConversionStatus(newer, at), { code: "OUTBOX_SCHEMA_UNVERIFIED", ambiguous: false });
  assert.equal(reads, 2);
  assert.equal(attempts, 1);
  assert.equal(memory.rows.length, 1);
});

test("unknown, conflicting or legacy metadata blocks new conversion inserts without exposing errors", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const columns = outboxColumns();
  const change = (name, patch) => columns.map((item) => item.column_name === name ? { ...item, ...patch } : item);
  const late = Promise.withResolvers();
  let attempts = 0;
  for (const read of [
    undefined, () => null, () => [], () => columns.slice(1), () => [...columns, null],
    () => [...columns, columns[0]], () => [...columns, { column_name: "outbox_key" }],
    () => [...columns, { column_name: "ROWID" }, { column_name: "ROWID" }],
    () => change("OUTBOX_KEY", { column_name: "outbox_key" }),
    () => change("OUTBOX_KEY", { max_length: "064" }),
    () => change("ROW_SCHEMA_VERSION", { data_type: "varchar" }),
    () => change("ROW_SCHEMA_VERSION", { max_length: 18 }),
    () => change("PAYLOAD_JSON", { data_type: "text" }),
    () => change("PAYLOAD_JSON", { max_length: 9999 }),
    () => change("PAYLOAD_JSON", { audit_consent: false }),
    () => change("PAYLOAD_JSON", { search_index_enabled: true }),
    () => change("PAYLOAD_JSON", { search_index_enabled: undefined }),
    () => change("SYNC_STATUS", { default_value: "Pending" }),
    () => change("OUTBOX_KEY", { is_unique: false }), () => change("RECORD_TYPE", { is_unique: true }),
    () => change("RECORD_KEY", { is_mandatory: true }), () => change("SYNC_STATUS", { is_mandatory: "false" }),
    () => [...columns, { column_name: "SyncKey", is_mandatory: true }],
    () => [...columns, { column_name: "SchemaVersion", is_mandatory: true, default_value: 1 }],
    () => { throw new Error("sensitive synthetic metadata"); }, () => late.promise,
  ]) {
    const memory = memoryApp();
    memory.app.datastore = () => ({ table: () => ({
      getAllColumns: read, async insertRow() { attempts++; },
    }) });
    const store = createAnalyticsOutboxStore(memory.app, { ...config, platformOperationTimeoutMs: 30 });
    await assert.rejects(store.ensureConversionStatus(evidence(), "2026-08-21T15:02:00.000Z"),
      { code: "OUTBOX_SCHEMA_UNVERIFIED", ambiguous: false, message: "Analytics outbox schema is unverified" });
    assert.equal(memory.statements.length, 2);
  }
  late.resolve(columns);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 0);
});

test("conversion producer converges concurrent exact replays through the unique outbox key", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const memory = memoryApp();
  const store = createAnalyticsOutboxStore(memory.app, config);
  const results = await Promise.all([
    store.ensureConversionStatus(evidence(), "2026-08-21T15:02:00.000Z"),
    store.ensureConversionStatus(evidence(), "2026-08-21T15:02:00.000Z"),
  ]);
  assert.deepEqual(results.map(({ inserted }) => inserted).sort(), [false, true]);
  assert.equal(memory.rows.length, 1);
  assert.equal(results[0].row.OUTBOX_KEY, results[1].row.OUTBOX_KEY);
});

test("conversion producer holds qualification evidence on replay and ambiguous insert", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const createdAt = "2026-08-21T15:02:00.000Z";
  const held = { ...createOutboxRow(conversionStatusFact(config, evidence()), createdAt),
    ROWID: "1", Status: "Held", SYNC_STATUS: "QualificationOnly" };
  for (const existing of [true, false]) {
    const memory = memoryApp(existing ? [held] : []);
    let inserts = 0;
    memory.app.datastore = () => ({ table: () => ({
      getAllColumns: outboxColumns,
      async insertRow() {
        inserts += 1;
        memory.rows.push({ ...held });
        throw new Error("ambiguous synthetic write");
      },
    }) });
    const store = createAnalyticsOutboxStore(memory.app, config);
    await assert.rejects(store.ensureConversionStatus(evidence(), createdAt),
      (error) => error.publicCode === "reconciliation_required");
    assert.equal(inserts, existing ? 0 : 1);
    assert.deepEqual(memory.rows, [held]);
  }
});

test("both conversion ownership reads require a recognized v2 status independent of legacy Status", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const createdAt = "2026-08-21T15:02:00.000Z";
  const original = { ...createOutboxRow(conversionStatusFact(config, evidence()), createdAt),
    ROWID: "1", Status: "Held", SYNC_STATUS: "Succeeded" };
  const valid = ["Pending", "Claimed", "Submitted", "RetryRequired", "ReconciliationRequired",
    "CheckpointPending", "Succeeded", "TerminalFailure"];
  for (const status of [...valid, "QualificationOnly", undefined, null, "", "pending", "Unknown", ["Pending"]]) {
    for (const keyRead of [true, false]) {
      const memory = memoryApp([original]);
      const query = memory.app.zcql();
      memory.app.zcql = () => ({
        async executeZCQLQuery(statement) {
          const result = await query.executeZCQLQuery(statement);
          if (statement.includes(" OUTBOX_KEY = ") === keyRead) {
            const row = result[0].AnalyticsSyncOutbox;
            if (status === undefined) delete row.SYNC_STATUS;
            else row.SYNC_STATUS = status;
          }
          return result;
        },
      });
      const store = createAnalyticsOutboxStore(memory.app, config);
      const attempt = store.ensureConversionStatus(evidence(), createdAt);
      if (valid.includes(status)) assert.equal((await attempt).inserted, false);
      else await assert.rejects(attempt, (error) => error.publicCode === "reconciliation_required");
      assert.equal(memory.statements.length, 2);
      assert.deepEqual(memory.rows, [original]);
    }
  }
});

test("conversion producer fails closed when one watermark resolves to conflicting payloads", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const memory = memoryApp();
  const store = createAnalyticsOutboxStore(memory.app, config);
  const createdAt = "2026-08-21T15:02:00.000Z";
  const original = createOutboxRow(conversionStatusFact(config, evidence()), createdAt);
  const conflictingEvidence = evidence({
    deal: { Subscription_Status: "Scheduled" }, billingStatus: "Scheduled",
  });
  const conflict = createOutboxRow(
    conversionStatusFact(config, conflictingEvidence), createdAt,
  );
  assert.equal(conflict.OUTBOX_KEY, original.OUTBOX_KEY);
  assert.notEqual(conflict.PAYLOAD_HASH, original.PAYLOAD_HASH);
  await store.ensureConversionStatus(evidence(), createdAt);
  await assert.rejects(() => store.ensureConversionStatus(evidence({
    deal: { Subscription_Status: "Scheduled" }, billingStatus: "Scheduled",
  }), createdAt), (error) => error.publicCode === "reconciliation_required");
  assert.equal(memory.rows.length, 1);
});

test("equivalent timestamp spellings normalize before payload and key derivation", () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const offsetFact = conversionStatusFact(config, evidence({
    deal: { Modified_Time: "2026-08-21T10:01:00-05:00" },
  }));
  const utcFact = conversionStatusFact(config, evidence({
    deal: { Modified_Time: "2026-08-21T15:01:00.000Z" },
  }));
  const offsetRow = createOutboxRow(offsetFact, "2026-08-21T10:02:00-05:00");
  const utcRow = createOutboxRow(utcFact, "2026-08-21T15:02:00.000Z");
  assert.equal(offsetFact.SOURCE_MODIFIED_AT, "2026-08-21T15:01:00.000Z");
  assert.deepEqual(offsetFact, utcFact);
  assert.deepEqual(offsetRow, utcRow);
});

test("conversion producer rejects timestamps without an explicit UTC zone or offset", () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  for (const modifiedTime of [
    "2026-08-21", "2026-08-21T15:01:00", "2026-08-21 15:01:00",
    "2026-02-30T15:01:00Z",
  ]) {
    assert.throws(() => conversionStatusFact(config, evidence({
      deal: { Modified_Time: modifiedTime },
    })), (error) => error.publicCode === "reconciliation_required");
  }
  const fact = conversionStatusFact(config, evidence());
  assert.throws(() => createOutboxRow(fact, "2026-08-21T15:02:00"),
    (error) => error.publicCode === "reconciliation_required");
});

test("conversion producer rejects a provider identity owned by a different key", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const createdAt = "2026-08-21T15:02:00.000Z";
  const expected = createOutboxRow(conversionStatusFact(config, evidence()), createdAt);
  const memory = memoryApp([{ ...expected, OUTBOX_KEY: "f".repeat(64) }]);
  const store = createAnalyticsOutboxStore(memory.app, config);
  await assert.rejects(() => store.ensureConversionStatus(evidence(), createdAt),
    (error) => error.publicCode === "reconciliation_required");
  assert.equal(memory.rows.length, 1);
});

test("conversion producer rejects disagreeing exact-key and provider-identity ROWIDs", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const createdAt = "2026-08-21T15:02:00.000Z";
  const expected = createOutboxRow(conversionStatusFact(config, evidence()), createdAt);
  const keyOwner = { ...expected, RECORD_KEY: "e".repeat(64) };
  const identityOwner = { ...expected, OUTBOX_KEY: "f".repeat(64) };
  const memory = memoryApp([keyOwner, identityOwner]);
  const store = createAnalyticsOutboxStore(memory.app, config);
  await assert.rejects(() => store.ensureConversionStatus(evidence(), createdAt),
    (error) => error.publicCode === "reconciliation_required");
  assert.equal(memory.rows.length, 2);
});

test("conversion producer rejects duplicate provider-identity owners before insert", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const createdAt = "2026-08-21T15:02:00.000Z";
  const expected = createOutboxRow(conversionStatusFact(config, evidence()), createdAt);
  const memory = memoryApp([
    { ...expected, OUTBOX_KEY: "e".repeat(64) },
    { ...expected, OUTBOX_KEY: "f".repeat(64) },
  ]);
  const store = createAnalyticsOutboxStore(memory.app, config);
  await assert.rejects(() => store.ensureConversionStatus(evidence(), createdAt),
    (error) => error.publicCode === "reconciliation_required");
  assert.equal(memory.rows.length, 2);
});

test("active conversion rows contain only OUTBOX_KEY for unique identity", () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const row = createOutboxRow(
    conversionStatusFact(config, evidence()), "2026-08-21T15:02:00.000Z",
  );
  const retiredColumn = ["PROVIDER", "VERSION", "KEY"].join("_");
  assert.equal(Object.hasOwn(row, retiredColumn), false);
  assert.deepEqual(OUTBOX_IMMUTABLE.filter((column) => column.endsWith("_KEY")), [
    "OUTBOX_KEY", "RECORD_KEY", "CLIENT_KEY", "DEPLOYMENT_KEY",
  ]);
});

test("conversion producer rejects unknown insert outcomes and unverified Billing state", async () => {
  const config = loadConfig(baseEnvironment(), { artifactRevision: REVISION });
  const app = {
    datastore: () => ({ table: () => ({
      getAllColumns: outboxColumns, insertRow: async () => { throw new Error("unknown"); },
    }) }),
    zcql: () => ({ executeZCQLQuery: async () => [] }),
  };
  const store = createAnalyticsOutboxStore(app, config);
  await assert.rejects(() => store.ensureConversionStatus(
    evidence(), "2026-08-21T15:02:00.000Z",
  ), (error) => error.publicCode === "reconciliation_required");
  assert.throws(() => conversionStatusFact(config, evidence({ billingStatus: "Scheduled" })),
    (error) => error.publicCode === "reconciliation_required");
  assert.throws(() => conversionStatusFact(config, evidence({
    deal: { Billing_Automation_Status: "Failed" },
  })), (error) => error.publicCode === "reconciliation_required");
});
