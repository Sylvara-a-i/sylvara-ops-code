'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { canonicalJson, sha256, deploymentFact, callFact, createOutboxRow } = require('../lib/analytics-outbox');
const { createRuntimeService, loadDeployment, resolverMetadata } = require('../lib/runtime-service');
const { queryClientReport } = require('../lib/reporting');
const { projectRawUsageEvidence } = require('../lib/raw-usage-evidence');
const { createCatalystStore } = require('../lib/catalyst-store');
const { contract } = require('../lib/service-area-tool');
const { runtimeFixture, authorizationRows, payloadInbound, eventPayload, NOW } = require('./runtime-fixture');
const { createAnalyticsClient } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/analytics-client');
const { TARGET_TABLE_NAMES } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/config');
const { parseOutboxRow, targetRow, readbackColumns } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/facts');
const { createAnalyticsSyncService } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/service');
const { MemoryStore, serviceConfig } = require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers');

const purpose = 'telnyx_free_test_development_v1';
const admission = generateKeyPairSync('ed25519');
const terminal = generateKeyPairSync('ed25519');
const id = value => sha256(String(value));

function signed(kind, facts, key) {
  return [{ facts, signature: sign(null, Buffer.from(purpose + '/' + kind + '\0' + canonicalJson(facts)),
    key.privateKey).toString('hex') }];
}

function setup({ historical = false, legacyId = false } = {}) {
  const { config, store, clock } = runtimeFixture();
  clock.value = NOW - 5000;
  const entries = new Map();
  const seals = new Map();
  function snapshot(index = 1, company = 'A') {
    const identity = company + index;
    if (!entries.has(identity)) {
      const current = rows('DEPLOYMENT_TABLE').find(row => row.CLIENT_ID === 'client_' + company);
      entries.set(identity, { consentedAt: clock.value - 1000, admittedAt: clock.value,
        handledCount: current.HANDLED_COUNT });
    }
    return entries.get(identity);
  }
  const rows = name => store.rows.get(config.tables[name]);
  const [deployment] = rows('DEPLOYMENT_TABLE');
  function candidate(index = 1, changes = {}) {
    const { company = 'A', pin, admitted, ended } = changes;
    const selected = rows('DEPLOYMENT_TABLE').find(row => row.CLIENT_ID === 'client_' + company);
    const binding = {
      purpose, projectId: config.projectId, sourceRevision: config.sourceRevision,
      clientId: selected.CLIENT_ID, deploymentId: selected.DEPLOYMENT_ID,
      configurationVersionId: selected.ACTIVE_CONFIGURATION_VERSION_ID, journeyId: 'journey_' + company.toLowerCase(),
      activationEventKey: selected.ACTIVATION_EVENT_KEY, routeEvidenceRef: id('route-' + company),
      accountRef: id('account'), assistantRef: id('assistant'), authorizationRef: id('authority'),
      noticeRef: id('notice'), ...pin,
    };
    const admissionRef = id('admission' + index);
    const entry = {
      scope: id(canonicalJson(binding)), admissionRef, sessionRef: id('session' + index),
      decision: 'after_hours_admitted', preConsentMedia: 'isolated', consent: 'full_notice_single_fresh_affirmative',
      legRef: id('leg' + index), consentRef: id('consent' + index),
      ...snapshot(index, company), ...admitted,
    };
    const connection = {
      admissionSeal: seals.get(company + index), admissionDigest: id(canonicalJson(entry)), sessionRef: entry.sessionRef, legRef: entry.legRef,
      conversationRef: id('conversation' + index), status: 'connected_ended', connectedAt: entry.admittedAt + 1000,
      conversationEndedAt: entry.admittedAt + 3000, disconnectedAt: entry.admittedAt + 4000, aiDurationMs: 1901, ...ended,
    };
    return { binding, admissionRef, admissionKey: admission.publicKey, terminalKey: terminal.publicKey,
      readAdmission: async () => signed('admission', entry, admission),
      readTerminal: async () => signed('terminal', connection, terminal), ...changes.sources };
  }
  if (!legacyId) {
    store.authorizationRows = rows('DEPLOYMENT_TABLE').flatMap((row, index) => {
      const version = rows('CONFIGURATION_VERSION_TABLE')[index];
      row.DEPLOYMENT_ID = 'telnyx_dev_v1_' + row.DEPLOYMENT_ID;
      version.DEPLOYMENT_ID = row.DEPLOYMENT_ID;
      version.CONFIGURATION_JSON = JSON.stringify({ ...JSON.parse(version.CONFIGURATION_JSON),
        deploymentId: row.DEPLOYMENT_ID });
      return authorizationRows(row, version, index === 0 ? 'A' : 'B', config.authorizationEventSecret);
    });
  }
  if (!historical) {
    const signers = [admission, terminal].map(key => sha256(key.publicKey.export({ format: 'der', type: 'spki' })));
    store.authorizationRows = rows('DEPLOYMENT_TABLE').flatMap((row, index) => {
      const company = index === 0 ? 'A' : 'B';
      const scope = id(canonicalJson(candidate(1, { company }).binding));
      const readback = 'readback_' + id(JSON.stringify([purpose, 'route', row.APPROVED_ROUTE_FINGERPRINT,
        scope, ...signers]));
      // Mirror the two controller mutations represented by authorizationRows.
      row.COUNT_VERSION = 2;
      return authorizationRows(row, rows('CONFIGURATION_VERSION_TABLE')[index], company,
        config.authorizationEventSecret, readback);
    });
  }
  entries.clear();
  const host = { config, store, now: () => clock.value };
  const reader = (i, changes) => createRuntimeService({ ...host, telnyxTerminal: candidate(i, changes) });
  async function admit(i = 1, changes) {
    const result = await reader(i, changes).admit();
    seals.set((changes?.company || 'A') + i, result.admissionSeal);
    return result;
  }
  async function run(i = 1, changes) {
    clock.value = Math.max(clock.value, snapshot(i, changes?.company).admittedAt + 5000);
    return reader(i, changes).settle();
  }
  async function connected(i, changes) {
    await admit(i, changes);
    return run(i, changes);
  }
  return { host, run, admit, connected, candidate, rows, clock, deployment, calls: rows('CANONICAL_CALL_TABLE'),
    receipts: rows('EVENT_RECEIPT_TABLE') };
}

// The external journals enumerate their own records. Do not build an expected
// inventory by scanning the same Catalyst rows the reader needs to verify.
function inventoryInput(f, indexes = [], terminalIndexes = indexes, company = 'A') {
  const { binding, admissionKey, terminalKey } = f.candidate(1, { company });
  const list = (kind, signer, refs) => async reference => {
    const entries = await Promise.all(refs.map(async index => {
      const candidate = f.candidate(index, { company });
      const [entry] = await (signer === admission ? candidate.readAdmission() : candidate.readTerminal());
      return entry.facts;
    }));
    const facts = { ...reference, observedAt: f.clock.value, status: 'closed_complete',
      count: entries.length, entriesDigest: id(JSON.stringify(entries.map(item => id(canonicalJson(item))))) };
    return [{ ...signed(kind, facts, signer)[0], entries }];
  };
  return { binding, admissionKey, terminalKey,
    readAdmissionInventory: list('admission_inventory', admission, indexes),
    readTerminalInventory: list('terminal_inventory', terminal, terminalIndexes) };
}

async function expire(f) {
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
}

const inventory = (f, input = inventoryInput(f)) => createRuntimeService({
  ...f.host, telnyxTerminal: input,
}).reconcileInventory();

// Use the actual Analytics metadata, export and stored-row verification
// against a synthetic transport. No outbox entry is persisted.
async function analyticsFixture(f, imported = null) {
  f.clock.value += 1000;
  const { store, config, now } = f.host;
  const deployment = await loadDeployment(store, f.deployment, config);
  function asStored(type, row) {
    return Object.fromEntries(readbackColumns(type).map(field => [field, row[field] ?? null]));
  }
  function project(type, fact) {
    const outbox = createOutboxRow(type, fact, new Date(now()).toISOString());
    return asStored(type, targetRow(parseOutboxRow(outbox, 'development')));
  }
  const data = imported ? Object.fromEntries(['deployment', 'call', 'final_test_result'].map(type =>
    [type, [...imported.get(type).values()].map(row => asStored(type, row))])) : {
    deployment: [project('deployment', deploymentFact(config, deployment, f.deployment))],
    call: f.calls.map(row => project('call', callFact(config, row, JSON.parse(row.CANONICAL_CALL_JSON)))),
    final_test_result: [],
  };
  const targets = Object.fromEntries(Object.keys(data).map((type, i) =>
    [type, { viewId: String(1000 + i), table: TARGET_TABLE_NAMES[type] }]));
  const provider = { apiBaseUrl: 'https://analytics.invalid', workspaceId: '5001', organizationId: '5101', targets };
  const reads = [];
  const client = createAnalyticsClient({ now,
    config: { ...config, provider, responseMaxBytes: 1048576, analyticsTimeoutMs: 2000 },
    readAuthorizationProvider: async () => 'synthetic',
    writeAuthorizationProvider: async () => assert.fail('No write authority'),
    fetchImpl: async (url, { method }) => {
      const type = Object.keys(targets).find(key => url.includes('/views/' + targets[key].viewId));
      const { viewId, table } = targets[type];
      assert.equal(method, 'GET');
      const query = new URL(url).searchParams.get('CONFIG');
      if (query) {
        reads.push(type);
        assert.doesNotMatch(JSON.parse(query).criteria, /RECORD_KEY|CALL_KEY/);
      }
      const body = query ? data[type] : { status: 'success', data: { views: {
        viewId, viewName: table, viewType: 'Table', workspaceId: provider.workspaceId, orgId: provider.organizationId,
      } } };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    },
  });
  return { data, reads, read: client.readCompleteScope };
}

const reportSources = (f, input, readCompleteScope) => createRuntimeService({
  ...f.host, telnyxTerminal: { ...input, readCompleteScope },
});

const preparation = (f, input, prepareForInventoryDigest) => createRuntimeService({
  ...f.host, telnyxTerminal: { ...input, prepareForInventoryDigest },
});

// Exercise the existing daily rollup, durable states and checkpoints. Only the
// remote job protocol and storage are replaced, and the tables start empty.
function syntheticSync(f, loseReply = false) {
  const store = new MemoryStore();
  const tables = new Map(['deployment', 'call', 'daily_metric', 'final_test_result'].map(type => [type, new Map()]));
  const jobs = new Map();
  const submissions = [];
  const job = rows => {
    const jobId = String(1000 + jobs.size);
    jobs.set(jobId, structuredClone(rows));
    return { jobId };
  };
  const adapter = {
    async submitBatch(type, rows) {
      submissions.push(type);
      for (const row of rows) tables.get(type).set(row.RECORD_KEY, structuredClone(row));
      if (loseReply && type === 'call') throw new Error('Synthetic lost import reply');
      return job(rows);
    },
    async pollImport(id) {
      const count = jobs.get(id).length;
      return { state: 'complete', totalRows: count, acceptedRows: count, rejectedRows: 0 };
    },
    async startReadback(type, rows) {
      return job(rows.map(row => tables.get(type).get(row.RECORD_KEY)));
    },
    async pollReadback(id) { return { state: 'complete', rows: jobs.get(id) }; },
  };
  async function sync(rows) {
    for (const row of rows) await store.ensureOutbox(row);
    const service = createAnalyticsSyncService({ store, adapter, now: f.host.now,
      config: serviceConfig({ sourceRevision: f.host.config.sourceRevision }) });
    for (let i = 0; i < 80; i += 1) {
      const result = await service.run();
      if (['Idle', 'ReconciliationRequired', 'TerminalFailure'].includes(result.state)) return result.state;
      f.clock.value += 30_000;
    }
    assert.fail('Analytics sync did not settle');
  }
  return { sync, tables, submissions, store };
}

test('Retell cannot claim a signed Telnyx deployment before or after its first admission', async () => {
  await assert.rejects(setup({ legacyId: true }).admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  for (const admitted of [false, true]) {
    const f = setup();
    if (admitted) await f.admit();
    const worker = createRuntimeService({ ...f.host, jobAdapter: {
      enqueueProcessEvent: async () => ({ jobId: 'synthetic' }),
    } });
    const inbound = await worker.resolveInbound(payloadInbound('A', f.clock.value), {
      signatureTimestamp: f.clock.value, requestFingerprint: id('synthetic-inbound'),
    });
    assert.deepEqual(inbound.response, { call_inbound: { reject: true } });
    const deployment = await loadDeployment(f.host.store, f.deployment, f.host.config);
    const metadata = resolverMetadata(f.host.config, deployment, 'corr_' + 'a'.repeat(32),
      new Date(f.clock.value).toISOString());
    for (const [index, binding] of [undefined, metadata].entries()) {
      const payload = eventPayload('call_ended', 'synthetic_' + index, binding);
      await worker.acceptEvent(payload, Buffer.from(JSON.stringify(payload)));
      await assert.rejects(worker.processEventReceipt(f.receipts.at(-1).EVENT_KEY),
        { code: 'CALL_OWNERSHIP_UNRESOLVED' });
    }
    await assert.rejects(worker.resolveServiceAreaForCall({ name: contract.name, args: {},
      call: { ...eventPayload('call_ended', 'synthetic_tool', metadata).call, start_timestamp: f.clock.value,
        call_type: 'phone_call', direction: 'inbound', call_status: 'ongoing' },
    }), { code: 'CALL_OWNERSHIP_UNRESOLVED' });
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
    if (!admitted) await f.admit();
    await f.run();
    assert.equal(f.deployment.HANDLED_COUNT, 1);
  }
});

test('direct reporting and expiry never project zero calls from orphaned Telnyx reservations', async () => {
  for (const removed of ['telnyx_session', 'telnyx_leg', 'telnyx_consent', 'telnyx_admission']) {
    const f = setup();
    await f.admit();
    f.receipts.splice(f.receipts.findIndex(row => row.RECEIPT_KIND === removed), 1);
    const id = f.deployment.DEPLOYMENT_ID;
    const worker = createRuntimeService(f.host);
    const report = () => queryClientReport(f.host.store, f.host.config, 'client_A', id, f.clock.value);
    await assert.rejects(report(), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
    await assert.rejects(worker.reconcileDeployment(id), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    await assert.rejects(report(), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
    assert.equal(f.rows('OPERATION_TABLE').length + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  }
});

test('a connected Telnyx hangup consumes one call without inventing intake, duration or dispatch', async () => {
  const f = setup();
  const service = createRuntimeService({ ...f.host, telnyxTerminal: f.candidate() });
  assert.deepEqual(Object.keys(service), ['admit', 'settle']);
  assert.equal(createRuntimeService(f.host).settle, undefined);
  assert.equal(createRuntimeService(f.host).admit, undefined);
  const admitted = await f.admit();
  assert.equal(admitted.status, 'AdmissionRecorded');
  assert.equal(admitted.duplicate, false);
  assert.match(admitted.admissionSeal, /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.admit(), { ...admitted, duplicate: true });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(await f.run(), { status: 'ConnectedIntakeHeld', duplicate: false });
  assert.deepEqual(await f.run(), { status: 'ConnectedIntakeHeld', duplicate: true });
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 6);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].PROCESSING_STATE, 'AwaitingAnalysis');
  const fact = JSON.parse(f.calls[0].CANONICAL_CALL_JSON);
  assert.equal(fact.provider, 'telnyx');
  assert.equal(fact.aiDurationMs, 1901);
  assert.equal(fact.connectedWindowMs, 2000);
  for (const key of ['durationMs', 'callbackNumber', 'value', 'callerName', 'transcript', 'sessionRef']) {
    assert.equal(Object.hasOwn(fact, key), false);
  }
  await f.connected(2, { ended: { aiDurationMs: null } });
  assert.equal(JSON.parse(f.calls[1].CANONICAL_CALL_JSON).aiDurationMs, null);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_OWNERSHIP_CONFLICT' });
  const usage = projectRawUsageEvidence({ rows: f.calls, complete: true, scope: {
    environment: 'development', clientId: fact.clientId, deploymentId: fact.deploymentId,
    configurationVersion: fact.configurationVersion, configurationVersionId: fact.configurationVersionId,
  } });
  assert.equal(usage.calls.length, 2);
  assert.ok(usage.calls.every(row => row.holds.includes('schema_unsupported') && row.durationMs === null));
  assert.equal(usage.billingAuthority, false);
  assert.equal(usage.billableMinutes, null);
  for (const table of ['NOTIFICATION_TABLE', 'ANALYTICS_OUTBOX_TABLE', 'OPERATION_TABLE']) {
    assert.equal(f.rows(table).length, 0);
  }
});

test('only two independent signed readbacks for one pinned Development admission are accepted', async () => {
  const f = setup();
  const make = options => createRuntimeService({ ...f.host, telnyxTerminal: f.candidate(), ...options });
  assert.throws(() => make({ config: { ...f.host.config, environment: 'production' } }));
  assert.throws(() => make({ mailAdapter: {} }));
  assert.throws(() => make({ telnyxTerminal: { ...f.candidate(), terminalKey: admission.publicKey } }));
  await assert.rejects(make().admit({ deploymentId: 'deployment_B' }));
  await assert.rejects(make().settle({ deploymentId: 'deployment_B' }));
  const altered = async () => {
    const response = await f.candidate().readTerminal();
    response[0].facts.aiDurationMs = 100;
    return response;
  };
  const other = generateKeyPairSync('ed25519');
  const resign = async () => signed('terminal', (await f.candidate().readTerminal())[0].facts, other);
  for (const changes of [
    { sources: { readTerminal: resign, terminalKey: other.publicKey } },
    { sources: { readAdmission: () => [] } },
    { sources: { readAdmission: () => f.candidate(2).readAdmission() } },
    { pin: { clientId: 'client_B' } }, { pin: { purpose: 'synthetic_demo_qa' } },
    { pin: { journeyId: 'journey_b' } }, { pin: { sourceRevision: 'b'.repeat(40) } },
    { pin: { routeEvidenceRef: id('other') } }, { pin: { accountRef: id('other') } },
    { admitted: { consentRef: null } }, { admitted: { consentedAt: NOW } },
    { admitted: { decision: 'refused' } }, { admitted: { consent: 'early_digit' } },
    { admitted: { preConsentMedia: 'shared' } },
    { admitted: { admittedAt: Date.parse(f.deployment.EXPIRES_AT) } },
    { admitted: { handledCount: 25 } }, { admitted: { handledCount: 1 } },
  ]) await assert.rejects(f.admit(1, changes), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 0);
  await f.admit();
  for (const changes of [
    { sources: { readTerminal: altered } }, { sources: { readTerminal: () => f.candidate(2).readTerminal() } },
    { sources: { readAdmission: () => [] } }, { admitted: { consentRef: id('changed') } },
    { ended: { admissionSeal: id('other') } }, { ended: { status: 'not_connected' } },
    { ended: { sessionRef: id('other') } }, { ended: { legRef: id('other') } },
    { ended: { disconnectedAt: NOW + 1 } }, { ended: { aiDurationMs: 2001 } },
    { ended: { aiDurationMs: '1901' } }, { ended: { transcript: 'unexpected' } },
  ]) await assert.rejects(async () => f.run(1, changes), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('reused session, admission or earlier customer evidence cannot change a settled count', async () => {
  const f = setup();
  await f.connected();
  const original = structuredClone(f.calls);
  await assert.rejects(f.admit(1, { company: 'B' }));
  await assert.rejects(f.run(1, { ended: { aiDurationMs: 1700 } }));
  await assert.rejects(f.admit(2, { admitted: { sessionRef: id('session1') } }));
  await assert.rejects(f.admit(1, { admitted: { sessionRef: id('new-session') } }));
  assert.deepEqual(f.calls, original);
  assert.equal(f.receipts.length, 6);
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 0]);
  await f.connected(2, { company: 'B' });
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 1]);
  f.calls[0].CANONICAL_CALL_JSON = JSON.stringify({ schemaVersion: 2 });
  await assert.rejects(f.admit(3));
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a lost count acknowledgment recovers from the same receipt without a second count or Retell retry', async () => {
  const f = setup();
  const mutate = f.host.store.mutate.bind(f.host.store);
  let lost = false;
  f.host.store.mutate = async (...args) => {
    const result = await mutate(...args);
    if (!lost && args[3] === 'COUNT_VERSION') {
      lost = true;
      throw new Error('lost response');
    }
    return result;
  };
  await f.admit();
  await assert.rejects(f.run(), /lost response/);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal((await f.run()).status, 'Processing');
  f.clock.value += 31_000;
  const worker = createRuntimeService(f.host);
  assert.equal((await worker.retryDueEvents()).examined, 0);
  assert.equal((await f.run()).status, 'ConnectedIntakeHeld');
  assert.equal(f.calls[0].HANDLED_RECORDED, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 6);
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('leg, consent and conversation ownership survive fresh sessions and simultaneous claimants', async () => {
  for (const shared of [
    { admitted: { legRef: id('leg1') } }, { admitted: { consentRef: id('consent1') } },
    { ended: { conversationRef: id('conversation1') } },
  ]) {
    const f = setup();
    const results = await Promise.allSettled([f.connected(1), f.connected(2, shared)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(f.deployment.HANDLED_COUNT, 1);
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.connected(3, { ...shared, company: 'B' }), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(f.rows('DEPLOYMENT_TABLE')[1].HANDLED_COUNT, 0);
  }
});

test('lost reservation replies require the exact owner and missing evidence cannot be recreated on replay', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].EVENT_TYPE?.endsWith('_owner') || args[2].EVENT_TYPE === 'admitted') throw new Error('lost confirmation');
    return result;
  };
  await f.connected();
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  f.receipts.splice(f.receipts.findIndex(row => row.RECEIPT_KIND === 'telnyx_consent'), 1);
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 5);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a partial reservation holds the report before canonical insertion or counting', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_consent') throw new Error('no durable owner');
    return insert(...args);
  };
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.host.store.insertUnique = insert;
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 2);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT + f.rows('OPERATION_TABLE').length, 0);
});

test('a stop during readback preserves earlier admissions and rejects admissions at the cutoff', async () => {
  for (const offset of [-5000, -4000]) {
    const f = setup();
    await f.admit();
    const stoppedAt = new Date(NOW + offset).toISOString();
    const sources = { readTerminal: async () => {
      Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested', STOPPED_AT: stoppedAt });
      return f.candidate().readTerminal();
    } };
    if (offset === -5000) {
      await assert.rejects(f.run(1, { sources }), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.receipts.length, 4);
      assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
    } else {
      await f.run(1, { sources });
      assert.equal(f.deployment.HANDLED_COUNT, 1);
    }
    await assert.rejects(f.admit(2));
    assert.equal(f.deployment.STOP_REASON, 'operator_requested');
    assert.equal(f.deployment.STOPPED_AT, stoppedAt);
  }
});

test('closed report history and existing Retell ownership never acquire new calls', async () => {
  const old = setup({ historical: true });
  await assert.rejects(old.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(old.receipts.length + old.calls.length + old.deployment.HANDLED_COUNT, 0);
  const f = setup();
  f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'inbound_resolution' });
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.receipts.pop();
  Object.assign(f.deployment, { TEST_STATUS: 'Completed', STOP_REASON: 'seven_day_limit_reached',
    STOPPED_AT: f.deployment.EXPIRES_AT, REPORT_RECONCILIATION_STATUS: 'Completed', REPORT_RECONCILIATION_VERSION: 1 });
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 1;
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length + f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('hangup cannot backfill admission or predate its final receipt, even with a valid earlier signature', async () => {
  const f = setup();
  let terminalReads = 0;
  await assert.rejects(f.run(1, { sources: { readTerminal() { terminalReads += 1; } } }),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(terminalReads + f.receipts.length + f.calls.length, 0);
  // A late decision cannot retroactively admit the already ended call.
  await f.admit();
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.deployment.HANDLED_COUNT, 0);

  const onTime = setup();
  await onTime.admit();
  await onTime.run(1, { ended: { connectedAt: NOW - 5000 }, sources: {
    async readTerminal(reference) {
      assert.equal(Object.hasOwn(reference, 'admissionSeal'), false);
      return onTime.candidate(1, { ended: { connectedAt: NOW - 5000 } }).readTerminal();
    },
  } });
  assert.equal(onTime.deployment.HANDLED_COUNT, 1);
});

test('a first delayed terminal survives the expiry scanner with no empty report or further admission', async () => {
  const f = setup();
  await f.admit();
  const worker = createRuntimeService(f.host);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(worker.reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(f.rows('OPERATION_TABLE').length + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  await assert.rejects(f.admit(2));
  await f.run();
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(f.deployment.STOPPED_AT, f.deployment.EXPIRES_AT);
});

test('a competing admission or changed signer cannot take over the first reservation', async () => {
  const f = setup();
  const results = await Promise.allSettled([f.admit(), f.admit()]);
  assert.equal(results.filter(r => r.status === 'fulfilled' && !r.value.duplicate).length, 1);
  assert.equal(f.receipts.length, 4);
  await f.run();
  await assert.rejects(f.admit(2, { admitted: { handledCount: 0 } }), { code: 'TELNYX_EVIDENCE_HELD' });
  const second = f.candidate(2);
  let reads = 0;
  await assert.rejects(f.admit(2, { sources: { readAdmission: () => {
    reads += 1;
    return reads === 1 ? second.readAdmission() : f.candidate(2, { admitted: { legRef: id('changed') } }).readAdmission();
  } } }), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_admission').length, 1);
  await assert.rejects(f.run(2));
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('stop or expiry during reservation leaves no usable admission or connection', async () => {
  for (const reason of ['stop', 'expiry']) {
    const f = setup();
    const insert = f.host.store.insertUnique.bind(f.host.store);
    f.host.store.insertUnique = async (...args) => {
      const result = await insert(...args);
      if (args[2].RECEIPT_KIND === 'telnyx_consent') {
        if (reason === 'expiry') f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
        else Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested',
          STOPPED_AT: new Date(++f.clock.value).toISOString() });
      }
      return result;
    };
    await assert.rejects(f.admit());
    assert.equal(f.receipts.length, 3);
    await assert.rejects(f.run());
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  }
});

test('missing, replaced, or mixed-source owner evidence cannot settle or become a new admission', async () => {
  for (const change of ['missing', 'replaced', 'timestamp', 'revision']) {
    const f = setup();
    await f.admit();
    const proof = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_admission');
    if (change === 'missing') f.receipts.splice(f.receipts.indexOf(proof), 1);
    if (change === 'replaced') f.receipts[0].ROWID = '999';
    if (change === 'timestamp') proof.PROCESSED_AT = new Date(f.clock.value - 1).toISOString();
    if (change === 'revision') f.receipts[1].SOURCE_REVISION = 'a'.repeat(40);
    const saved = structuredClone(f.receipts);
    await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
    await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.receipts, saved);
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  }
});

test('a conflicting source arriving during the terminal write holds the count and the report', async () => {
  const f = setup();
  await f.admit();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[0] === f.host.config.tables.CANONICAL_CALL_TABLE) {
      f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'provider_event', STATUS: 'Completed' });
    }
    return result;
  };
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.deployment.HANDLED_COUNT, 0);
  assert.equal(f.calls[0].HANDLED_RECORDED, false);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_OWNERSHIP_CONFLICT' });
});

test('the same counter closes at 25 or expiry and holds incomplete intake during terminal settlement', async () => {
  for (const expired of [false, true]) {
    const f = setup();
    // Exercise the real adapter's column and ordering allowlists with no SDK I/O.
    const local = f.host.store.queryBounded.bind(f.host.store);
    const checked = createCatalystStore({ datastore() { assert.fail(); },
      zcql: () => ({ executeZCQLQuery: async () => [] }) }, f.host.config);
    f.host.store.queryBounded = async (...args) => {
      await checked.queryBounded(...args);
      return local(...args);
    };
    for (let i = 1; i <= 24; i += 1) await f.connected(i);
    await Promise.all([f.admit(25), f.admit(26)]);
    const end = Date.parse(f.deployment.EXPIRES_AT);
    f.clock.value = end + (expired ? 1 : -1);
    await Promise.all([f.run(25), f.run(25), f.run(26)]);
    assert.equal(f.deployment.HANDLED_COUNT, 26);
    assert.equal(f.deployment.STOP_REASON, expired ? 'seven_day_limit_reached' : 'call_limit_reached');
    assert.equal(f.deployment.STOPPED_AT, new Date(expired ? end : end - 1).toISOString());
    assert.equal(f.receipts.length, 156);
    const refs = Array.from({ length: 26 }, (_, i) => i + 1);
    const result = await inventory(f, inventoryInput(f, refs, refs.toReversed()));
    assert.equal(result.connectedCalls, 26);
    assert.equal(result.inFlightOvershoot, 1);
    assert.equal(result.status, 'InventoryVerifiedReportHeld');
    const analytics = await analyticsFixture(f);
    const matched = await reportSources(f, inventoryInput(f, refs), analytics.read).reconcileReportSources();
    assert.equal(matched.inventoryDigest, result.inventoryDigest);
    assert.equal(matched.inFlightOvershoot, 1);
    await assert.rejects(f.admit(27));
    assert.equal(f.calls.length, 26);
    assert.equal((await f.run(26)).duplicate, true);
    const owner = f.receipts.at(-1);
    const fingerprint = owner.PAYLOAD_FINGERPRINT;
    owner.PAYLOAD_FINGERPRINT = id('wrong owner');
    await assert.rejects(f.run(26), { code: 'TELNYX_EVIDENCE_HELD' });
    owner.PAYLOAD_FINGERPRINT = fingerprint;
    f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'provider_event' });
    await assert.rejects(f.run(26), { code: 'TELNYX_EVIDENCE_HELD' });
    f.receipts.pop();
    const worker = createRuntimeService(f.host);
    await assert.rejects(worker.reconcileDeployment(f.deployment.DEPLOYMENT_ID),
      { code: 'REPORT_RECONCILIATION_REQUIRED' });
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
    assert.equal(f.rows('OPERATION_TABLE').length, 0);
  }
});

test('a true zero needs independent current signed empties and never closes a client report', async () => {
  const f = setup();
  const input = inventoryInput(f);
  const service = createRuntimeService({ ...f.host, telnyxTerminal: input });
  assert.deepEqual(Object.keys(service), ['reconcileInventory']);
  assert.equal(createRuntimeService(f.host).reconcileInventory, undefined);
  await assert.rejects(service.reconcileInventory(), { code: 'TELNYX_EVIDENCE_HELD' });
  await expire(f);
  const before = structuredClone(f.host.store.rows);
  const result = await service.reconcileInventory();
  assert.equal(result.status, 'InventoryVerifiedReportHeld');
  assert.equal(result.connectedCalls + result.inFlightOvershoot, 0);
  assert.match(result.inventoryDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await inventory(f), result);
  await assert.rejects(service.reconcileInventory({ stopReason: 'operator_requested' }));
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, f.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(f.host.store.rows, before);
});

test('an empty cache, stale challenge or unapproved signer cannot attest a closed journal', async () => {
  const f = setup();
  await expire(f);
  const input = inventoryInput(f);
  const other = generateKeyPairSync('ed25519');
  assert.throws(() => inventory(f, { ...input, readTerminalInventory: undefined }));
  assert.throws(() => inventory(f, { ...input, readTerminalInventory: input.readAdmissionInventory }));
  assert.throws(() => inventory(f, { ...input, ...f.candidate() }));
  assert.throws(() => createRuntimeService({ ...f.host, telnyxTerminal: input, mailAdapter: {} }));
  const cached = await input.readAdmissionInventory({
    scope: id(canonicalJson(input.binding)), challenge: id('previous'), stoppedAt: f.deployment.STOPPED_AT,
    stopReason: f.deployment.STOP_REASON,
  });
  const changed = (patch, signer = admission) => async ref => {
    const [{ facts, entries }] = await input.readAdmissionInventory(ref);
    return [{ ...signed('admission_inventory', { ...facts, ...patch }, signer)[0], entries }];
  };
  for (const reader of [
    () => [], () => [...cached, ...cached], () => cached, changed({}, terminal),
    changed({ scope: id('other deployment') }), changed({ status: 'partial' }), changed({ count: 1 }),
    changed({ entriesDigest: id('foreign') }), changed({ stoppedAt: null }), changed({ stopReason: 'other' }),
    changed({ observedAt: f.clock.value - 1 }), changed({ observedAt: f.clock.value + 1 }),
    changed({ unexpected: true }), () => { throw new Error('private vendor detail'); },
  ]) await assert.rejects(inventory(f, { ...input, readAdmissionInventory: reader }),
    { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(inventory(f, { ...input, terminalKey: other.publicKey }), { code: 'TELNYX_EVIDENCE_HELD' });
  const stalled = createRuntimeService({ ...f.host, config: { ...f.host.config, platformTimeoutMs: 10 },
    telnyxTerminal: { ...input, readTerminalInventory: () => new Promise(() => {}) } });
  await assert.rejects(stalled.reconcileInventory(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
});

test('unanswered and lost local admissions hold reconciliation until exact late settlement', async () => {
  const f = setup();
  await f.admit();
  await expire(f);
  await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  const original = f.receipts.splice(0);
  await assert.rejects(inventory(f, inventoryInput(f, [1], [])), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(inventory(f, inventoryInput(f, [], [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  f.receipts.push(...original);
  await f.run();
  const result = await inventory(f, inventoryInput(f, [1]));
  assert.equal(result.connectedCalls, 1);
  assert.equal(result.status, 'InventoryVerifiedReportHeld');
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.rows('NOTIFICATION_TABLE').length + f.rows('OPERATION_TABLE').length
    + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
});

test('an operator stop still needs exact completed rollback evidence before inventory review', async () => {
  const f = setup();
  Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested',
    STOPPED_AT: new Date(f.clock.value).toISOString(), GO_LIVE_APPROVAL_STATUS: 'Revoked',
    COUNT_VERSION: f.deployment.COUNT_VERSION + 1 });
  await assert.rejects(inventory(f), { code: 'REPORT_RECONCILIATION_REQUIRED' });
});

test('automatic completion requires the approved state and every post-activation counter advance', async () => {
  const f = setup();
  await expire(f);
  for (const approval of ['Revoked', 'Unapproved', 'Pending']) {
    f.deployment.GO_LIVE_APPROVAL_STATUS = approval;
    await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  f.deployment.GO_LIVE_APPROVAL_STATUS = 'Approved';
  for (const version of [0, 2]) {
    f.deployment.COUNT_VERSION = version;
    await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const counted = setup();
  await counted.connected(1);
  const beforeScan = counted.deployment.COUNT_VERSION;
  await expire(counted);
  assert.equal(counted.deployment.COUNT_VERSION, beforeScan + 1);
  assert.equal((await inventory(counted, inventoryInput(counted, [1]))).connectedCalls, 1);
  for (const version of [beforeScan - 1, beforeScan]) {
    counted.deployment.COUNT_VERSION = version;
    await assert.rejects(inventory(counted, inventoryInput(counted, [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const late = setup();
  await late.admit();
  late.clock.value = Date.parse(late.deployment.EXPIRES_AT);
  await late.run();
  assert.equal(late.deployment.COUNT_VERSION, beforeScan);
  assert.equal((await inventory(late, inventoryInput(late, [1]))).connectedCalls, 1);
});

test('the 25th append must explain the recorded cutoff even when a later admission settles first', async () => {
  const f = setup();
  for (let i = 1; i <= 23; i += 1) await f.connected(i);
  await f.admit(24);
  await f.admit(25);
  await f.run(25);
  f.clock.value += 1000;
  await f.run(24);
  const input = inventoryInput(f, Array.from({ length: 25 }, (_, i) => i + 1));
  const cutoff = f.deployment.STOPPED_AT;
  const keys = JSON.parse(f.deployment.COUNTED_CALL_KEYS_JSON);
  assert.equal(f.deployment.STOP_REASON, 'call_limit_reached');
  assert.equal((await inventory(f, input)).connectedCalls, 25);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  for (const offset of [-1, 1]) {
    f.deployment.STOPPED_AT = new Date(Date.parse(cutoff) + offset).toISOString();
    await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  f.deployment.STOP_REASON = 'seven_day_limit_reached';
  f.deployment.STOPPED_AT = f.deployment.EXPIRES_AT;
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  f.deployment.STOP_REASON = 'call_limit_reached';
  f.deployment.STOPPED_AT = cutoff;
  [keys[23], keys[24]] = [keys[24], keys[23]];
  f.deployment.COUNTED_CALL_KEYS_JSON = JSON.stringify(keys);
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('two independent inventories reconcile identities in any order and reject duplicate or foreign facts', async () => {
  const f = setup();
  await f.connected(1);
  await f.connected(2);
  await expire(f);
  const input = inventoryInput(f, [1, 2]);
  const before = structuredClone(f.host.store.rows);
  const result = await inventory(f, input);
  assert.equal(result.connectedCalls, 2);
  assert.deepEqual(await inventory(f, inventoryInput(f, [2, 1], [1, 2])), result);
  for (const bad of [
    inventoryInput(f, [1]), inventoryInput(f, [1, 1]), inventoryInput(f, [1, 2], [1, 1]),
    inventoryInput(f, [1, 2], []), inventoryInput(f, [1, 3]),
    { ...input, readAdmissionInventory: inventoryInput(f, [1, 2], [], 'B').readAdmissionInventory },
    { ...input, readTerminalInventory: async ref => {
      const signed = await input.readTerminalInventory(ref);
      signed[0].entries[1].aiDurationMs = null;
      return signed;
    } },
  ]) await assert.rejects(inventory(f, bad), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.host.store.rows, before);
});

test('readback requires each durable owner, unchanged canonical content and a stable closed window', async () => {
  for (const alter of [
    f => f.receipts.shift(),
    f => { f.receipts[0].ROWID = '999'; },
    f => { f.receipts[0].EVENT_KEY = id('foreign'); },
    f => { f.receipts.find(r => r.RECEIPT_KIND === 'telnyx_terminal').STATUS = 'Processing'; },
    f => { f.receipts.push({ ...f.receipts[0], ROWID: '998' }); },
    f => { f.calls[0].CANONICAL_CALL_JSON = f.calls[0].CANONICAL_CALL_JSON.replace('"aiDurationMs":1901', '"aiDurationMs":1900'); },
    f => { f.calls[0].CALL_VERSION += 1; },
    f => { f.calls[0].CALL_VERSION = '02'; },
    f => { f.calls[0].HANDLED_RECORDED = false; },
    f => { f.rows('NOTIFICATION_TABLE').push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID }); },
    f => { f.deployment.COUNTED_CALL_KEYS_JSON = JSON.stringify(['call_' + id('foreign')]); },
    f => { f.deployment.STOP_REASON = 'call_limit_reached'; },
    f => { f.deployment.STOPPED_AT = new Date(f.clock.value - 1).toISOString(); },
  ]) {
    const f = setup();
    await f.connected();
    await expire(f);
    alter(f);
    await assert.rejects(inventory(f, inventoryInput(f, [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const f = setup();
  await f.connected();
  await expire(f);
  const input = inventoryInput(f, [1]);
  await assert.rejects(inventory(f, { ...input, readAdmissionInventory: ref => {
    f.deployment.COUNT_VERSION += 1;
    return input.readAdmissionInventory(ref);
  } }), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('taking over a later receipt in the same tick preserves the call revision sequence', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const entry = args[2];
    if (entry.RECEIPT_KIND === 'telnyx_terminal') {
      await insert(args[0], args[1], { ...entry, RECEIVED_AT: new Date(++f.clock.value).toISOString() }, args[3]);
    }
    return insert(...args);
  };
  await f.connected(1);
  assert.equal(Date.parse(f.calls[0].UPDATED_AT), f.clock.value + 1);
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('matching Analytics copies cannot validate a call watermark outside its settlement window', async () => {
  const f = setup();
  await f.connected(1);
  await expire(f);
  const input = inventoryInput(f, [1]);
  const event = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_terminal');
  const [call] = f.calls;
  const processed = Date.parse(event.PROCESSED_AT);
  assert.equal(Date.parse(call.UPDATED_AT), processed + 1);
  assert.equal((await inventory(f, input)).connectedCalls, 1);
  for (const at of [call.ENDED_AT, event.RECEIVED_AT, new Date(processed + 2).toISOString()]) {
    call.UPDATED_AT = at;
    const analytics = await analyticsFixture(f);
    await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
    await assert.rejects(reportSources(f, input, analytics.read).reconcileReportSources(),
      { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(analytics.reads, []);
  }
});

test('a late count advances the deployment watermark past expiry even when the call ended earlier', async () => {
  const f = setup();
  await f.admit(1);
  await expire(f);
  f.clock.value += 5000;
  await f.run(1);
  const input = inventoryInput(f, [1]);
  const valid = await analyticsFixture(f);
  assert.equal((await reportSources(f, input, valid.read).reconcileReportSources()).connectedCalls, 1);
  f.deployment.UPDATED_AT = f.deployment.STOPPED_AT;
  const stale = await analyticsFixture(f);
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(reportSources(f, input, stale.read).reconcileReportSources(),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(stale.reads, []);
});

test('verified closed inventories match complete Analytics sources without projecting intake or CRM success', async () => {
  for (const refs of [[], [1, 2]]) {
    const f = setup();
    for (const ref of refs) await f.connected(ref);
    await expire(f);
    const input = inventoryInput(f, refs);
    const analytics = await analyticsFixture(f);
    const before = structuredClone(f.host.store.rows);
    const service = reportSources(f, input, analytics.read);
    assert.deepEqual(Object.keys(service), ['reconcileReportSources']);
    assert.equal(createRuntimeService(f.host).reconcileReportSources, undefined);
    await assert.rejects(service.reconcileReportSources({ rows: [] }), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(analytics.reads.length, 0);
    const result = await service.reconcileReportSources();
    assert.deepEqual(analytics.reads, ['deployment', 'call', 'final_test_result']);
    assert.deepEqual(result, { ...await inventory(f, input), status: 'AnalyticsSourcesMatchedReportHeld',
      reportSourceDigest: result.reportSourceDigest });
    assert.match(result.reportSourceDigest, /^[0-9a-f]{64}$/);
    assert.equal(result.connectedCalls, refs.length);
    for (const call of analytics.data.call) {
      assert.equal(call.OUTCOME, 'unresolved');
      for (const field of ['DURATION_MILLISECONDS', 'DURATION_SECONDS', 'OFFICE_FOLLOW_UP_REQUIRED',
        'NOTIFICATION_STATE', 'BOOKABLE_OPPORTUNITY', 'VALUE_MINOR_UNITS']) assert.equal(call[field], null);
    }
    analytics.data.call.reverse();
    assert.deepEqual(await service.reconcileReportSources(), result);
    assert.deepEqual(f.host.store.rows, before);
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  }
});

test('closed Telnyx calls reach Analytics through the existing outbox without releasing a report', async () => {
  for (const [size, late] of [[0, false], [25, false], [25, true], [26, false]]) {
    const f = setup();
    const refs = Array.from({ length: size }, (_, i) => i + 1);
    for (const i of refs.slice(0, 24)) await f.connected(i);
    for (const i of refs.slice(24)) await f.admit(i);
    if (late || !size) await expire(f);
    await Promise.all(refs.slice(24).map(i => f.run(i)));
    f.clock.value += 1000;
    const input = inventoryInput(f, refs);
    const before = structuredClone(f.host.store.rows);
    const proof = await inventory(f, input);
    const service = preparation(f, input, proof.inventoryDigest);
    assert.deepEqual(Object.keys(service), ['prepareReportSources']);
    const prepared = await service.prepareReportSources();
    assert.equal(prepared.status, 'AnalyticsSourcesPreparedReportHeld');
    assert.equal(prepared.connectedCalls, size);
    assert.equal(prepared.inFlightOvershoot, size > 25 ? 1 : 0);
    assert.ok(Object.isFrozen(prepared.candidates) && prepared.candidates.every(Object.isFrozen));
    assert.equal(prepared.candidates.length, size + 1);
    const batch = syntheticSync(f);
    assert.equal(await batch.sync(prepared.candidates), 'Idle');
    assert.ok(batch.store.rows.every(row => row.SYNC_STATUS === 'Succeeded'));
    assert.equal(batch.tables.get('final_test_result').size, 0);
    const reads = await analyticsFixture(f, batch.tables);
    assert.equal(reads.data.call.length, size);
    assert.equal(reads.data.deployment[0].HANDLED_COUNT, size);
    assert.equal(reads.data.deployment[0].STOP_REASON, late || !size ? 'seven_day_limit_reached' : 'call_limit_reached');
    assert.ok(reads.data.call.every(row => row.OUTCOME === 'unresolved'
      && row.NOTIFICATION_STATE === null && row.OFFICE_FOLLOW_UP_REQUIRED === null
      && row.BOOKABLE_OPPORTUNITY === null && row.DURATION_MILLISECONDS === null));
    if (size) {
      const [day] = batch.tables.get('daily_metric').values();
      assert.equal(day.UNRESOLVED_CALLS, size);
      assert.equal(day.TOTAL_CALLS_HANDLED, size);
    }
    const matched = await reportSources(f, input, reads.read).reconcileReportSources();
    assert.equal(matched.status, 'AnalyticsSourcesMatchedReportHeld');
    assert.equal(matched.inventoryDigest, proof.inventoryDigest);
    const submitted = batch.submissions.length;
    const repeated = await preparation(f, inventoryInput(f, refs.toReversed()),
      proof.inventoryDigest).prepareReportSources();
    assert.equal(await batch.sync(repeated.candidates), 'Idle');
    assert.equal(batch.submissions.length, submitted);
    assert.deepEqual(f.host.store.rows, before);
  }
});

test('an ambiguous Analytics import is held through fresh source preparation without a second submission', async () => {
  const f = setup();
  await f.connected();
  await expire(f);
  f.clock.value += 1000;
  const input = inventoryInput(f, [1]);
  const proof = await inventory(f, input);
  const service = preparation(f, input, proof.inventoryDigest);
  const batch = syntheticSync(f, true);
  assert.equal(await batch.sync((await service.prepareReportSources()).candidates), 'ReconciliationRequired');
  await batch.sync((await service.prepareReportSources()).candidates);
  assert.equal(batch.submissions.filter(type => type === 'call').length, 1);
  assert.equal(batch.store.rows.find(row => row.RECORD_TYPE === 'call').SYNC_STATUS, 'ReconciliationRequired');
  assert.equal(batch.tables.get('final_test_result').size, 0);
});

test('preparation requires the same signed closed inventory again and never accepts raw facts', async () => {
  const f = setup();
  await f.connected();
  const input = inventoryInput(f, [1]);
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const wrong = id('other cohort');
  assert.equal(createRuntimeService(f.host).prepareReportSources, undefined);
  assert.throws(() => preparation(f, input, null), held);
  assert.throws(() => preparation(f, { ...input, readCompleteScope: () => assert.fail() }, wrong), held);
  await assert.rejects(preparation(f, input, wrong).prepareReportSources(), held);
  await expire(f);
  const proof = await inventory(f, input);
  const before = structuredClone(f.host.store.rows);
  const service = preparation(f, input, proof.inventoryDigest);
  await assert.rejects(service.prepareReportSources({ rows: [] }), held);
  await assert.rejects(preparation(f, input, wrong).prepareReportSources(), held);
  await assert.rejects(preparation(f, inventoryInput(f), proof.inventoryDigest).prepareReportSources(), held);
  assert.deepEqual(f.host.store.rows, before);
  f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_terminal').STATUS = 'Processing';
  await assert.rejects(service.prepareReportSources(), held);
});

test('partial, stale, duplicate and self-consistent but foreign Analytics results never reconcile', async () => {
  const f = setup();
  await f.connected(1);
  await f.connected(2);
  await expire(f);
  const input = inventoryInput(f, [1, 2]);
  const { read } = await analyticsFixture(f);
  const before = structuredClone(f.host.store.rows);
  assert.throws(() => reportSources(f, input, null));
  assert.throws(() => reportSources(f, f.candidate(), read));
  assert.throws(() => reportSources(f, input, input.readTerminalInventory));
  for (const [target, edit] of [
    ['deployment', result => { result.rows.length = 0; }],
    ['deployment', result => { result.rows[0].HANDLED_COUNT = 1; }],
    ['call', result => { result.recordType = 'deployment'; }],
    ['call', result => { result.observedAt = new Date(f.clock.value - 1).toISOString(); }],
    ['call', result => { result.observedAt = new Date(f.clock.value + 1).toISOString(); }],
    ['call', result => { result.scope.CLIENT_KEY = id('other'); }],
    ['call', result => { result.scope.CONFIGURATION_VERSION = 'wrong'; }],
    ['call', result => { result.bindingVerified = false; }],
    ['call', result => { result.complete = false; }],
    ['call', result => { result.next = 'truncated'; }],
    ['call', result => { result.rows.pop(); }],
    ['call', result => { result.rows[1] = result.rows[0]; }],
    ['call', result => { result.rows[0].PAYLOAD_HASH = id('wrong'); }],
    ['call', result => {
      const fact = result.rows[0];
      delete fact.PAYLOAD_HASH;
      fact.OUTCOME = 'potential_job';
      fact.PAYLOAD_HASH = id(canonicalJson(fact));
    }],
    ['final_test_result', result => { result.rows.push({}); }],
    ['final_test_result', result => { result.complete = false; }],
  ]) {
    const service = reportSources(f, input, async (scope, type, options) => {
      const result = structuredClone(await read(scope, type, options));
      if (type === target) edit(result);
      return result;
    });
    await assert.rejects(service.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  assert.deepEqual(f.host.store.rows, before);
});

test('provider comparison cancels on timeout, rejects moving sources and requires fresh journals first', async () => {
  const f = setup();
  await f.connected();
  await expire(f);
  const input = inventoryInput(f, [1]);
  const analytics = await analyticsFixture(f);
  const missing = reportSources(f, inventoryInput(f), analytics.read);
  await assert.rejects(missing.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(analytics.reads, []);
  let aborted = false;
  const timed = reportSources({ ...f, host: { ...f.host, config: { ...f.host.config, platformTimeoutMs: 20 } } },
    input, (_scope, _type, { signal }) => new Promise(() => {
      signal.addEventListener('abort', () => { aborted = true; });
    }));
  await assert.rejects(timed.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(aborted, true);
  const failed = reportSources(f, input, () => { throw new Error('sensitive provider error'); });
  await assert.rejects(failed.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD',
    message: 'Telnyx evidence is unavailable or inconsistent.' });
  const expired = reportSources(f, input, async (...args) => {
    const result = await analytics.read(...args);
    f.clock.value += f.host.config.maxSignatureAgeMs + 1;
    return result;
  });
  await assert.rejects(expired.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(analytics.reads, ['deployment']);
  const changing = reportSources(f, input, async (...args) => {
    const result = await analytics.read(...args);
    if (args[1] === 'final_test_result') f.calls[0].UPDATED_AT = new Date(f.clock.value).toISOString();
    return result;
  });
  await assert.rejects(changing.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
});
