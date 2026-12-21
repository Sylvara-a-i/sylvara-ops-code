'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { stampArtifact } = require('../../../tools/build-release-artifact');
const { TARGET, stampSuccessor } = require('../../../../revenue-desk-release/lib/development-outbox');
const { MemoryStore, key, outboxColumns, outboxRow, serviceConfig, viewColumns } = require('./helpers');
const revision = 'd'.repeat(40);
const previous = 'e'.repeat(40);

function staleVersion() {
  const { SOURCE_REVISION, PAYLOAD_HASH, PAYLOAD_JSON } = outboxRow({ SOURCE_REVISION: previous });
  return { SOURCE_REVISION, PAYLOAD_HASH, PAYLOAD_JSON };
}

function fixture(lib, status = 'Pending') {
  const { createAnalyticsClient } = require(path.join(lib, 'analytics-client'));
  const { createAnalyticsSyncService } = require(path.join(lib, 'service'));
  const { createCatalystStore } = require(path.join(lib, 'catalyst-store'));
  const { checkpointRow } = require(path.join(lib, 'facts'));
  const now = Date.parse('2026-08-24T12:06:00.000Z');
  const target = { table: 'RevenueDeskAnalyticsCallFacts', viewId: '1001' };
  const provider = { apiBaseUrl: 'https://analyticsapi.zoho.com', organizationId: '123456789',
    workspaceId: '987654321', targets: { call: target } };
  const config = serviceConfig({ provider, platformTimeoutMs: 3000, analyticsTimeoutMs: 20000,
    responseMaxBytes: 1048576, tables: { checkpoint: 'AnalyticsSyncCheckpoints', outbox: TARGET } });
  const input = outboxRow({ SYNC_STATUS: status, ATTEMPT_COUNT: status === 'RetryRequired' ? 1 : 0 });
  const store = new MemoryStore([input]);
  const checkpoint = checkpointRow(input, 'call', new Date(now).toISOString(), new Date(now + 3600000).toISOString());
  const row = { ...checkpoint, ROWID: '10', CheckpointKey: checkpoint.CHECKPOINT_KEY,
    TargetEnvironment: 'Development', RecordType: 'call', SourceTableName: TARGET,
    TargetWorkspaceId: provider.workspaceId, TargetViewId: target.viewId,
    MatchColumns: 'RECORD_KEY,CLIENT_KEY,DEPLOYMENT_KEY,ENVIRONMENT', SyncEnabled: false };
  const f = { events: [], current: now, rows: [row], row, store, input, config, checkpoint };
  f.columns = outboxColumns();
  f.schemaReads = 0;
  const app = { datastore: () => ({ table(name) {
    assert.equal(name, TARGET);
    return { async getAllColumns() { f.schemaReads++; return structuredClone(f.columns); } };
  } }),
    zcql: () => ({ async executeZCQLQuery(statement) {
      f.events.push('owner');
      const quoted = "'" + row.CHECKPOINT_KEY + "'";
      assert.equal(statement, 'SELECT * FROM AnalyticsSyncCheckpoints WHERE CHECKPOINT_KEY = '
        + quoted + ' OR CheckpointKey = ' + quoted + ' LIMIT 2');
      f.onRead?.();
      return structuredClone(f.rows);
    } }) };
  const durable = createCatalystStore(app, config);
  store.readImportCheckpointOwner = durable.readImportCheckpointOwner;
  store.requireOutboxSchema = durable.requireOutboxSchema;
  const claim = store.claim.bind(store);
  store.claim = (...args) => { f.events.push('claim'); return claim(...args); };
  const adapter = createAnalyticsClient({ config, readAuthorizationProvider: async () => 'fixture-read',
    writeAuthorizationProvider: async () => { f.events.push('grant'); f.onGrant?.(); return 'fixture-write'; },
    fetchImpl: async (url, init) => {
      const poll = url.includes('/importjobs/');
      f.events.push(poll ? 'poll' : init.method);
      const data = poll ? { jobId: '1234', jobCode: '1001' } : init.method === 'POST' ? { jobId: '1234' }
        : { views: { viewId: target.viewId, viewName: target.table, viewType: 'Table',
          workspaceId: provider.workspaceId, orgId: provider.organizationId, columns: viewColumns('call') } };
      return new Response(JSON.stringify({ status: 'success', data }));
    } });
  f.adapter = { ...adapter };
  f.service = createAnalyticsSyncService({ store, config, adapter: f.adapter, now: () => f.current });
  return f;
}

async function finishImport(f, lib) {
  const { parseOutboxRow, targetRow } = require(path.join(lib, 'facts'));
  const data = targetRow(parseOutboxRow(f.store.rows[0], 'development'));
  f.adapter.pollImport = async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 });
  f.adapter.startReadback = async () => ({ jobId: '2001' });
  f.adapter.pollReadback = async () => ({ state: 'complete', rows: [data] });
  for (const expected of ['ReadbackSubmitted', 'CheckpointPending']) {
    f.current += 30000;
    assert.equal((await f.service.run()).state, expected);
  }
  return f.service.run();
}

test('the stamped successor checks the shared checkpoint before claim and after authorization', async t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-import-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const lib = path.join(project, 'functions/analytics_sync/lib');
  fs.cpSync(path.join(__dirname, '../lib'), lib, { recursive: true });
  stampArtifact(project, revision);
  stampSuccessor(project, 'analytics', revision);

  await t.test('a new partition or exact retained owner admits one fresh or retryable import', async () => {
    for (const status of ['Pending', 'RetryRequired']) {
      const f = fixture(lib, status);
      if (status === 'Pending') f.rows = [];
      assert.equal((await f.service.run()).state, 'Submitted');
      assert.equal(f.schemaReads, 1);
      assert.deepEqual(f.events, ['owner', 'claim', 'GET', 'grant', 'owner', 'POST']);
    }
  });

  await t.test('unprotected or malformed successor columns stop new work before ownership or claim', async () => {
    for (const [name, drift] of [
      ['PAYLOAD_JSON', { data_type: 'text' }], ['PAYLOAD_JSON', { max_length: 9999 }],
      ['PAYLOAD_JSON', { audit_consent: false }], ['PAYLOAD_JSON', { audit_consent: undefined }],
      ['PAYLOAD_JSON', { search_index_enabled: true }], ['PAYLOAD_JSON', { audit_consent: 'true' }],
      ['ROW_SCHEMA_VERSION', { max_length: '019' }], ['OUTBOX_KEY', { max_length: [64] }],
      ['SOURCE_REVISION', { max_length: undefined }], ['SYNC_STATUS', { default_value: 'Pending' }],
    ]) {
      const f = fixture(lib);
      Object.assign(f.columns.find(column => column.column_name === name), drift);
      await assert.rejects(f.service.run(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' }, name);
      assert.equal(f.schemaReads, 1);
      assert.deepEqual(f.events, []);
      assert.deepEqual(f.store.rows, [f.input]);
    }
  });

  await t.test('successor encryption drift leaves pending work untouched while polling an issued import', async () => {
    const f = fixture(lib);
    f.columns.find(column => column.column_name === 'PAYLOAD_JSON').audit_consent = false;
    f.store.rows.push(outboxRow({ CLIENT_KEY: key('e'), RECORD_KEY: key('f'), CALL_KEY: key('f'),
      BATCH_KEY: key('8'), SYNC_STATUS: 'Submitted', PROVIDER_JOB_ID: '1234', PROVIDER_STATE: 'Submitted' }, '2'));
    assert.equal((await f.service.run()).state, 'Submitted');
    assert.equal(f.schemaReads, 1);
    assert.deepEqual(f.events, ['claim', 'grant', 'poll']);
    assert.deepEqual(f.store.rows[0], f.input);
  });

  await t.test('unissued expired claims and proven pre-dispatch retries remain eligible', async () => {
    const { makeBatchKey } = require(path.join(lib, 'facts'));
    const expired = fixture(lib);
    const row = expired.store.rows[0];
    Object.assign(row, { SYNC_STATUS: 'Claimed', CLAIM_COUNT: 1, BATCH_KEY: makeBatchKey([row]),
      LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z' });
    assert.equal((await expired.service.run()).state, 'Submitted');
    const retry = fixture(lib);
    const { AnalyticsSyncError } = require(path.join(lib, 'errors'));
    retry.onGrant = () => { throw new AnalyticsSyncError('CONNECTION_TIMEOUT', 'Fixture', { retryable: true }); };
    assert.equal((await retry.service.run()).state, 'RetryRequired');
    retry.current += 60000;
    retry.onGrant = null;
    assert.equal((await retry.service.run()).state, 'Submitted');
    assert.equal(retry.events.filter(event => event === 'POST').length, 1);
  });

  await t.test('stale or mixed sources stay untouched before a fresh, retry or expired claim', async () => {
    const { makeBatchKey } = require(path.join(lib, 'facts'));
    for (const status of ['Pending', 'RetryRequired', 'Claimed', 'mixed']) {
      const f = fixture(lib, status === 'mixed' ? 'Pending' : status);
      const row = f.store.rows[0];
      if (status === 'mixed') {
        f.store.rows.push(outboxRow({ RECORD_KEY: key('f'), CALL_KEY: key('f'), SOURCE_REVISION: previous }, '2'));
      } else Object.assign(row, staleVersion());
      if (status === 'Claimed') Object.assign(row, { CLAIM_COUNT: 1, BATCH_KEY: makeBatchKey([row]),
        LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z' });
      const before = structuredClone(f.store.rows);
      await assert.rejects(f.service.run(), { code: 'ANALYTICS_SOURCE_REVISION_MISMATCH' });
      assert.deepEqual(f.store.rows, before);
      assert.deepEqual(f.events, []);
    }
  });

  await t.test('revision replacement with the same outbox key cannot survive claim or dispatch preparation', async () => {
    for (const stage of ['claim', 'patchClaim', 'grant']) {
      const f = fixture(lib);
      const drift = () => Object.assign(f.store.rows[0], staleVersion());
      if (stage === 'grant') f.onGrant = drift;
      else {
        const update = f.store[stage].bind(f.store);
        f.store[stage] = async (...args) => {
          f.store[stage] = update;
          await update(...args);
          return { ...drift() };
        };
      }
      assert.equal((await f.service.run()).state, 'ReconciliationRequired');
      assert.equal((await f.service.run()).state, 'Idle');
      assert.equal(f.events.includes('POST'), false);
      assert.equal(f.store.rows[0].OUTBOX_KEY, f.input.OUTBOX_KEY);
    }
  });

  await t.test('a held source cannot starve polling, or let a stale issued Job advance a checkpoint', async () => {
    const f = fixture(lib);
    Object.assign(f.store.rows[0], staleVersion(), { SYNC_STATUS: 'Submitted', PROVIDER_JOB_ID: '1234',
      PROVIDER_STATE: 'Submitted', BATCH_KEY: key('8'), EXPECTED_ROW_COUNT: 1 });
    f.store.rows.push(outboxRow({ CLIENT_KEY: key('e'), SOURCE_REVISION: previous,
      SOURCE_MODIFIED_AT: '2026-08-24T12:04:00.000Z' }, '2'));
    const held = { ...f.store.rows[1] };
    assert.equal((await finishImport(f, lib)).state, 'ReconciliationRequired');
    assert.equal(f.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_SOURCE_REVISION_MISMATCH');
    assert.deepEqual(f.store.rows[1], held);
    assert.equal(f.store.checkpoints.size, 0);
    assert.equal(f.store.rows.length, 2);
    assert.deepEqual(f.events, ['claim', 'claim', 'claim']);
  });

  await t.test('rollup checks current call revisions and preserves superseded history', async () => {
    for (const corrected of [true, false]) {
      const f = fixture(lib);
      const history = outboxRow({ SOURCE_REVISION: previous, SYNC_STATUS: 'Succeeded',
        SOURCE_MODIFIED_AT: '2026-08-24T12:04:00.000Z',
        ...(corrected ? {} : { CALL_KEY: key('f'), RECORD_KEY: key('f') }) }, '2');
      f.store.rows.push({ ...history });
      assert.equal((await f.service.run()).state, 'Submitted');
      const result = await finishImport(f, lib);
      assert.equal(result.state, corrected ? 'Succeeded' : 'ReconciliationRequired');
      assert.deepEqual(f.store.rows[1], history);
      assert.equal(f.store.checkpoints.size, corrected ? 1 : 0);
      assert.equal(result.dailyMetricsEnsured, corrected ? 1 : 0);
      assert.equal(f.events.filter(event => event === 'POST').length, 1);
      if (corrected) assert.equal(JSON.parse(f.store.rows[2].PAYLOAD_JSON).TOTAL_CALLS_HANDLED, 1);
    }
  });

  await t.test('a changed checkpoint revision after import cannot be adopted or overwritten', async () => {
    const f = fixture(lib);
    const { createCatalystStore } = require(path.join(lib, 'catalyst-store'));
    const statements = [];
    const durable = createCatalystStore({ datastore: () => assert.fail('unexpected insert'),
      zcql: () => ({ async executeZCQLQuery(sql) {
        statements.push(sql);
        return [{ ...f.row, SOURCE_REVISION: previous, LAST_SOURCE_MODIFIED_AT: '2026-08-24T12:04:00.000Z' }];
      } }) }, f.config);
    f.store.upsertCheckpoint = durable.upsertCheckpoint;
    assert.equal((await f.service.run()).state, 'Submitted');
    assert.equal((await finishImport(f, lib)).state, 'ReconciliationRequired');
    assert.equal(f.store.rows[0].LAST_ERROR_CODE, 'CHECKPOINT_OWNERSHIP_CONFLICT');
    assert.equal(f.store.rows.length, 1);
    assert.equal(statements.length, 1);
    assert.match(statements[0], /^SELECT /);
  });

  await t.test('the actual checkpoint UPDATE fences revision drift even when VERSION is unchanged', async t => {
    const { createCatalystStore } = require(path.join(lib, 'catalyst-store'));
    const table = 'AnalyticsSyncCheckpoints';
    for (const drift of [false, true]) {
      const f = fixture(lib);
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const original = { ...f.row, VERSION: 0, SyncEnabled: 0 };
      const columns = Object.keys(original).filter(name => name !== 'ROWID');
      db.exec(`CREATE TABLE ${table} (ROWID INTEGER PRIMARY KEY, ${columns.join(', ')})`);
      db.prepare(`INSERT INTO ${table} VALUES (10, ${columns.map(() => '?').join(', ')})`)
        .run(...columns.map(name => original[name]));
      const updates = [];
      const store = createCatalystStore({ datastore: () => assert.fail('unexpected insert'),
        zcql: () => ({ async executeZCQLQuery(sql) {
          if (sql.startsWith('UPDATE ')) {
            assert.equal(sql.split(' WHERE ')[1].split(' AND ').length, 5);
            if (drift) db.prepare(`UPDATE ${table} SET SOURCE_REVISION = ?`).run(previous);
            updates.push(db.prepare(sql).run().changes);
            return [];
          }
          return db.prepare(sql).all().map(row => ({ ...row, SyncEnabled: row.SyncEnabled === 1 }));
        } }) }, f.config);
      const advance = store.upsertCheckpoint({ ...f.checkpoint, LAST_SOURCE_MODIFIED_AT: '2026-08-24T12:05:30.000Z' });
      if (drift) await assert.rejects(advance, { code: 'CHECKPOINT_OWNERSHIP_CONFLICT' });
      else assert.equal((await advance).VERSION, 1);
      assert.deepEqual(updates, [drift ? 0 : 1]);
      const stored = db.prepare(`SELECT * FROM ${table}`).get();
      assert.equal(stored.SOURCE_REVISION, drift ? previous : revision);
      assert.equal(stored.VERSION, drift ? 0 : 1);
      if (drift) assert.equal(stored.LAST_SOURCE_MODIFIED_AT, original.LAST_SOURCE_MODIFIED_AT);
    }
  });

  await t.test('a missing Job ID never reopens a submitted batch or strands a known Job', async () => {
    for (const state of ['Submitted', 'ImportPending', null]) {
      const f = fixture(lib);
      Object.assign(f.store.rows[0], { BATCH_KEY: key('8'), SYNC_STATUS: 'Submitted',
        PROVIDER_STATE: state, ATTEMPT_COUNT: 1, EXPECTED_ROW_COUNT: 1, SUBMITTED_AT: f.input.CREATED_AT });
      f.store.rows.push(outboxRow({ CLIENT_KEY: key('e'), RECORD_KEY: key('f'), CALL_KEY: key('f'),
        BATCH_KEY: key('9'), SYNC_STATUS: 'Submitted', PROVIDER_JOB_ID: '1234', PROVIDER_STATE: 'Submitted' }, '2'));
      assert.equal((await f.service.run()).state, 'ReconciliationRequired');
      assert.equal(f.store.rows[0].SYNC_STATUS, 'ReconciliationRequired');
      assert.equal((await f.service.run()).state, 'Submitted');
      assert.deepEqual(f.events, ['claim', 'claim', 'grant', 'poll']);
    }
  });

  await t.test('an issued marker before or after claim or on the Submitting readback prevents dispatch', async () => {
    for (const stage of ['before', 'claim', 'patchClaim']) {
      for (const drift of [{ SUBMITTED_AT: '2026-08-24T12:05:59.000Z' }, { EXPECTED_ROW_COUNT: 1 },
        { PROVIDER_STATE: 'ImportPending' }, { POLL_COUNT: 1 }]) {
        const f = fixture(lib, 'RetryRequired');
        if (stage === 'before') Object.assign(f.store.rows[0], drift);
        else {
          const update = f.store[stage].bind(f.store);
          f.store[stage] = async (...args) => {
            f.store[stage] = update;
            return { ...await update(...args), ...drift };
          };
        }
        assert.equal((await f.service.run()).state, 'ReconciliationRequired');
        assert.equal((await f.service.run()).state, 'Idle');
        assert.deepEqual(f.events, stage === 'before' ? ['claim'] : ['owner', 'claim']);
      }
    }
  });

  await t.test('neither an unbatched orphan nor a spent expired claim can become a fresh attempt', async () => {
    const { makeBatchKey } = require(path.join(lib, 'facts'));
    for (const status of ['Submitted', 'Claimed']) {
      const f = fixture(lib);
      const row = f.store.rows[0];
      row.SYNC_STATUS = status;
      if (status === 'Claimed') {
        Object.assign(row, { ATTEMPT_COUNT: 1, CLAIM_COUNT: 1, LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z' });
        row.BATCH_KEY = makeBatchKey([row]);
      }
      assert.equal((await f.service.run()).state, 'ReconciliationRequired');
      assert.deepEqual(f.events, ['claim']);
    }
  });

  await t.test('prior, duplicate, unbound and unavailable checkpoints hold before any claim', async () => {
    for (const change of [
      f => { f.row.SOURCE_REVISION = previous; },
      f => { delete f.row.SOURCE_REVISION; },
      f => { f.row.SourceTableName = 'AnalyticsSyncOutbox'; },
      f => { f.row.CHECKPOINT_KEY = null; },
      f => { f.row.CLIENT_KEY = key('e'); },
      f => { f.row.ROWID = ['10']; },
      f => { f.row.ROWID = Number.MAX_SAFE_INTEGER + 1; },
      f => { f.row.TargetViewId = '2001'; },
      f => { f.row.SyncEnabled = true; },
      f => { delete f.row.SourceTableName; },
      f => { f.rows.push({ ...f.row, ROWID: '11' }); },
      f => { f.onRead = () => { throw new Error('unavailable'); }; },
    ]) {
      const f = fixture(lib, 'RetryRequired');
      change(f);
      await assert.rejects(f.service.run(), { code: 'CHECKPOINT_OWNERSHIP_UNVERIFIED' });
      assert.deepEqual(f.events, ['owner']);
      assert.deepEqual(f.store.rows, [f.input]);
    }
  });

  await t.test('drift during write authorization or a late final read cannot dispatch or retry', async () => {
    for (const change of [
      f => { f.row.SOURCE_REVISION = previous; },
      f => { f.row.SourceTableName = 'AnalyticsSyncOutbox'; },
      f => { f.row.ROWID = '11'; },
      f => { f.rows = []; },
      f => { f.onRead = () => { throw new Error('unavailable'); }; },
      f => { f.onRead = () => { f.current += 120000; }; },
    ]) {
      const f = fixture(lib);
      f.onGrant = () => change(f);
      assert.equal((await f.service.run()).state, 'ReconciliationRequired');
      assert.equal((await f.service.run()).state, 'Idle');
      assert.deepEqual(f.events, ['owner', 'claim', 'GET', 'grant', 'owner']);
    }
  });

  await t.test('the hold cannot starve issued work or reopen an uncertain claim', async () => {
    for (const unknown of [true, false]) {
      const f = fixture(lib);
      f.row.SourceTableName = 'AnalyticsSyncOutbox';
      f.store.rows.push(outboxRow({ CLIENT_KEY: key('e'), RECORD_KEY: key('f'), CALL_KEY: key('f'),
        BATCH_KEY: key('8'), SYNC_STATUS: 'Submitted', PROVIDER_JOB_ID: unknown ? null : '1234',
        PROVIDER_STATE: unknown ? 'Submitting' : 'Submitted' }, '2'));
      assert.equal((await f.service.run()).state, unknown ? 'ReconciliationRequired' : 'Submitted');
      assert.deepEqual(f.events, unknown ? ['owner', 'claim'] : ['owner', 'claim', 'grant', 'poll']);
      assert.deepEqual(f.store.rows[0], f.input);
    }
  });
});
