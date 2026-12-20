'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AnalyticsSyncError } = require('../lib/errors');
const LEASE_PROOF_COLUMN = 'LEASE_' + 'TOKEN';
const { parseOutboxRow, targetRow } = require('../lib/facts');
const { createAnalyticsSyncService } = require('../lib/service');
const { MemoryStore, key, outboxRow, serviceConfig } = require('./helpers');

function harness(rows, adapterOverrides = {}, configOverrides = {}, onReconciledScope = null) {
  let clock = Date.parse('2026-08-24T12:06:00.000Z');
  let randomCounter = 1;
  const store = new MemoryStore(rows);
  const adapter = {
    submitBatch: async () => ({ jobId: '1001' }),
    pollImport: async () => ({ state: 'pending' }),
    startReadback: async () => ({ jobId: '2001' }),
    pollReadback: async () => ({ state: 'pending' }),
    ...adapterOverrides,
  };
  const service = createAnalyticsSyncService({
    store, adapter, config: serviceConfig(configOverrides), now: () => clock, onReconciledScope,
    randomBytes: (size) => Buffer.alloc(size, randomCounter++),
  });
  return { store, adapter, service, advance: (milliseconds) => { clock += milliseconds; } };
}

test('a lost import window holds the original claim without starting another import', async () => {
  const h = harness([outboxRow()], { submitBatch: async (_type, _rows, check) => {
    h.advance(30000);
    assert.equal(check(), false);
    throw new AnalyticsSyncError('ANALYTICS_DISPATCH_EXPIRED', 'Expired before import.');
  } }, { leaseMs: 30000 });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_DISPATCH_EXPIRED');
  assert.equal(h.store.rows[0].PROVIDER_JOB_ID, null);
  assert.equal((await h.service.run()).state, 'Idle');
});

test('job dispatch uses the current batch lease including the later export worker', async () => {
  let importGuard;
  let exportGuard;
  const h = harness([outboxRow()], {
    submitBatch: async (_type, _rows, check) => {
      assert.equal(check(), true);
      importGuard = check;
      return { jobId: '1001' };
    },
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    startReadback: async (_type, _rows, check) => {
      exportGuard = check;
      assert.equal(check(), true);
      h.advance(30000);
      assert.equal(check(), false);
      throw new AnalyticsSyncError('ANALYTICS_DISPATCH_EXPIRED', 'Expired before export.');
    },
  }, { leaseMs: 30000 });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(30000);
  assert.equal(importGuard(), false);
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(exportGuard(), false);
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_DISPATCH_EXPIRED');
  assert.equal(h.store.rows[0].PROVIDER_JOB_ID, '1001');
  assert.equal((await h.service.run()).state, 'Idle');
});

test('a blocked outbox stops a new import before claiming and still allows an existing import to be polled', async () => {
  let submits = 0;
  const h = harness([outboxRow()], { submitBatch: async () => ({ jobId: String(1000 + ++submits) }) });
  const before = structuredClone(h.store.rows);
  const requireSchema = h.store.requireOutboxSchema;
  const reject = async () => { throw new AnalyticsSyncError('OUTBOX_SCHEMA_UNVERIFIED', 'Synthetic mismatch'); };
  h.store.requireOutboxSchema = reject;
  await assert.rejects(h.service.run(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  assert.deepEqual(h.store.rows, before);
  assert.equal(submits, 0);
  h.store.requireOutboxSchema = requireSchema;
  assert.equal((await h.service.run()).state, 'Submitted');
  h.store.requireOutboxSchema = reject;
  h.advance(60_000);
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(submits, 1);
});

test('a full blocked page can still poll an issued Job for a different client without importing new work', async () => {
  let polls = 0;
  let submissions = 0;
  const h = harness([outboxRow({ RECORD_KEY: key('f'), CALL_KEY: key('f') })], {
    submitBatch: async () => ({ jobId: String(1000 + ++submissions) }),
    pollImport: async () => { polls++; return { state: 'pending' }; },
  }, { maxBatchSize: 1 });
  assert.equal((await h.service.run()).state, 'Submitted');
  const pending = outboxRow({ CLIENT_KEY: key('7') }, '2');
  h.store.rows.push(structuredClone(pending));
  h.store.requireOutboxSchema = async () => {
    throw new AnalyticsSyncError('OUTBOX_SCHEMA_UNVERIFIED', 'Synthetic mismatch');
  };
  h.advance(60_000);
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(polls, 1);
  assert.equal(submissions, 1);
  assert.deepEqual(h.store.rows[1], pending);
  await assert.rejects(h.service.run(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  assert.equal(polls, 1);
});

test('a changed batch cannot turn a poll into a fresh import before claiming', async () => {
  let submissions = 0;
  const h = harness([outboxRow()], { submitBatch: async () => ({ jobId: String(1000 + ++submissions) }) });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(60_000);
  const before = structuredClone(h.store.rows);
  h.store.listBatch = async () => [{ ...before[0], PROVIDER_JOB_ID: null, PROVIDER_STATE: null }];
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.deepEqual(h.store.rows, before);
  assert.equal(submissions, 1);
});

test('recovery never starts another import if a provider Job disappears during a claim', async () => {
  let submissions = 0;
  const h = harness([outboxRow()], { submitBatch: async () => ({ jobId: String(1000 + ++submissions) }) });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(60_000);
  const claim = h.store.claim.bind(h.store);
  h.store.claim = async (...args) => ({ ...await claim(...args), PROVIDER_JOB_ID: null });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_BATCH_STATE_CONFLICT');
  assert.equal(submissions, 1);
});

test('a call batch reconciles, checkpoints, and materializes its deterministic daily metric', async () => {
  const initial = outboxRow();
  const expected = targetRow(parseOutboxRow(initial, 'development'));
  const h = harness([initial], {
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    pollReadback: async () => ({ state: 'complete', rows: [expected] }),
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'ReadbackSubmitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'CheckpointPending');
  assert.equal(h.store.rows[0].SYNC_STATUS, 'CheckpointPending');
  assert.equal(h.store.rows[0].PROVIDER_STATE, 'FullFactVerifiedV1');
  assert.equal(h.store.checkpoints.size, 0);
  const completion = await h.service.run();
  assert.equal(completion.state, 'Succeeded');
  assert.equal(completion.dailyMetricsEnsured, 1);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Succeeded');
  assert.equal(h.store.rows[0].READBACK_ROW_COUNT, 1);
  assert.equal(h.store.checkpoints.size, 1);
  const checkpoint = [...h.store.checkpoints.values()][0];
  assert.equal(checkpoint.ROW_SCHEMA_VERSION, 2);
  assert.equal(checkpoint.STATUS, 'Healthy');
  assert.equal(checkpoint.LAST_RECORD_KEY, expected.RECORD_KEY);
  const dailyRows = h.store.rows.filter((row) => row.RECORD_TYPE === 'daily_metric');
  assert.equal(dailyRows.length, 1);
  assert.equal(dailyRows[0].SYNC_STATUS, 'Pending');
  const daily = parseOutboxRow(dailyRows[0], 'development');
  assert.equal(daily.fact.TOTAL_CALLS_HANDLED, 1);
  assert.equal(daily.fact.QUALIFIED_OPPORTUNITIES, 1);
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(dailyRows[0].SYNC_STATUS, 'Submitted');
});

test('upgrades hold legacy and mixed checkpoint batches without replay or rollup', async (t) => {
  const verified = {
    SYNC_STATUS: 'CheckpointPending', BATCH_KEY: key('7'), PROVIDER_STATE: 'FullFactVerifiedV1',
    PROVIDER_JOB_ID: '1001', READBACK_JOB_ID: '2001', REJECTED_ROW_COUNT: 0,
    RECONCILED_AT: '2026-08-24T12:05:59.000Z', READBACK_WATERMARK: '2026-08-24T12:05:00.000Z',
  };
  const legacy = { PROVIDER_STATE: 'Reconciled' };
  const expired = { SYNC_STATUS: 'Claimed', LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z' };
  for (const [name, changes] of [
    ['legacy pending', [legacy]],
    ['legacy expired claim', [{ ...legacy, ...expired }]],
    ['missing marker and jobs', [{ PROVIDER_STATE: null, PROVIDER_JOB_ID: null, READBACK_JOB_ID: null }]],
    ['mixed marker versions', [{}, legacy]],
    ['partial readback transition', [{}, { SYNC_STATUS: 'Submitted', PROVIDER_STATE: 'ReadbackSubmitted',
      READBACK_ROW_COUNT: null, READBACK_WATERMARK: null, RECONCILED_AT: null }]],
    ['different readback jobs', [{}, { READBACK_JOB_ID: '2002' }]],
    ['wrong watermark', [{ READBACK_WATERMARK: '2026-08-24T12:04:59.000Z' }]],
    ['already settled sibling', [{}, { SYNC_STATUS: 'Succeeded', PROVIDER_STATE: 'Succeeded' }]],
  ]) {
    await t.test(name, async () => {
      const rows = changes.map((change, i) => {
        const identity = key(i ? 'e' : 'a');
        return outboxRow({ ...verified, RECORD_KEY: identity, CALL_KEY: identity,
          EXPECTED_ROW_COUNT: changes.length, ACCEPTED_ROW_COUNT: changes.length,
          READBACK_ROW_COUNT: changes.length, ...change }, String(i + 1));
      });
      const h = harness(rows);
      const calls = [];
      for (const method of Object.keys(h.adapter)) h.adapter[method] = async () => calls.push(method);
      for (const method of ['upsertCheckpoint', 'listRollupCalls', 'ensureOutbox']) {
        h.store[method] = async () => calls.push(method);
      }
      assert.equal((await h.service.run()).state, 'ReconciliationRequired');
      assert.equal((await h.service.run()).state, 'Idle');
      assert.deepEqual(calls, []);
      assert.equal(h.store.checkpoints.size, 0);
      assert.equal(h.store.rows.length, rows.length);
      for (const [i, row] of h.store.rows.entries()) {
        if (rows[i].SYNC_STATUS === 'Succeeded') assert.deepEqual(row, rows[i]);
        else {
          assert.equal(row.SYNC_STATUS, 'ReconciliationRequired');
          assert.equal(row.LAST_ERROR_CODE, 'ANALYTICS_FULL_READBACK_REQUIRED');
        }
      }
    });
  }
  await t.test('a fully verified expired claim resumes once', async () => {
    const h = harness([outboxRow({ ...verified, ...expired, EXPECTED_ROW_COUNT: 1,
      ACCEPTED_ROW_COUNT: 1, READBACK_ROW_COUNT: 1 })]);
    assert.equal((await h.service.run()).state, 'Succeeded');
    assert.equal(h.store.checkpoints.size, 1);
    assert.equal(h.store.rows.filter((row) => row.RECORD_TYPE === 'daily_metric').length, 1);
  });
});

test('an ambiguous submit is quarantined and never blindly replayed', async () => {
  let submissions = 0;
  const h = harness([outboxRow()], {
    submitBatch: async () => {
      submissions += 1;
      throw new AnalyticsSyncError('ANALYTICS_TIMEOUT', 'Synthetic ambiguous timeout.',
        { ambiguous: true });
    },
  });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].SYNC_STATUS, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].ATTEMPT_COUNT, 1);
  assert.equal((await h.service.run()).state, 'Idle');
  assert.equal(submissions, 1);
});

test('a lost export acknowledgment never creates another export or replays the import', async () => {
  let imports = 0, exports = 0;
  const h = harness([outboxRow()], {
    submitBatch: async () => { imports++; return { jobId: '1001' }; },
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    startReadback: async () => {
      exports++;
      throw new AnalyticsSyncError('ANALYTICS_TIMEOUT', 'Job may already exist.', { retryable: true });
    },
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_EXPORT_OUTCOME_UNKNOWN');
  assert.equal(h.store.rows[0].PROVIDER_JOB_ID, '1001');
  const restarted = harness(h.store.rows, h.adapter);
  restarted.advance(360000);
  assert.equal((await restarted.service.run()).state, 'Idle');
  assert.deepEqual([imports, exports], [1, 1]);
  assert.equal(restarted.store.checkpoints.size, 0);
});

test('a proven pre-export authorization failure keeps the original import poll budget', async () => {
  let attempts = 0;
  const h = harness([outboxRow()], {
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    startReadback: async () => {
      attempts++;
      throw new AnalyticsSyncError('ANALYTICS_EXPORT_NOT_DISPATCHED', 'Not sent.', { retryable: true });
    },
  }, { maxPollCount: 2 });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(h.store.rows[0].POLL_COUNT, 1);
  assert.equal(h.store.rows[0].PROVIDER_JOB_ID, '1001');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_POLL_EXHAUSTED');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'Idle');
  assert.equal(attempts, 2);
});

test('interrupted export claims and inconsistent siblings cannot restart a job', async () => {
  const started = { SYNC_STATUS: 'Claimed', LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z',
    PROVIDER_STATE: 'ReadbackStarting', PROVIDER_JOB_ID: '1001', BATCH_KEY: key('7'), REJECTED_ROW_COUNT: 0 };
  const saved = { SYNC_STATUS: 'Submitted', PROVIDER_STATE: 'ReadbackSubmitted', READBACK_JOB_ID: '2001' };
  for (const changes of [
    [{}],
    [{ SYNC_STATUS: 'Submitted' }],
    [{ PROVIDER_STATE: 'ReadbackPending' }],
    [{}, saved],
    [saved, { ...saved, READBACK_JOB_ID: '2002' }],
    [saved, { ...saved, PROVIDER_JOB_ID: '1002' }],
    [{ ...saved, ACCEPTED_ROW_COUNT: 2 }],
  ]) {
    const rows = changes.map((patch, i) => {
      const identity = key(i ? 'e' : 'a');
      return outboxRow({ ...started, RECORD_KEY: identity, CALL_KEY: identity,
        EXPECTED_ROW_COUNT: changes.length, ACCEPTED_ROW_COUNT: changes.length, ...patch }, String(i + 1));
    });
    const h = harness(rows);
    const calls = [];
    for (const method of Object.keys(h.adapter)) h.adapter[method] = async () => calls.push(method);
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows.every(row => row.LAST_ERROR_CODE === 'ANALYTICS_EXPORT_OUTCOME_UNKNOWN'), true);
    assert.deepEqual(calls, []);
    assert.equal(h.store.checkpoints.size, 0);
  }
});

test('an acknowledged export survives pending and transient polls without another submission', async () => {
  const row = outboxRow();
  const expected = targetRow(parseOutboxRow(row, 'development'));
  let exports = 0;
  const polls = [];
  const h = harness([row], {
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    startReadback: async () => { exports++; return { jobId: '2001' }; },
    pollReadback: async id => {
      polls.push(id);
      if (polls.length === 1) return { state: 'pending' };
      if (polls.length === 2) throw new AnalyticsSyncError('ANALYTICS_TIMEOUT', 'Poll failed.', { retryable: true });
      return { state: 'complete', rows: [expected] };
    },
  });
  for (const state of ['Submitted', 'ReadbackSubmitted', 'Submitted', 'Submitted', 'CheckpointPending', 'Succeeded']) {
    assert.equal((await h.service.run()).state, state);
    h.advance(30000);
  }
  assert.deepEqual(polls, ['2001', '2001', '2001']);
  assert.equal(exports, 1);
  assert.equal(h.store.checkpoints.size, 1);
});

test('definitive retryable submit errors use bounded durable backoff and a new batch claim', async () => {
  let submissions = 0;
  const h = harness([outboxRow()], {
    submitBatch: async () => {
      submissions += 1;
      if (submissions === 1) throw new AnalyticsSyncError(
        'CONNECTION_TIMEOUT', 'Synthetic pre-invocation timeout.', { retryable: true },
      );
      return { jobId: '1002' };
    },
  });
  assert.equal((await h.service.run()).state, 'RetryRequired');
  const firstAttemptAt = h.store.rows[0].NEXT_ATTEMPT_AT;
  assert.equal(h.store.rows[0].BATCH_KEY, null);
  assert.equal(h.store.rows[0].ATTEMPT_COUNT, 1);
  assert.equal((await h.service.run()).state, 'Idle');
  h.advance(60000);
  assert.equal(new Date(firstAttemptAt).getTime(), Date.parse('2026-08-24T12:07:00.000Z'));
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(h.store.rows[0].ATTEMPT_COUNT, 2);
  assert.equal(submissions, 2);
});

test('batches never cross a client, deployment, or rollup-grain partition', async () => {
  const first = outboxRow({}, '1');
  const second = outboxRow({
    RECORD_KEY: key('e'), CALL_KEY: key('e'), CLIENT_KEY: key('f'),
    DEPLOYMENT_KEY: key('0'), SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
  }, '2');
  const submittedSizes = [];
  const h = harness([first, second], {
    submitBatch: async (_recordType, rows) => {
      submittedSizes.push(rows.length);
      return { jobId: '1003' };
    },
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.deepEqual(submittedSizes, [1]);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Submitted');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'Pending');
});

test('provider corrections sharing one match identity are serialized', async () => {
  const original = outboxRow({}, '1');
  const correction = outboxRow({
    OUTCOME: 'existing_customer',
    SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
  }, '2');
  const submitted = [];
  const h = harness([original, correction], {
    submitBatch: async (_recordType, rows) => {
      submitted.push(rows.map((row) => row.PAYLOAD_HASH));
      return { jobId: '1007' };
    },
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].length, 1);
  assert.notEqual(original.OUTBOX_KEY, correction.OUTBOX_KEY);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Submitted');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'Pending');
});

test('same-watermark payload conflicts share one key and are quarantined before provider write', async () => {
  const original = outboxRow({}, '1');
  const conflict = outboxRow({ OUTCOME: 'spam' }, '2');
  assert.equal(original.OUTBOX_KEY, conflict.OUTBOX_KEY);
  assert.notEqual(original.PAYLOAD_HASH, conflict.PAYLOAD_HASH);
  let submissions = 0;
  const h = harness([original, conflict], {
    submitBatch: async () => { submissions += 1; return { jobId: '1009' }; },
  });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(submissions, 0);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'ReconciliationRequired');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'Pending');
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(submissions, 0);
  assert.equal(h.store.rows[1].SYNC_STATUS, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_OUTBOX_OWNERSHIP_CONFLICT');
  assert.equal(h.store.rows[1].LAST_ERROR_CODE, 'ANALYTICS_OUTBOX_OWNERSHIP_CONFLICT');
});

test('concurrent exact replays converge on one durable outbox row', async () => {
  const store = new MemoryStore();
  const { ROWID: _syntheticRowId, ...candidate } = outboxRow();
  const [first, second] = await Promise.all([
    store.ensureOutbox({ ...candidate }),
    store.ensureOutbox({ ...candidate }),
  ]);
  assert.equal(store.rows.length, 1);
  assert.equal(first.ROWID, second.ROWID);
  assert.equal(first.OUTBOX_KEY, candidate.OUTBOX_KEY);
  assert.equal(first.PAYLOAD_HASH, candidate.PAYLOAD_HASH);
});

test('a concurrent same-watermark conflicting payload loses before provider submission', async () => {
  const original = outboxRow({}, '1');
  const { ROWID: _syntheticRowId, ...conflict } = outboxRow({ OUTCOME: 'spam' }, '2');
  assert.equal(original.OUTBOX_KEY, conflict.OUTBOX_KEY);
  assert.notEqual(original.PAYLOAD_HASH, conflict.PAYLOAD_HASH);
  let providerWrites = 0;
  let h;
  h = harness([original], {
    submitBatch: async () => {
      await assert.rejects(() => h.store.ensureOutbox(conflict),
        /durable idempotency conflict/);
      providerWrites += 1;
      return { jobId: '1011' };
    },
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.equal(providerWrites, 1);
  assert.equal(h.store.rows.length, 1);
  assert.equal(h.store.rows[0].OUTBOX_KEY, original.OUTBOX_KEY);
  assert.equal(h.store.rows[0].PAYLOAD_HASH, original.PAYLOAD_HASH);
});

test('duplicate identical outbox keys block processing before provider submission', async () => {
  const first = outboxRow({}, '1');
  const duplicate = outboxRow({}, '2');
  let providerWrites = 0;
  const h = harness([first, duplicate], {
    submitBatch: async () => { providerWrites += 1; return { jobId: '1012' }; },
  });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(providerWrites, 0);
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_OUTBOX_OWNERSHIP_CONFLICT');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'Pending');
});

test('candidate selection stops at the first interleaved rollup grain', async () => {
  const first = outboxRow({}, '1');
  const middle = outboxRow({
    RECORD_KEY: key('e'), CALL_KEY: key('e'),
    STARTED_AT: '2026-08-25T12:00:00.000Z', ENDED_AT: '2026-08-25T12:03:00.000Z',
    SOURCE_MODIFIED_AT: '2026-08-25T12:05:00.000Z',
  }, '2');
  const last = outboxRow({
    RECORD_KEY: key('f'), CALL_KEY: key('f'),
    SOURCE_MODIFIED_AT: '2026-08-26T12:05:00.000Z',
  }, '3');
  const submitted = [];
  const h = harness([first, middle, last], {
    submitBatch: async (_recordType, rows) => {
      submitted.push(rows.map((row) => row.RECORD_KEY));
      return { jobId: '1010' };
    },
  });
  h.advance(3 * 24 * 60 * 60 * 1000);
  assert.equal((await h.service.run()).state, 'Submitted');
  assert.deepEqual(submitted, [[first.RECORD_KEY]]);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Submitted');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'Pending');
  assert.equal(h.store.rows[2].SYNC_STATUS, 'Pending');
});

test('a deferred middle watermark blocks provider submission and checkpoint advance', async () => {
  const first = outboxRow({}, '1');
  const deferred = outboxRow({
    RECORD_KEY: key('e'), CALL_KEY: key('e'),
    SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
    SYNC_STATUS: 'RetryRequired', NEXT_ATTEMPT_AT: '2026-08-24T13:00:00.000Z',
  }, '2');
  const last = outboxRow({
    RECORD_KEY: key('f'), CALL_KEY: key('f'),
    SOURCE_MODIFIED_AT: '2026-08-24T12:05:02.000Z',
  }, '3');
  let submissions = 0;
  const h = harness([first, deferred, last], {
    submitBatch: async () => { submissions += 1; return { jobId: '1008' }; },
  });
  const outcome = await h.service.run();
  assert.equal(outcome.state, 'OrderedWait');
  assert.equal(submissions, 0);
  assert.equal(h.store.checkpoints.size, 0);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Pending');
  assert.equal(h.store.rows[1].SYNC_STATUS, 'RetryRequired');
  assert.equal(h.store.rows[2].SYNC_STATUS, 'Pending');
});

test('a deferred same-timestamp call holds the daily rollup and draft until both calls reconcile', async () => {
  const first = outboxRow({}, '1');
  const second = outboxRow({ RECORD_KEY: key('e'), CALL_KEY: key('e'),
    NEXT_ATTEMPT_AT: '2026-08-24T13:00:00.000Z' }, '2');
  const calls = [first, second].map(row => targetRow(parseOutboxRow(row, 'development')));
  let wakeups = 0;
  const h = harness([first, second], {
    pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
    pollReadback: async () => ({ state: 'complete', rows: [calls.shift()] }),
  }, {}, async () => {
    wakeups++;
    return { status: 'awaiting_reconciled_evidence' };
  });
  async function runBatch() {
    assert.equal((await h.service.run()).state, 'Submitted');
    h.advance(30000);
    assert.equal((await h.service.run()).state, 'ReadbackSubmitted');
    h.advance(30000);
    assert.equal((await h.service.run()).state, 'CheckpointPending');
    return h.service.run();
  }
  assert.equal((await runBatch()).dailyMetricsEnsured, 0);
  assert.equal(h.store.rows[0].SYNC_STATUS, 'Succeeded');
  assert.equal(h.store.rows.length, 2);
  assert.equal(wakeups, 0);
  h.advance(3600000);
  assert.equal((await runBatch()).dailyMetricsEnsured, 1);
  assert.equal(h.store.rows.length, 3);
  assert.equal(wakeups, 1);
  const metric = parseOutboxRow(h.store.rows[2], 'development').fact;
  assert.equal(metric.TOTAL_CALLS_HANDLED, 2);
  assert.equal(metric.SOURCE_MODIFIED_AT, first.SOURCE_MODIFIED_AT);
});

test('an ambiguous or conflicting daily insert holds the verified batch beyond lease expiry', async () => {
  for (const code of ['OUTBOX_WRITE_AMBIGUOUS', 'DURABLE_IDEMPOTENCY_CONFLICT', 'DURABLE_OWNERSHIP_AMBIGUOUS']) {
    const initial = outboxRow();
    let submissions = 0;
    let attempts = 0;
    const h = harness([initial], {
      submitBatch: async () => { submissions++; return { jobId: '1001' }; },
      pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0 }),
      pollReadback: async () => ({ state: 'complete', rows: [targetRow(parseOutboxRow(initial, 'development'))] }),
    });
    h.store.ensureOutbox = async row => {
      assert.equal(row.RECORD_TYPE, 'daily_metric');
      attempts++;
      throw new AnalyticsSyncError(code, 'Synthetic unresolved daily row');
    };
    assert.equal((await h.service.run()).state, 'Submitted');
    h.advance(30000);
    assert.equal((await h.service.run()).state, 'ReadbackSubmitted');
    h.advance(30000);
    assert.equal((await h.service.run()).state, 'CheckpointPending');
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows[0].LAST_ERROR_CODE, code);
    assert.equal(h.store.rows[0].READBACK_ROW_COUNT, 1);
    h.advance(180000);
    assert.equal((await h.service.run()).state, 'Idle');
    assert.equal(attempts, 1);
    assert.equal(submissions, 1);
  }
});

test('daily metrics exclude newer source facts that have not reconciled', async () => {
  const current = outboxRow({}, '1');
  const future = outboxRow({
    RECORD_KEY: key('e'), CALL_KEY: key('e'),
    SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
    NEXT_ATTEMPT_AT: '2026-08-24T13:00:00.000Z',
  }, '2');
  const expected = targetRow(parseOutboxRow(current, 'development'));
  const h = harness([current, future], {
    pollImport: async () => ({
      state: 'complete', totalRows: 1, acceptedRows: 1, rejectedRows: 0,
    }),
    pollReadback: async () => ({ state: 'complete', rows: [expected] }),
  });
  assert.equal((await h.service.run()).state, 'Submitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'ReadbackSubmitted');
  h.advance(30000);
  assert.equal((await h.service.run()).state, 'CheckpointPending');
  assert.equal((await h.service.run()).state, 'Succeeded');
  const daily = h.store.rows.find((row) => row.RECORD_TYPE === 'daily_metric');
  assert.ok(daily);
  assert.equal(parseOutboxRow(daily, 'development').fact.TOTAL_CALLS_HANDLED, 1);
  assert.equal(h.store.rows.find((row) => row.ROWID === '2').SYNC_STATUS, 'Pending');
});

test('a crashed submitting claim enters reconciliation after lease expiry without a second submit', async () => {
  const row = outboxRow({
    SYNC_STATUS: 'Claimed', BATCH_KEY: key('8'), ATTEMPT_COUNT: 1, CLAIM_COUNT: 1,
    FENCE_VERSION: 1, LEASE_OWNER: '1'.repeat(32), [LEASE_PROOF_COLUMN]: key('9'),
    LEASE_EXPIRES_AT: '2026-08-24T12:05:59.000Z', PROVIDER_STATE: 'Submitting',
    UPDATED_AT: '2026-08-24T12:05:00.000Z',
  });
  let submissions = 0;
  const h = harness([row], { submitBatch: async () => { submissions += 1; } });
  assert.equal((await h.service.run()).state, 'ReconciliationRequired');
  assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_SUBMISSION_OUTCOME_UNKNOWN');
  assert.equal(submissions, 0);
});

test('import count mismatches, readback mismatches, and checkpoint gaps fail closed', async (t) => {
  await t.test('import count mismatch', async () => {
    const row = outboxRow({
      SYNC_STATUS: 'Submitted', BATCH_KEY: key('7'), PROVIDER_JOB_ID: '1004',
      PROVIDER_STATE: 'Submitted', EXPECTED_ROW_COUNT: 1,
    });
    const h = harness([row], {
      pollImport: async () => ({ state: 'complete', totalRows: 1, acceptedRows: 0, rejectedRows: 1 }),
    });
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_IMPORT_COUNT_MISMATCH');
  });

  await t.test('readback mismatch', async () => {
    const row = outboxRow({
      SYNC_STATUS: 'Submitted', BATCH_KEY: key('7'), PROVIDER_JOB_ID: '1005',
      READBACK_JOB_ID: '2005', PROVIDER_STATE: 'ReadbackSubmitted',
      EXPECTED_ROW_COUNT: 1, ACCEPTED_ROW_COUNT: 1, REJECTED_ROW_COUNT: 0,
    });
    const h = harness([row], {
      pollReadback: async () => ({ state: 'complete', rows: [] }),
    });
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_READBACK_MISMATCH');
  });

  await t.test('a stored field edit with the correct original hash cannot advance the checkpoint', async () => {
    const row = outboxRow({
      SYNC_STATUS: 'Submitted', BATCH_KEY: key('7'), PROVIDER_JOB_ID: '1005',
      READBACK_JOB_ID: '2005', PROVIDER_STATE: 'ReadbackSubmitted',
      EXPECTED_ROW_COUNT: 1, ACCEPTED_ROW_COUNT: 1, REJECTED_ROW_COUNT: 0,
    });
    const target = targetRow(parseOutboxRow(row, 'development'));
    const h = harness([row], {
      async pollReadback(jobId, type) {
        assert.equal(jobId, '2005');
        assert.equal(type, 'call');
        return { state: 'complete', rows: [{ ...target, OUTCOME: 'spam' }] };
      },
    });
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows[0].LAST_ERROR_CODE, 'ANALYTICS_READBACK_MISMATCH');
    assert.equal(h.store.checkpoints.size, 0);
    assert.equal(h.store.rows.length, 1);
  });

  await t.test('older unresolved checkpoint gap', async () => {
    const current = outboxRow({
      RECORD_KEY: key('e'), CALL_KEY: key('e'), SOURCE_MODIFIED_AT: '2026-08-24T12:05:01.000Z',
      SYNC_STATUS: 'Submitted', BATCH_KEY: key('7'), PROVIDER_JOB_ID: '1006',
      READBACK_JOB_ID: '2006', PROVIDER_STATE: 'ReadbackSubmitted',
      EXPECTED_ROW_COUNT: 1, ACCEPTED_ROW_COUNT: 1, REJECTED_ROW_COUNT: 0,
    }, '2');
    const expected = targetRow(parseOutboxRow(current, 'development'));
    const older = outboxRow({
      SYNC_STATUS: 'RetryRequired', NEXT_ATTEMPT_AT: '2026-08-24T13:00:00.000Z',
    }, '1');
    const h = harness([older, current], {
      pollReadback: async () => ({ state: 'complete', rows: [expected] }),
    });
    assert.equal((await h.service.run()).state, 'ReconciliationRequired');
    assert.equal(h.store.rows.find((row) => row.ROWID === '2').LAST_ERROR_CODE,
      'ANALYTICS_CHECKPOINT_GAP');
  });
});

test('fencing prevents a stale claimant from mutating a reclaimed row', async () => {
  const store = new MemoryStore([outboxRow()]);
  const original = (await store.listDue('development', '2026-08-24T12:06:00.000Z', 1))[0];
  const claimed = await store.claim(original, {
    batchKey: key('5'), leaseOwner: '1'.repeat(32), leaseToken: key('6'),
    nowIso: '2026-08-24T12:06:00.000Z', leaseExpiresIso: '2026-08-24T12:08:00.000Z',
  });
  const updated = await store.patchClaim(claimed,
    { PROVIDER_STATE: 'Submitting', UPDATED_AT: '2026-08-24T12:06:01.000Z' }, false);
  assert.ok(updated);
  assert.equal(await store.patchClaim(claimed,
    { PROVIDER_STATE: 'StaleWriter', UPDATED_AT: '2026-08-24T12:06:02.000Z' }, false), null);
});
