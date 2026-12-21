'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCatalystStore } = require('../lib/catalyst-store');
const { callFact, MemoryStore, key, outboxColumns, outboxRow, serviceConfig } = require('./helpers');
const { checkpointKey, checkpointRow, createOutboxRow } = require('../lib/facts');
const { buildDailyMetricFact } = require('../lib/daily-rollup');
const { createAnalyticsSyncService } = require('../lib/service');

const OUTBOX = 'AnalyticsSyncOutbox';
const CHECKPOINT = 'AnalyticsSyncCheckpoints';

function literal(statement, column) {
  return statement.match(new RegExp(`${column} = '([^']*)'`))?.[1];
}

function fakeApp(initialRows = [], getAllColumns = outboxColumns) {
  const rows = initialRows.map((row, index) => ({ ROWID: String(index + 1), ...row }));
  return {
    rows,
    zcql: () => ({
      executeZCQLQuery: async (statement) => {
        assert.match(statement, new RegExp(`FROM ${OUTBOX}`));
        let matches;
        if (statement.includes(' OUTBOX_KEY = ')) {
          matches = rows.filter((row) => row.OUTBOX_KEY === literal(statement, 'OUTBOX_KEY'));
          if (statement.includes('ROW_SCHEMA_VERSION = 2')) {
            matches = matches.filter((row) => Number(row.ROW_SCHEMA_VERSION) === 2);
          }
        } else {
          matches = rows.filter((row) => Number(row.ROW_SCHEMA_VERSION) === 2
            && row.RECORD_TYPE === literal(statement, 'RECORD_TYPE')
            && row.ENVIRONMENT === literal(statement, 'ENVIRONMENT')
            && row.CLIENT_KEY === literal(statement, 'CLIENT_KEY')
            && row.DEPLOYMENT_KEY === literal(statement, 'DEPLOYMENT_KEY')
            && row.RECORD_KEY === literal(statement, 'RECORD_KEY')
            && row.SOURCE_MODIFIED_AT === literal(statement, 'SOURCE_MODIFIED_AT'));
        }
        return matches.slice(0, 2).map((row) => ({ [OUTBOX]: { ...row } }));
      },
    }),
    datastore: () => ({
      table: (table) => {
        assert.equal(table, OUTBOX);
        return {
          getAllColumns,
          insertRow: async (candidate) => {
            if (rows.some((row) => row.OUTBOX_KEY === candidate.OUTBOX_KEY)) {
              throw new Error('Synthetic provider unique-key conflict.');
            }
            const inserted = { ...candidate, ROWID: String(rows.length + 1) };
            rows.push(inserted);
            return { ...inserted };
          },
        };
      },
    }),
  };
}

function store(app) {
  return createCatalystStore(app, {
    environment: 'development', platformTimeoutMs: 1000,
    maxBatchSize: 25, maxRollupCalls: 250,
    tables: { outbox: OUTBOX, checkpoint: CHECKPOINT },
  });
}

function candidate(overrides = {}) {
  const { ROWID: _rowId, ...row } = outboxRow(overrides);
  return row;
}

function reportReadFixture(respond) {
  const statements = [];
  const scope = { CLIENT_KEY: 'b'.repeat(64), DEPLOYMENT_KEY: 'c'.repeat(64),
    CONFIGURATION_VERSION: 'config-v1', ENGAGEMENT_TYPE: 'free_test',
    ENVIRONMENT: 'development', SOURCE_REVISION: 'd'.repeat(40) };
  const app = {
    datastore() { throw new Error('Report readers must never initialize a write.'); },
    zcql: () => ({ async executeZCQLQuery(statement) {
      statements.push(statement);
      assert.match(statement, /^SELECT /);
      return respond(statement, scope);
    } }),
  };
  const durable = createCatalystStore(app, { environment: 'development', sourceRevision: scope.SOURCE_REVISION,
    platformTimeoutMs: 1000, maxBatchSize: 25, maxRollupCalls: 250,
    tables: { outbox: OUTBOX, checkpoint: CHECKPOINT } });
  return { scope, statements, durable };
}

// Evaluate the store's actual predicates locally. This does not qualify hosted
// ZCQL syntax or concurrent update behavior.
function schedulingStore(t, rows) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE ${OUTBOX} (ROWID INTEGER PRIMARY KEY, ROW_SCHEMA_VERSION, ENVIRONMENT,
    RECORD_TYPE, CLIENT_KEY, DEPLOYMENT_KEY, RECORD_KEY, SOURCE_MODIFIED_AT, OUTBOX_KEY,
    BATCH_KEY, SYNC_STATUS, NEXT_ATTEMPT_AT, LEASE_EXPIRES_AT, LEASE_OWNER, LEASE_TOKEN,
    UPDATED_AT, CLAIM_COUNT, FENCE_VERSION, PROVIDER_JOB_ID, PROVIDER_STATE, READBACK_JOB_ID)`);
  const columns = db.prepare(`PRAGMA table_info(${OUTBOX})`).all().map(column => column.name);
  const insert = db.prepare(`INSERT INTO ${OUTBOX} VALUES (${columns.map(() => '?').join(',')})`);
  for (const row of rows) insert.run(...columns.map(name => row[name] ?? null));
  const statements = [];
  const durable = store({ datastore() {}, zcql: () => ({ async executeZCQLQuery(sql) {
    statements.push(sql);
    return db.prepare(sql).all();
  } }) });
  return { durable, statements };
}

test('issued work uses the due and lease filters before applying its own page limit', async t => {
  const pending = outboxRow();
  const inFlight = { RECORD_KEY: key('e'), CALL_KEY: key('e'), BATCH_KEY: key('8'),
    PROVIDER_JOB_ID: '2033', SYNC_STATUS: 'Submitted' };
  const rows = [
    pending,
    outboxRow({ ...inFlight, SYNC_STATUS: 'Claimed', LEASE_EXPIRES_AT: '2026-08-30T00:00:00.000Z' }, '2'),
    outboxRow({ ...inFlight, NEXT_ATTEMPT_AT: '2026-08-30T00:00:00.000Z' }, '3'),
    outboxRow({ ...inFlight, SYNC_STATUS: 'Succeeded' }, '4'),
    outboxRow({ ...inFlight, CALL_KEY: key('f'), RECORD_KEY: key('f') }, '5'),
  ];
  const { durable } = schedulingStore(t, rows);
  assert.equal((await durable.listDue('development', pending.CREATED_AT, 1))[0].ROWID, 1);
  assert.deepEqual((await durable.listDue('development', pending.CREATED_AT, 1, true)).map(row => row.ROWID), [5]);
});

test('an earlier held or unknown v2 fact blocks progress outside the due page', async (t) => {
  const last = outboxRow({ CALL_KEY: key('e'), RECORD_KEY: key('e') }, '2');
  const batch = key('f');
  for (const status of ['QualificationOnly', 'Unexpected', null, 'TerminalFailure', 'Succeeded']) {
    const earlier = outboxRow({ SYNC_STATUS: status, NEXT_ATTEMPT_AT: '2026-08-30T12:05:00.000Z' });
    const { durable } = schedulingStore(t, [earlier, last]);
    assert.deepEqual((await durable.listDue('development', last.CREATED_AT, 1)).map(row => row.ROWID), [2]);
    assert.equal(await durable.hasOlderUnresolved(last, batch), status !== 'Succeeded', status);
  }
  const { durable } = schedulingStore(t, [
    outboxRow({ SYNC_STATUS: 'QualificationOnly', CLIENT_KEY: key('f') }),
    outboxRow({ ROW_SCHEMA_VERSION: 1 }, '3'),
  ]);
  assert.equal(await durable.hasOlderUnresolved(last, batch), false);
  for (const status of ['Claimed', 'Succeeded', 'Pending', 'QualificationOnly', 'Unexpected', null]) {
    const earlier = outboxRow({ BATCH_KEY: batch, SYNC_STATUS: status });
    const sameBatch = schedulingStore(t, [earlier, last]);
    assert.equal(await sameBatch.durable.hasOlderUnresolved(last, batch),
      status !== 'Succeeded' && status !== 'Claimed', status);
  }
});

test('recovery cannot import or checkpoint beyond an earlier failure in the same batch', async (t) => {
  const batch = key('f');
  const failed = outboxRow({ BATCH_KEY: batch, SYNC_STATUS: 'TerminalFailure' });
  const pending = outboxRow({ BATCH_KEY: batch, RECORD_KEY: key('e'), CALL_KEY: key('e') }, '2');
  const checkpoint = {
    ...pending, SYNC_STATUS: 'CheckpointPending', PROVIDER_STATE: 'FullFactVerifiedV1',
    PROVIDER_JOB_ID: '1001', READBACK_JOB_ID: '2001', EXPECTED_ROW_COUNT: 1,
    ACCEPTED_ROW_COUNT: 1, REJECTED_ROW_COUNT: 0, READBACK_ROW_COUNT: 1,
    READBACK_WATERMARK: pending.SOURCE_MODIFIED_AT, RECONCILED_AT: pending.CREATED_AT,
  };
  for (const [later, expectedState, expectedError] of [
    [pending, 'OrderedWait', 'ANALYTICS_ORDERED_WAIT'],
    [checkpoint, 'ReconciliationRequired', 'ANALYTICS_CHECKPOINT_GAP'],
  ]) {
    const memory = new MemoryStore([failed, later]);
    const { durable } = schedulingStore(t, memory.rows);
    // Use the real recovery and ordering predicates with the full synthetic payloads.
    memory.listBatch = async (...args) => (await durable.listBatch(...args))
      .map((row) => ({ ...memory.rows.find(item => item.OUTBOX_KEY === row.OUTBOX_KEY) }));
    memory.hasOlderUnresolved = (...args) => schedulingStore(t, memory.rows).durable.hasOlderUnresolved(...args);
    let submissions = 0;
    const service = createAnalyticsSyncService({
      store: memory, config: serviceConfig(), now: () => Date.parse(later.CREATED_AT),
      adapter: { async submitBatch() { submissions += 1; return { jobId: '1001' }; } },
    });
    assert.equal((await service.run()).state, expectedState);
    assert.equal(memory.rows[1].LAST_ERROR_CODE, expectedError);
    assert.deepEqual(memory.rows[0], failed);
    assert.equal(submissions, 0);
    assert.equal(memory.checkpoints.size, 0);
    assert.equal(memory.rows.length, 2);
  }
});

test('batch recovery checks the full bound before dropping terminal rows', async (t) => {
  const batch = key('f');
  const rows = Array.from({ length: 26 }, (_, index) => {
    const id = index.toString(16).padStart(64, '0');
    return outboxRow({ BATCH_KEY: batch, RECORD_KEY: id, CALL_KEY: id,
      SYNC_STATUS: index === 0 ? 'Succeeded' : 'Submitted' }, String(index + 1));
  });
  const full = schedulingStore(t, rows.slice(0, 25));
  assert.equal((await full.durable.listBatch('development', batch)).length, 24);
  const overflow = schedulingStore(t, rows);
  await assert.rejects(overflow.durable.listBatch('development', batch), { code: 'OUTBOX_BATCH_INVALID' });
});

test('only eligible statuses or an expired lease can become Claimed', async (t) => {
  const nowIso = outboxRow().CREATED_AT;
  const state = { nowIso, batchKey: key('e'), leaseOwner: 'worker',
    leaseToken: key('f'), leaseExpiresIso: '2026-08-24T12:07:00.000Z' };
  for (const status of ['QualificationOnly', 'Unexpected', null, undefined, 'ReconciliationRequired',
    'Succeeded', 'TerminalFailure', 'Claimed']) {
    const row = outboxRow({ SYNC_STATUS: status, LEASE_EXPIRES_AT: state.leaseExpiresIso });
    const { durable, statements } = schedulingStore(t, [row]);
    await assert.rejects(durable.claim(row, state), {
      code: status === 'Claimed' ? 'OUTBOX_CLAIM_BUSY' : 'OUTBOX_CLAIM_INVALID',
    });
    assert.deepEqual(statements, []);
  }
  for (const status of ['Pending', 'RetryRequired', 'Submitted', 'CheckpointPending', 'Claimed']) {
    const row = outboxRow({ SYNC_STATUS: status, LEASE_EXPIRES_AT: status === 'Claimed' ? nowIso : null });
    const { durable } = schedulingStore(t, [row]);
    const [due] = await durable.listDue('development', nowIso, 1);
    assert.equal(due.SYNC_STATUS, status);
    const owned = await durable.claim(due, state);
    assert.equal(owned.SYNC_STATUS, 'Claimed');
    assert.equal(owned.FENCE_VERSION, row.FENCE_VERSION + 1);
    assert.equal(await durable.claim(due, { ...state, leaseToken: key('a') }), null);
  }
});

test('pending rollup peer lookup covers the exact day and timestamp beyond the due page', async () => {
  const seed = outboxRow();
  for (const pending of [true, false]) {
    const { durable, statements } = reportReadFixture(() => pending ? [{ [OUTBOX]: { OUTBOX_KEY: key('f') } }] : []);
    assert.equal(await durable.hasUnresolvedRollupPeer(seed), pending);
    assert.equal(statements.length, 1);
    const [sql] = statements;
    assert.match(sql, /^SELECT OUTBOX_KEY FROM AnalyticsSyncOutbox WHERE ROW_SCHEMA_VERSION = 2/);
    for (const column of ['RECORD_TYPE', 'ENVIRONMENT', 'CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
      'ENGAGEMENT_TYPE', 'METRIC_VERSION', 'SOURCE_DATE_UTC', 'SOURCE_MODIFIED_AT']) {
      assert.equal(literal(sql, column), seed[column]);
    }
    assert.ok(sql.includes(`RECORD_KEY > '${seed.RECORD_KEY}'`));
    assert.match(sql, /SYNC_STATUS IS NULL OR SYNC_STATUS != 'Succeeded'\) LIMIT 1$/);
    assert.doesNotMatch(sql, /NEXT_ATTEMPT_AT|BATCH_KEY/);
  }
});

test('report source cancellation stops partition enumeration after a pending query', async () => {
  const controller = new AbortController();
  let release;
  let reached;
  const pending = new Promise((resolve) => { release = resolve; });
  const paused = new Promise((resolve) => { reached = resolve; });
  const f = reportReadFixture(async () => { reached(); await pending; return []; });
  const result = f.durable.listReportRows(f.scope, { signal: controller.signal });
  const rejected = assert.rejects(result, { code: 'REPORT_READ_ABORTED' });
  await paused;
  assert.equal(f.statements.length, 1);
  controller.abort();
  release();
  await rejected;
  assert.equal(f.statements.length, 1);
  await assert.rejects(f.durable.listReportRows(f.scope, { signal: controller.signal }),
    { code: 'REPORT_READ_ABORTED' });
  assert.equal(f.statements.length, 1);
});

test('report source reader preserves complete bounded history including old unresolved versions', async () => {
  const f = reportReadFixture((statement, scope) => {
    const type = literal(statement, 'RECORD_TYPE');
    return [0, 1].map((index) => ({ [OUTBOX]: { ...scope, RECORD_TYPE: type, ROW_SCHEMA_VERSION: 2,
      ROWID: String(index + 1), SYNC_STATUS: index === 0 ? 'ReconciliationRequired' : 'Succeeded',
      CONFIGURATION_VERSION: index === 0 ? 'prior-config' : scope.CONFIGURATION_VERSION,
      SOURCE_REVISION: index === 0 ? 'a'.repeat(40) : scope.SOURCE_REVISION } }));
  });
  const rows = await f.durable.listReportRows(f.scope);
  assert.equal(rows.length, 6);
  assert.equal(rows.filter((row) => row.SYNC_STATUS === 'ReconciliationRequired').length, 3);
  assert.deepEqual(f.statements.map((query) => literal(query, 'RECORD_TYPE')), ['deployment', 'call', 'final_test_result']);
  for (const query of f.statements) {
    assert.match(query, /ORDER BY ROWID ASC LIMIT 100$/);
    assert.equal(query.split(' AND ').length, 5);
    assert.equal(literal(query, 'CLIENT_KEY'), f.scope.CLIENT_KEY);
    assert.equal(literal(query, 'DEPLOYMENT_KEY'), f.scope.DEPLOYMENT_KEY);
    assert.doesNotMatch(query, /SYNC_STATUS|CONFIGURATION_VERSION|SOURCE_REVISION|OFFSET/);
  }
});

test('report source reader fails on a saturated page instead of claiming complete enumeration', async () => {
  const f = reportReadFixture((statement, scope) => Array.from({ length: 100 }, (_, index) => ({ [OUTBOX]: {
    ...scope, RECORD_TYPE: literal(statement, 'RECORD_TYPE'), ROWID: String(index + 1),
  } })));
  await assert.rejects(f.durable.listReportRows(f.scope), { code: 'REPORT_SOURCE_BOUND_EXCEEDED' });
  assert.equal(f.statements.length, 1);
});

test('report read boundaries reject malformed scopes before querying and reject crossed responses', async () => {
  const f = reportReadFixture(() => []);
  for (const patch of [{ CLIENT_KEY: "'unsafe" }, { SOURCE_REVISION: 'f'.repeat(40) },
    { CONFIGURATION_VERSION: '' }, { ENVIRONMENT: 'production' }, { extra: true }]) {
    await assert.rejects(f.durable.listReportRows({ ...f.scope, ...patch }), { code: 'REPORT_SCOPE_INVALID' });
    await assert.rejects(f.durable.getReportCheckpoint({ ...f.scope, ...patch }, 'call'), { code: 'REPORT_SCOPE_INVALID' });
  }
  await assert.rejects(f.durable.getReportCheckpoint(f.scope, 'daily_metric'), { code: 'REPORT_SCOPE_INVALID' });
  assert.equal(f.statements.length, 0);
  const crossed = reportReadFixture((statement, scope) => [{ [OUTBOX]: { ...scope,
    CLIENT_KEY: 'a'.repeat(64), RECORD_TYPE: literal(statement, 'RECORD_TYPE') } }]);
  await assert.rejects(crossed.durable.listReportRows(crossed.scope), { code: 'REPORT_SCOPE_INVALID' });
});

test('report checkpoint reader uses existing deterministic key and refuses absent or ambiguous ownership', async () => {
  const absent = reportReadFixture(() => []);
  assert.equal(await absent.durable.getReportCheckpoint(absent.scope, 'call'), null);
  assert.equal(absent.statements.length, 1);
  assert.match(absent.statements[0], /LIMIT 2$/);
  assert.equal(literal(absent.statements[0], 'CHECKPOINT_KEY'), checkpointKey({ ...absent.scope, RECORD_TYPE: 'call' }));
  const exact = reportReadFixture((statement, scope) => [{ [CHECKPOINT]: { ...scope,
    RECORD_TYPE: 'call', CHECKPOINT_KEY: checkpointKey({ ...scope, RECORD_TYPE: 'call' }), STATUS: 'Healthy' } }]);
  assert.equal((await exact.durable.getReportCheckpoint(exact.scope, 'call')).STATUS, 'Healthy');
  const crossed = reportReadFixture((statement, scope) => [{ [CHECKPOINT]: { ...scope,
    RECORD_TYPE: 'call', CHECKPOINT_KEY: checkpointKey({ ...scope, RECORD_TYPE: 'call' }), CLIENT_KEY: 'a'.repeat(64) } }]);
  await assert.rejects(crossed.durable.getReportCheckpoint(crossed.scope, 'call'), { code: 'REPORT_SCOPE_INVALID' });
  const duplicate = reportReadFixture(() => [{ [CHECKPOINT]: {} }, { [CHECKPOINT]: {} }]);
  await assert.rejects(duplicate.durable.getReportCheckpoint(duplicate.scope, 'call'), { code: 'DURABLE_OWNERSHIP_AMBIGUOUS' });
});

test('daily rollup rematerialization preserves an existing legacy payload and rejects changed old fields', async () => {
  const fact = buildDailyMetricFact({ calls: [callFact()], reportingDateUtc: '2026-08-24',
    clientKey: key('b'), deploymentKey: key('c'), configurationVersion: 'config-v1',
    engagementType: 'free_test', environment: 'development', metricVersion: 'revenue_desk_metrics_v1',
    sourceRevision: 'd'.repeat(40) });
  const legacyFact = { ...fact };
  delete legacyFact.GENERAL_INQUIRY_CALLS;
  delete legacyFact.PRIVACY_STOP_CALLS;
  const oldRow = createOutboxRow('daily_metric', legacyFact, '2026-08-24T12:06:00.000Z');
  const nextRow = createOutboxRow('daily_metric', fact, '2026-08-24T12:06:00.000Z');
  const app = fakeApp([oldRow]);
  for (const durable of [store(app), new MemoryStore([oldRow])]) {
    const result = await durable.ensureOutbox(nextRow);
    assert.equal(result.PAYLOAD_JSON, oldRow.PAYLOAD_JSON);
    assert.equal(result.PAYLOAD_HASH, oldRow.PAYLOAD_HASH);
    const conflict = createOutboxRow('daily_metric', { ...fact, TOTAL_CALLS_HANDLED: 99 }, oldRow.CREATED_AT);
    await assert.rejects(() => durable.ensureOutbox(conflict), /conflict/);
    const correction = createOutboxRow('daily_metric', {
      ...fact, SOURCE_MODIFIED_AT: '2026-08-24T12:10:00.000Z',
    }, oldRow.CREATED_AT);
    const corrected = await durable.ensureOutbox(correction);
    assert.equal(corrected.PAYLOAD_JSON, correction.PAYLOAD_JSON);
  }
  assert.equal(app.rows.length, 2);
  assert.equal(app.rows[0].PAYLOAD_HASH, oldRow.PAYLOAD_HASH);
});

test('Catalyst store exact and concurrent replays converge by OUTBOX_KEY', async () => {
  const app = fakeApp();
  const durable = store(app);
  const row = candidate();
  const [first, second] = await Promise.all([
    durable.ensureOutbox({ ...row }), durable.ensureOutbox({ ...row }),
  ]);
  assert.equal(app.rows.length, 1);
  assert.equal(first.ROWID, second.ROWID);
  assert.equal(first.OUTBOX_KEY, row.OUTBOX_KEY);
});

// Simulate a different snapshot on one lookup while preserving the exact
// ROWID and all immutable fields. Never change the durable fixture itself.
function changeObservedStatus(app, readNumber, status) {
  const query = app.zcql();
  let reads = 0;
  app.zcql = () => ({
    async executeZCQLQuery(statement) {
      const result = await query.executeZCQLQuery(statement);
      if (++reads === readNumber) {
        if (status === undefined) delete result[0][OUTBOX].SYNC_STATUS;
        else result[0][OUTBOX].SYNC_STATUS = status;
      }
      return result;
    },
  });
}

test('materialization holds untrusted status on the original, exact-key or provider-identity read', async () => {
  for (const status of ['QualificationOnly', 'Unexpected', null, undefined]) {
    for (const readNumber of [1, 2, 3]) {
      const original = candidate();
      const app = fakeApp([original]);
      changeObservedStatus(app, readNumber, status);
      await assert.rejects(store(app).ensureOutbox(original), { code: 'DURABLE_OWNERSHIP_AMBIGUOUS' });
      assert.deepEqual(app.rows, [{ ...original, ROWID: '1' }]);
    }
  }
});

test('independent operational status changes preserve exact ownership and completed replays', async () => {
  const original = candidate();
  for (const status of ['Pending', 'Claimed', 'Submitted', 'RetryRequired', 'ReconciliationRequired',
    'CheckpointPending', 'Succeeded', 'TerminalFailure']) {
    for (const readNumber of [2, 3]) {
      const completed = { ...original, SYNC_STATUS: 'Succeeded', ROWID: '1' };
      const app = fakeApp([completed]);
      changeObservedStatus(app, readNumber, status);
      assert.deepEqual(await store(app).ensureOutbox(original), completed);
      assert.deepEqual(app.rows, [completed]);
    }
  }
});

test('qualification on either ownership lookup before or after claim holds the batch without import', async () => {
  for (const readNumber of [1, 2, 3, 4]) {
    const row = outboxRow();
    const app = fakeApp([row]);
    changeObservedStatus(app, readNumber, 'QualificationOnly');
    const memory = new MemoryStore([row]);
    memory.hasOutboxOwnershipConflict = store(app).hasOutboxOwnershipConflict;
    let submissions = 0;
    const service = createAnalyticsSyncService({
      store: memory, config: serviceConfig(), now: () => Date.parse(row.CREATED_AT),
      adapter: { async submitBatch() { submissions += 1; return { jobId: '1001' }; } },
    });
    assert.equal((await service.run()).state, 'ReconciliationRequired');
    assert.equal(memory.rows[0].LAST_ERROR_CODE, 'ANALYTICS_OUTBOX_OWNERSHIP_CONFLICT');
    assert.equal(submissions, 0);
    assert.equal(memory.checkpoints.size, 0);
  }
});

test('a readable v2 projection cannot hide an incompatible outbox insert or an older queue', async () => {
  const row = candidate();
  const guard = { code: 'OUTBOX_SCHEMA_UNVERIFIED', ambiguous: false };
  for (const change of [
    columns => columns.push({ column_name: 'SyncKey', is_mandatory: true, is_unique: true }),
    columns => columns.push({ column_name: 'Status', is_mandatory: true, is_unique: false, default_value: 'Pending' }),
    columns => columns.push({ ...columns[0], column_name: 'outbox_key' }),
    columns => { columns.push({ column_name: 'ROWID' }, { column_name: 'ROWID' }); },
    columns => { columns.length++; },
    columns => columns.shift(),
    columns => { columns.find(c => c.column_name === 'OUTBOX_KEY').is_unique = false; },
    columns => { columns.find(c => c.column_name === 'CLIENT_KEY').is_unique = true; },
    columns => { columns.find(c => c.column_name === 'BATCH_KEY').is_mandatory = true; },
    () => { throw new Error('synthetic provider detail'); },
  ]) {
    const app = fakeApp([], () => { const columns = outboxColumns(); change(columns); return columns; });
    app.zcql = () => ({ executeZCQLQuery: async () => [] });
    const durable = store(app);
    await assert.rejects(durable.readiness(), guard);
    await assert.rejects(durable.ensureOutbox(row), guard);
    assert.equal(app.rows.length, 0);
  }
});

test('readiness accepts the declared outbox fields with or without Catalyst system columns', async () => {
  for (const system of [[], ['ROWID', 'CREATORID', 'CREATEDTIME', 'MODIFIEDTIME']]) {
    const app = fakeApp([], () => [...outboxColumns().reverse(), ...system.map(column_name => ({ column_name }))]);
    const reads = [];
    app.zcql = () => ({ executeZCQLQuery: async query => { reads.push(query); return []; } });
    assert.deepEqual(await store(app).readiness(), { tableCount: 2, rowSchemaVersion: 2 });
    assert.equal(reads.length, 2);
    const names = outboxColumns().map(column => column.column_name).join(', ');
    assert.equal(reads[0], `SELECT ${names} FROM ${OUTBOX} WHERE ROW_SCHEMA_VERSION = 2 LIMIT 1`);
    assert.equal(app.rows.length, 0);
  }
});

test('every modeled outbox type and width is checked before insertion', async () => {
  for (const field of outboxColumns()) {
    for (const drift of [{ data_type: 'text' }, { max_length: field.max_length + 1 }]) {
      const app = fakeApp([], () => outboxColumns().map(column =>
        column.column_name === field.column_name ? { ...column, ...drift } : column));
      await assert.rejects(store(app).ensureOutbox(candidate()), { code: 'OUTBOX_SCHEMA_UNVERIFIED' }, field.column_name);
      assert.equal(app.rows.length, 0);
    }
  }
});

test('the SDK may return canonical string widths and additional key audit consent', async () => {
  const app = fakeApp([], () => outboxColumns().map(column => ({ ...column,
    audit_consent: column.audit_consent || column.column_name === 'OUTBOX_KEY',
    max_length: String(column.max_length) })));
  await store(app).ensureOutbox(candidate());
  assert.equal(app.rows.length, 1);
});

test('outbox insertion rechecks the physical columns while an exact replay stays readable', async () => {
  let reads = 0;
  const app = fakeApp([], () => ++reads === 1 ? outboxColumns() : []);
  const durable = store(app);
  const first = await durable.ensureOutbox(candidate());
  assert.deepEqual(await durable.ensureOutbox(candidate()), first);
  assert.equal(reads, 1);
  await assert.rejects(durable.ensureOutbox(candidate({ SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z' })),
    { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  assert.equal(reads, 2);
  assert.equal(app.rows.length, 1);
});

test('Catalyst store rejects same-watermark payload conflict and permits later correction', async () => {
  const app = fakeApp();
  const durable = store(app);
  const original = candidate();
  const conflict = candidate({ OUTCOME: 'spam' });
  const correction = candidate({
    OUTCOME: 'existing_customer', SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
  });
  await durable.ensureOutbox(original);
  await assert.rejects(() => durable.ensureOutbox(conflict),
    (error) => error.code === 'DURABLE_IDEMPOTENCY_CONFLICT');
  await durable.ensureOutbox(correction);
  assert.equal(app.rows.length, 2);
  assert.equal(original.OUTBOX_KEY, conflict.OUTBOX_KEY);
  assert.notEqual(original.OUTBOX_KEY, correction.OUTBOX_KEY);
});

test('Catalyst store blocks duplicate keys and mismatched provider ownership', async () => {
  const original = candidate();
  const duplicateApp = fakeApp([original, original]);
  const duplicateStore = store(duplicateApp);
  assert.equal(await duplicateStore.hasOutboxOwnershipConflict(duplicateApp.rows[0]), true);
  await assert.rejects(() => duplicateStore.ensureOutbox(original),
    (error) => error.code === 'DURABLE_OWNERSHIP_AMBIGUOUS');

  const wrongKey = { ...original, OUTBOX_KEY: 'f'.repeat(64) };
  const ownerApp = fakeApp([original, wrongKey]);
  assert.equal(await store(ownerApp).hasOutboxOwnershipConflict(ownerApp.rows[0]), true);
});

test('Catalyst store counts every schema version when checking an OUTBOX_KEY owner', async () => {
  const original = candidate();
  const crossVersion = { ...original, ROW_SCHEMA_VERSION: 1 };
  const app = fakeApp([original, crossVersion]);
  const durable = store(app);
  assert.equal(await durable.hasOutboxOwnershipConflict(app.rows[0]), true);
  await assert.rejects(() => durable.ensureOutbox(original),
    (error) => error.code === 'DURABLE_OWNERSHIP_AMBIGUOUS');
});


test('report source reads accept the canonical Form2 version identity without relaxing scope equality', async () => {
  const f = reportReadFixture(() => []);
  const scope = { ...f.scope, CONFIGURATION_VERSION: 'form2cfgv1:101:' + 'd'.repeat(40) };
  assert.deepEqual(await f.durable.listReportRows(scope), []);
  assert.equal(f.statements.length, 3);
  for (const value of [true, 101, "invalid' OR 1=1", 'invalid whitespace', 'invalid/config']) {
    await assert.rejects(f.durable.listReportRows({ ...scope, CONFIGURATION_VERSION: value }),
      { code: 'REPORT_SCOPE_INVALID' });
  }
  assert.equal(f.statements.length, 3);
});

function checkpointInsertFixture({ legacy = true, mutateColumns, provider = true, ambiguous = false,
  changeReadback, readMetadata, timeoutMs = 1000 } = {}) {
  const contract = require('../../../config/datastore-schema.json').tables
    .find(table => table.api_name === CHECKPOINT);
  let columns = contract.columns.map(column => ({ column_name: column.api_name,
    data_type: column.type, max_length: column.max_length, is_mandatory: column.mandatory,
    is_unique: column.unique }));
  if (legacy) {
    columns.push(...Object.entries({ CheckpointKey: 255, TargetEnvironment: 32, RecordType: 64,
      SourceTableName: 120, TargetWorkspaceId: 64, TargetViewId: 64, MatchColumns: 255 })
      .map(([name, length]) => ({ column_name: name, data_type: 'varchar', max_length: length,
        is_mandatory: true, is_unique: name === 'CheckpointKey' })),
    { column_name: 'SyncEnabled', data_type: 'boolean', is_mandatory: true, is_unique: false,
      default_value: 'false' });
  }
  if (mutateColumns) columns = mutateColumns(columns);
  const rows = []; const writes = []; let metadataReads = 0;
  const app = {
    datastore: () => ({ table: table => {
      assert.equal(table, CHECKPOINT);
      return {
        getAllColumns: async () => {
          metadataReads += 1;
          return readMetadata ? readMetadata() : structuredClone(columns);
        },
        insertRow: async value => {
          writes.push(structuredClone(value));
          for (const column of columns) {
            if (column.is_mandatory && column.default_value === undefined) {
              assert.notEqual(value[column.column_name], undefined, `Required ${column.column_name}`);
            }
          }
          for (const name of Object.keys(value)) {
            assert.ok(columns.some(column => column.column_name === name), `Unknown ${name}`);
          }
          if (rows.some(row => row.CHECKPOINT_KEY === value.CHECKPOINT_KEY)) throw new Error('Unique conflict');
          rows.push({ ...value, ROWID: '100' });
          if (ambiguous) throw new Error('Synthetic response loss after commit');
          return structuredClone(rows[0]);
        },
      };
    } }),
    zcql: () => ({ executeZCQLQuery: async statement => {
      assert.match(statement, /^SELECT \* FROM AnalyticsSyncCheckpoints WHERE CHECKPOINT_KEY = /);
      const result = rows.filter(row => row.CHECKPOINT_KEY === literal(statement, 'CHECKPOINT_KEY'));
      return result.map(row => ({ [CHECKPOINT]: changeReadback ? changeReadback({ ...row }) : { ...row } }));
    } }),
  };
  const config = { environment: 'development', platformTimeoutMs: timeoutMs,
    tables: { checkpoint: CHECKPOINT, outbox: OUTBOX },
    provider: provider ? { workspaceId: '10001', targets: {
      call: { table: 'RevenueDeskAnalyticsCallFacts', viewId: '10002' },
    } } : null };
  const last = outboxRow({ PROVIDER_JOB_ID: '10003', ACCEPTED_ROW_COUNT: 1, REJECTED_ROW_COUNT: 0 });
  const row = checkpointRow(last, 'call', '2026-08-24T12:06:00.000Z', '2026-08-24T13:06:00.000Z');
  return { app, config, durable: createCatalystStore(app, config), row, rows, writes,
    metadataReads: () => metadataReads };
}

test('first checkpoint insert satisfies retained mandatory columns from its exact import binding', async () => {
  const f = checkpointInsertFixture();
  const actual = await f.durable.upsertCheckpoint(f.row);
  assert.equal(actual.CHECKPOINT_KEY, f.row.CHECKPOINT_KEY);
  assert.deepEqual(Object.fromEntries(Object.keys(actual).filter(name => /^[A-Z][a-z]/.test(name))
    .map(name => [name, actual[name]])), {
    CheckpointKey: f.row.CHECKPOINT_KEY, TargetEnvironment: 'Development', RecordType: 'call',
    SourceTableName: OUTBOX, TargetWorkspaceId: '10001', TargetViewId: '10002',
    MatchColumns: 'RECORD_KEY,CLIENT_KEY,DEPLOYMENT_KEY,ENVIRONMENT', SyncEnabled: false,
  });
  assert.equal(f.writes.length, 1);
  assert.equal(f.metadataReads(), 1);
  await f.durable.upsertCheckpoint(f.row);
  assert.equal(f.writes.length, 1);
  assert.equal(f.metadataReads(), 1, 'Existing checkpoints do not re-enter schema/insert handling');
});

test('v2-only checkpoint table receives no nonexistent compatibility columns or provider dependency', async () => {
  const f = checkpointInsertFixture({ legacy: false, provider: false });
  const actual = await f.durable.upsertCheckpoint(f.row);
  assert.deepEqual(f.writes[0], { ...f.row, VERSION: 0 });
  assert.equal(actual.SyncEnabled, undefined);
});

test('checkpoint replay validates every retained field before accepting even a newer watermark', async () => {
  const f = checkpointInsertFixture();
  const original = await f.durable.upsertCheckpoint(f.row);
  f.rows[0].SyncEnabled = 'false';
  assert.equal((await f.durable.upsertCheckpoint(f.row)).ROWID, original.ROWID);
  for (const patch of [
    { CheckpointKey: key('f') }, { TargetEnvironment: 'Production' }, { RecordType: 'deployment' },
    { SourceTableName: 'OtherQueue' }, { TargetWorkspaceId: '10005' }, { TargetViewId: '10006' },
    { MatchColumns: 'RECORD_KEY' }, { SyncEnabled: true }, { SyncEnabled: ['false'] },
    { TargetViewId: null }, { targetviewid: '10002' }, { TARGET_TABLE_ALIAS: 'deployment' }, { ROWID: null },
  ]) {
    f.rows[0] = { ...original, LAST_SOURCE_MODIFIED_AT: '2026-08-25T00:00:00.000Z', ...patch };
    await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
  }
  f.rows[0] = { ...original };
  delete f.rows[0].SourceTableName;
  await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
  f.rows[0] = original;
  const unbound = createCatalystStore(f.app, { ...f.config, provider: null });
  await assert.rejects(unbound.upsertCheckpoint(f.row), { code: 'CHECKPOINT_BINDING_UNVERIFIED' });
  assert.equal(f.writes.length, 1);
  assert.equal(f.metadataReads(), 1);
});

// Execute the generated predicates locally with changes either side of the
// update. Hosted conditional-write semantics still require separate proof.
async function checkpointUpdateFixture(t, { legacy = true, beforeUpdate, afterUpdate, onRead } = {}) {
  const f = checkpointInsertFixture({ legacy, provider: legacy });
  const original = await f.durable.upsertCheckpoint(f.row);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const names = Object.keys(original).filter(name => name !== 'ROWID');
  db.exec(`CREATE TABLE ${CHECKPOINT} (ROWID INTEGER PRIMARY KEY, ${names.join(', ')}, REPORT_VERIFICATION_DIGEST)`);
  const values = names.map(name => name === 'SyncEnabled' ? 0 : original[name]);
  db.prepare(`INSERT INTO ${CHECKPOINT} VALUES (100, ${names.map(() => '?').join(', ')}, NULL)`).run(...values);
  const updates = [];
  let reads = 0;
  const app = { datastore() { throw new Error('No metadata or insert expected'); },
    zcql: () => ({ async executeZCQLQuery(sql) {
      if (sql.startsWith('UPDATE ')) {
        assert.ok(sql.split(' WHERE ')[1].split(' AND ').length <= 5);
        beforeUpdate?.(db, updates.length);
        updates.push(db.prepare(sql).run().changes);
        afterUpdate?.(db);
        return [];
      }
      onRead?.(db, ++reads);
      return db.prepare(sql).all().map(row => {
        if (legacy) row.SyncEnabled = row.SyncEnabled === 1;
        return { [CHECKPOINT]: row };
      });
    } }) };
  const durable = createCatalystStore(app, { ...f.config, sourceRevision: original.SOURCE_REVISION });
  const next = { ...f.row, LAST_SOURCE_MODIFIED_AT: '2026-08-24T12:05:30.000Z',
    PROVIDER_WATERMARK: '2026-08-24T12:05:30.000Z', UPDATED_AT: '2026-08-24T12:07:00.000Z' };
  const scope = callFact();
  const reportScope = Object.fromEntries(['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
    'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'SOURCE_REVISION'].map(name => [name, scope[name]]));
  const verification = { digest: key('f'), verifiedAt: '2026-08-24T14:00:00.000Z',
    staleAfterAt: '2026-08-24T15:00:00.000Z' };
  return { updates, original, advance: () => durable.upsertCheckpoint(next),
    read: () => durable.getReportCheckpoint(reportScope, 'call'),
    refresh: (expected = original) => durable.reattestReportCheckpoint(reportScope, 'call', expected, verification) };
}

test('valid resumed checkpoints advance once and report replays preserve the binding', async t => {
  for (const legacy of [true, false]) {
    const f = await checkpointUpdateFixture(t, { legacy });
    const advanced = await f.advance();
    assert.equal(advanced.VERSION, 1);
    assert.equal((await f.advance()).VERSION, 1);
    const refreshed = await f.refresh(advanced);
    assert.equal(refreshed.VERSION, 2);
    assert.equal(refreshed.SourceTableName, legacy ? OUTBOX : undefined);
    assert.equal(refreshed.SyncEnabled, legacy ? false : undefined);
    assert.deepEqual(await f.refresh(advanced), refreshed);
    assert.deepEqual(f.updates, [1, 1]);
  }
});

test('checkpoint retries reject a replacement physical owner or partition even with a newer watermark', async t => {
  for (const change of ['ROWID = 101', "CLIENT_KEY = 'other'", "TargetViewId = '10009'"]) {
    const f = await checkpointUpdateFixture(t, {
      beforeUpdate: db => db.exec(`UPDATE ${CHECKPOINT} SET VERSION = 1`),
      onRead(db, count) {
        if (count === 3) db.exec(`UPDATE ${CHECKPOINT} SET ${change}, LAST_SOURCE_MODIFIED_AT = '2026-08-25T00:00:00.000Z'`);
      },
    });
    await assert.rejects(f.advance(), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
    assert.deepEqual(f.updates, [0]);
  }
});

test('late binding drift never confirms an advance or a report refresh', async t => {
  for (const method of ['advance', 'refresh']) {
    for (const timing of ['beforeUpdate', 'afterUpdate']) {
      const f = await checkpointUpdateFixture(t, {
        [timing]: db => db.exec(`UPDATE ${CHECKPOINT} SET SourceTableName = 'OtherQueue'`),
      });
      await assert.rejects(f[method](), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
      // Refresh already uses five predicates. A change after the final
      // read may permit a write, so independent readback must still reject it.
      assert.deepEqual(f.updates, [timing === 'beforeUpdate' && method === 'advance' ? 0 : 1]);
      await assert.rejects(f.read(), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
    }
  }
});

test('report verification rejects crossed or missing retained evidence before writing', async t => {
  const f = await checkpointUpdateFixture(t);
  const clean = await checkpointUpdateFixture(t, { legacy: false });
  for (const expected of [clean.original, { ...f.original, TargetWorkspaceId: '10008' }]) {
    await assert.rejects(f.refresh(expected), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
  }
  assert.deepEqual(f.updates, []);
});

test('both layouts require the physical nullable unique v2 key before the first checkpoint write', async () => {
  for (const legacy of [true, false]) {
    const withKey = patch => columns => columns.map(column =>
      column.column_name === 'CHECKPOINT_KEY' ? { ...column, ...patch } : column);
    for (const mutateColumns of [
      columns => columns.filter(column => column.column_name !== 'CHECKPOINT_KEY'),
      withKey({ data_type: 'text' }), withKey({ data_type: undefined }),
      withKey({ max_length: 63 }), withKey({ max_length: 255 }), withKey({ max_length: undefined }),
      withKey({ is_unique: false }), withKey({ is_unique: undefined }),
      withKey({ is_mandatory: true }), withKey({ is_mandatory: undefined }),
    ]) {
      const f = checkpointInsertFixture({ legacy, provider: legacy, mutateColumns });
      await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'CHECKPOINT_SCHEMA_UNVERIFIED' });
      assert.equal(f.writes.length, 0);
      assert.equal(f.rows.length, 0);
    }
    const valid = checkpointInsertFixture({ legacy, provider: legacy, mutateColumns: withKey({ max_length: '64' }) });
    assert.equal((await valid.durable.upsertCheckpoint(valid.row)).CHECKPOINT_KEY, valid.row.CHECKPOINT_KEY);
    assert.equal(valid.writes.length, 1);
  }
});

test('checkpoint insertion rejects partial, duplicate, missing and newly required schema before writing', async () => {
  for (const mutateColumns of [
    columns => columns.filter(column => column.column_name !== 'TargetViewId'),
    columns => columns.filter(column => column.column_name !== 'VERSION'),
    columns => [...columns, { ...columns[0] }],
    columns => columns.map(column => column.column_name === 'CheckpointKey'
      ? { ...column, is_unique: false } : column),
    columns => [...columns, { column_name: 'UnexpectedRequired', data_type: 'varchar', is_mandatory: true }],
    () => [],
  ]) {
    const f = checkpointInsertFixture({ mutateColumns });
    await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'CHECKPOINT_SCHEMA_UNVERIFIED' });
    assert.equal(f.writes.length, 0);
  }
});

test('legacy checkpoint insert requires a trusted provider target and original deterministic identity', async () => {
  const f = checkpointInsertFixture({ provider: false });
  await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'CHECKPOINT_BINDING_UNVERIFIED' });
  assert.equal(f.writes.length, 0);
  const crossed = checkpointInsertFixture();
  await assert.rejects(crossed.durable.upsertCheckpoint({ ...crossed.row, CLIENT_KEY: 'f'.repeat(64) }),
    { code: 'CHECKPOINT_BINDING_UNVERIFIED' });
  assert.equal(crossed.writes.length, 0);
});

test('ambiguous and concurrent first checkpoint inserts reconcile one immutable compatibility binding', async () => {
  const f = checkpointInsertFixture({ ambiguous: true });
  const [a, b] = await Promise.all([f.durable.upsertCheckpoint(f.row), f.durable.upsertCheckpoint(f.row)]);
  assert.equal(f.rows.length, 1);
  assert.equal(a.ROWID, b.ROWID);
  assert.equal(f.writes.length, 2, 'Two competing unique-key insert attempts, no automatic retry');
  assert.equal(f.metadataReads(), 2);
  const crossed = checkpointInsertFixture({ changeReadback: row => ({ ...row, TargetViewId: '99999' }) });
  await assert.rejects(crossed.durable.upsertCheckpoint(crossed.row), { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
  assert.equal(crossed.writes.length, 1);
});

test('late or failed checkpoint metadata cannot dispatch an insert after the bounded read fails', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const f = checkpointInsertFixture({ readMetadata: () => pending, timeoutMs: 10 });
  await assert.rejects(f.durable.upsertCheckpoint(f.row), { code: 'DATASTORE_TIMEOUT' });
  release([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.length, 0);
  assert.equal(f.metadataReads(), 1);
  const failed = checkpointInsertFixture({ readMetadata: () => { throw new Error('Synthetic metadata failure'); } });
  await assert.rejects(failed.durable.upsertCheckpoint(failed.row), { code: 'DATASTORE_OPERATION_FAILED' });
  assert.equal(failed.writes.length, 0);
});
