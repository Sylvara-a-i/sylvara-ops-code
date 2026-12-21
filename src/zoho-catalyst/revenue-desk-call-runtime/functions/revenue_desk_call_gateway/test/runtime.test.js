'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig: loadRuntimeConfig } = require('../lib/config');
const { RevenueDeskError } = require('../lib/errors');
const {
  createCatalystStore,
  MAX_CATALYST_TEXT_BYTES,
  MAX_CONDITIONAL_UPDATE_PREDICATES,
} = require('../lib/catalyst-store');
const { createRequestListener } = require('../lib/runtime-boundary');
const { createRuntimeService, loadDeployment, resolverMetadata } = require('../lib/runtime-service');
const { createWorkerJobHandler: createRuntimeWorkerJobHandler } = require('../lib/job-handler');
const { CatalystMailAdapter } = require('../lib/catalyst-mail');
const { OUTBOX_IMMUTABLE, canonicalJson, sha256 } = require('../lib/analytics-outbox');
const { queryClientReport, reportToCsv } = require('../lib/reporting');
const { callLookupKey } = require('../lib/security');
const { RETELL_CONVERSATION_VARIABLE_FIELDS } = require('../lib/contracts');
const { parseOutboxRow } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/facts');
const {
  SOURCE_REVISION, environment, payloadInbound, eventPayload,
  retryJobRequest, retryJobContext, invoke, runtimeFixture, authorizationRows,
} = require('./runtime-fixture');

const loadConfig = (env) => loadRuntimeConfig(env, { artifactSourceRevision: SOURCE_REVISION });
const testDispatcherFactory = (_app, config, store) => ({
  async dispatch(dealId, operationKey) {
    assert.match(operationKey, /^[a-f0-9]{64}$/);
    const operation = await store.unique(
      config.tables.OPERATION_TABLE, 'OPERATION_KEY', operationKey,
    );
    assert.equal(operation?.ACTION, 'sync_report_summary');
    assert.equal(String(operation?.CRM_DEAL_ID), dealId);
    await store.mutate(
      config.tables.OPERATION_TABLE, 'OPERATION_KEY', operation.OPERATION_KEY,
      'OPERATION_VERSION', (current) => current.STATUS === 'pending' ? {
        STATUS: 'completed', LAST_OUTCOME: 'report_summary_readback_confirmed',
        UPDATED_AT: new Date(Date.parse(current.UPDATED_AT) + 1).toISOString(),
      } : null,
    );
    return { status: 'Dispatched', duplicate: false };
  },
});
const createWorkerJobHandler = (options) => createRuntimeWorkerJobHandler({
  dispatcherFactory: testDispatcherFactory,
  ...options,
  artifactSourceRevision: SOURCE_REVISION,
});

function downgradeCanonicalCallToV1(call) {
  const legacy = JSON.parse(call.CANONICAL_CALL_JSON);
  legacy.schemaVersion = 1;
  delete legacy.durationMs;
  delete legacy.bookableOpportunity;
  delete legacy.officeFollowUpRequired;
  delete legacy.workflowFailureCode;
  delete legacy.workflowFailureText;
  if (legacy.value) delete legacy.value.source;
  call.CANONICAL_CALL_JSON = JSON.stringify(legacy);
}

async function reconciledTerminalAnalyticsFixture() {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  const service = createRuntimeService({
    store: fixture.store, mailAdapter: {}, config: fixture.config,
    now: () => fixture.clock.value,
  });
  const first = await service.reconcileDueDeployments(25);
  assert.equal(first.results[0].status, 'AwaitingCrmReportReadback');
  const operation = fixture.store.rows.get('CRMBillingOperations')[0];
  await fixture.store.mutate('CRMBillingOperations', 'OPERATION_KEY', operation.OPERATION_KEY,
    'OPERATION_VERSION', () => ({
      STATUS: 'completed', LAST_OUTCOME: 'report_summary_readback_confirmed',
    }));
  await service.reconcileDeployment('deployment_A');
  const finalRow = fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.RECORD_TYPE === 'final_test_result');
  assert.ok(finalRow);
  return { fixture, service, finalRow };
}

test('private report pairs read exactly one current decision and activation in Development', async () => {
  const config = loadConfig(environment());
  const deployment = 'telnyx_dev_v1_synthetic';
  const decision = 'approval_' + 'a'.repeat(64);
  const activation = 'activation_' + 'b'.repeat(64);
  const statements = [];
  let response;
  const app = { datastore: assert.fail, zcql: () => ({ async executeZCQLQuery(sql) {
    statements.push(sql);
    return response;
  } }) };
  const row = { RECEIPT_KIND: 'authorization_event', DEPLOYMENT_ID: deployment, STATUS: 'Completed',
    SOURCE_ENVIRONMENT: 'development', SOURCE_REVISION };
  const original = { ...row, ROWID: '1', EVENT_KEY: decision, EVENT_TYPE: 'approve' };
  const active = { ...row, ROWID: '2', EVENT_KEY: activation, EVENT_TYPE: 'activate' };
  const read = createCatalystStore(app, config).queryTelnyxReportAuthorizationPair;
  for (const change of [{ environment: 'production' }, { mailMode: 'send' }]) {
    assert.equal(createCatalystStore(app, { ...config, ...change }).queryTelnyxReportAuthorizationPair, undefined);
  }
  for (const args of [['other', decision, activation], [deployment, activation, decision],
    [deployment, decision, activation + "'"], [deployment, decision, decision],
    [deployment, decision, activation, 'extra']]) {
    await assert.rejects(read(...args), { code: 'INVALID_DATASTORE_QUERY' });
  }
  assert.deepEqual(statements, []);
  for (const first of [original, { ...original, EVENT_TYPE: 'revoke', EVENT_KEY: 'approval_' + 'c'.repeat(64) }]) {
    response = [active, first].map(item => ({ RevenueDeskEventReceipts: item }));
    assert.deepEqual(await read(deployment, first.EVENT_KEY, activation), [first, active]);
    assert.equal(statements.at(-1), "SELECT * FROM RevenueDeskEventReceipts WHERE EVENT_KEY = '"
      + first.EVENT_KEY + "' OR EVENT_KEY = '" + activation + "' LIMIT 3");
  }
  assert.equal(statements.length, 2);
  for (response of [[], [original], [active, active], [active, original, original],
    ...[{ ROWID: '1' }, { ROWID: null }, { ROWID: '0' }, { EVENT_TYPE: 'approve' },
      { DEPLOYMENT_ID: deployment + '_other' }, { EVENT_KEY: decision }, { SOURCE_ENVIRONMENT: 'production' },
      { SOURCE_REVISION: 'a'.repeat(40) }, { STATUS: 'Prepared' }, { RECEIPT_KIND: 'control_claim' }]
      .map(change => [original, { ...active, ...change }])]) {
    const before = statements.length;
    await assert.rejects(read(deployment, decision, activation), { code: 'CATALYST_RESPONSE_INVALID' });
    assert.equal(statements.length, before + 1);
  }
});

test('integration: Catalyst adapter uses allowlisted ZCQL and unique insert readback', async () => {
  const config = loadConfig(environment());
  const statements = [];
  const rows = [];
  const app = {
    datastore() { return { table() { return { async insertRow(row) {
      // Catalyst may deserialize a Data Store BigInt as a string on readback.
      rows.push({ ...row, BINDING_VERSION: String(row.BINDING_VERSION), ROWID: '101' });
      return rows.at(-1);
    } }; } }; },
    zcql() { return { async executeZCQLQuery(statement) {
      statements.push(statement);
      if (statement.includes(' ORDER BY ')) return [];
      if (statement.includes(' WHERE ROW_SCHEMA_VERSION = 2 AND RECORD_TYPE = ')) return [];
      const match = /WHERE ([A-Z_]+) = (?:'([^']+)'|([0-9]+))$/.exec(statement);
      const expected = match[2] ?? match[3];
      return rows.filter((row) => String(row[match[1]]) === expected)
        .map((row) => ({ RevenueDeskCalls: row }));
    } }; },
  };
  const store = createCatalystStore(app, config);
  const call = { CALL_KEY: `call_${'a'.repeat(64)}`, CALL_VERSION: 1, BINDING_VERSION: 1 };
  const result = await store.insertUnique('RevenueDeskCalls', 'CALL_KEY', call,
    ['CALL_KEY', 'BINDING_VERSION']);
  assert.equal(result.inserted, true);
  assert.equal(result.row.CALL_KEY, call.CALL_KEY);
  assert.match(statements.at(-1), /^SELECT \* FROM RevenueDeskCalls WHERE CALL_KEY = /);
  await store.query('RevenueDeskCalls', 'ROWID', '101');
  assert.match(statements.at(-1), /WHERE ROWID = 101$/);
  await store.queryBounded('CRMBillingOperations', 'STATUS', 'pending', 'CREATED_AT', 25,
    { ACTION: 'sync_report_summary' });
  assert.equal(statements.at(-1), "SELECT * FROM CRMBillingOperations WHERE STATUS = 'pending' AND ACTION = 'sync_report_summary' ORDER BY CREATED_AT ASC, ROWID ASC LIMIT 25");
  await store.queryBounded('RevenueDeskEventReceipts', 'STATUS', 'RetryRequired',
    'NEXT_ATTEMPT_AT', 25, { RECEIPT_KIND: 'provider_event' });
  assert.equal(statements.at(-1), "SELECT * FROM RevenueDeskEventReceipts WHERE STATUS = 'RetryRequired' AND RECEIPT_KIND = 'provider_event' ORDER BY NEXT_ATTEMPT_AT ASC, ROWID ASC LIMIT 25");
  const identity = {
    RECORD_TYPE: 'final_test_result', ENVIRONMENT: 'development',
    CLIENT_KEY: 'a'.repeat(64), DEPLOYMENT_KEY: 'b'.repeat(64),
    RECORD_KEY: 'b'.repeat(64), SOURCE_MODIFIED_AT: '2026-08-27T12:00:00.000Z',
  };
  assert.equal(await store.uniqueOutboxProviderIdentity('AnalyticsSyncOutbox', identity), null);
  assert.equal(statements.at(-1), "SELECT * FROM AnalyticsSyncOutbox WHERE ROW_SCHEMA_VERSION = 2 AND RECORD_TYPE = 'final_test_result' AND ENVIRONMENT = 'development' AND CLIENT_KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' AND DEPLOYMENT_KEY = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' AND RECORD_KEY = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' AND SOURCE_MODIFIED_AT = '2026-08-27T12:00:00.000Z' LIMIT 2");
  await assert.rejects(store.queryBounded(
    'CRMBillingOperations', 'STATUS', 'pending', 'NOT_ALLOWED_AT', 25,
  ), { code: 'INVALID_DATASTORE_QUERY' });
  await assert.rejects(
    store.queryBounded('CRMBillingOperations', 'STATUS', 'pending', 'CREATED_AT', 101),
    { code: 'INVALID_DATASTORE_QUERY' },
  );
  await assert.rejects(store.query('NotAllowed', 'CALL_KEY', call.CALL_KEY), { code: 'INVALID_DATASTORE_QUERY' });
});

test('integration: Catalyst adapter rejects text beyond the provider 10,000-byte boundary', async () => {
  const config = loadConfig(environment());
  const inserted = [];
  const app = {
    datastore() { return { table() { return { async insertRow(row) {
      inserted.push(row);
      return row;
    } }; } }; },
    zcql() { return { async executeZCQLQuery() { return []; } }; },
  };
  const store = createCatalystStore(app, config);
  await store.insert('RevenueDeskEventReceipts', {
    EVENT_DATA_JSON: 'x'.repeat(MAX_CATALYST_TEXT_BYTES),
  });
  await assert.rejects(store.insert('RevenueDeskEventReceipts', {
    EVENT_DATA_JSON: 'x'.repeat(MAX_CATALYST_TEXT_BYTES + 1),
  }), { code: 'INVALID_DATASTORE_ROW' });
  assert.equal(inserted.length, 1);
});

test('integration: Catalyst conditional updates reserve ROWID within the five-condition limit', async () => {
  const config = loadConfig(environment());
  const statements = [];
  const app = {
    datastore() { return { table() { return { async insertRow(row) { return row; } }; } }; },
    zcql() { return { async executeZCQLQuery(statement) {
      statements.push(statement);
      if (statement.startsWith('UPDATE ')) return [];
      return [{ RevenueDeskDeployments: { ROWID: '101' } }];
    } }; },
  };
  const store = createCatalystStore(app, config);
  const expected = {
    COUNT_VERSION: 2,
    REPORT_RECONCILIATION_VERSION: 1,
    TEST_STATUS: 'Ready for Approval',
    GO_LIVE_APPROVAL_STATUS: 'Pending Internal Approval',
  };
  assert.equal(Object.keys(expected).length, MAX_CONDITIONAL_UPDATE_PREDICATES);
  await store.conditionalUpdate('RevenueDeskDeployments', '101', {
    TEST_STATUS: 'Scheduled',
  }, expected);
  assert.equal(statements[0], "UPDATE RevenueDeskDeployments SET TEST_STATUS = 'Scheduled' WHERE ROWID = 101 AND COUNT_VERSION = 2 AND GO_LIVE_APPROVAL_STATUS = 'Pending Internal Approval' AND REPORT_RECONCILIATION_VERSION = 1 AND TEST_STATUS = 'Ready for Approval'");

  const statementCount = statements.length;
  await assert.rejects(store.conditionalUpdate('RevenueDeskDeployments', '101', {
    TEST_STATUS: 'Scheduled',
  }, { ...expected, SOURCE_ENVIRONMENT: 'development' }), {
    code: 'INVALID_DATASTORE_QUERY',
  });
  assert.equal(statements.length, statementCount);
});

test('integration: ambiguous deployment IDs fail closed without database uniqueness', async () => {
  const config = loadConfig(environment());
  const app = {
    datastore() { return { table() { return { async insertRow() { throw new Error('not used'); } }; } }; },
    zcql() { return { async executeZCQLQuery() {
      return [
        { RevenueDeskDeployments: { ROWID: '101', DEPLOYMENT_ID: 'deployment_A' } },
        { RevenueDeskDeployments: { ROWID: '102', DEPLOYMENT_ID: 'deployment_A' } },
      ];
    } }; },
  };
  const store = createCatalystStore(app, config);
  await assert.rejects(
    store.unique('RevenueDeskDeployments', 'DEPLOYMENT_ID', 'deployment_A'),
    { code: 'AMBIGUOUS_DURABLE_OWNERSHIP' },
  );
});

test('integration: Catalyst optimistic mutation does not mistake a competing write for its own', async () => {
  const config = loadConfig(environment());
  const row = {
    ROWID: '101', DEPLOYMENT_ID: 'deployment_A', COUNT_VERSION: 0,
    HANDLED_COUNT: 0, COUNTED_CALL_KEYS_JSON: '[]',
  };
  let updateCount = 0;
  const app = {
    datastore() { return { table() { return { async insertRow() { throw new Error('not used'); } }; } }; },
    zcql() { return { async executeZCQLQuery(statement) {
      if (statement.startsWith('SELECT ')) return [{ RevenueDeskDeployments: { ...row } }];
      updateCount += 1;
      if (updateCount === 1) {
        Object.assign(row, {
          COUNT_VERSION: 1, HANDLED_COUNT: 1, COUNTED_CALL_KEYS_JSON: '["call_A"]',
        });
      } else {
        Object.assign(row, {
          COUNT_VERSION: 2, HANDLED_COUNT: 2, COUNTED_CALL_KEYS_JSON: '["call_A","call_B"]',
        });
      }
      return [];
    } }; },
  };
  const store = createCatalystStore(app, config);
  const result = await store.mutate('RevenueDeskDeployments', 'DEPLOYMENT_ID', 'deployment_A',
    'COUNT_VERSION', (current) => {
      const keys = [...JSON.parse(current.COUNTED_CALL_KEYS_JSON), 'call_B'];
      return { HANDLED_COUNT: keys.length, COUNTED_CALL_KEYS_JSON: JSON.stringify(keys) };
    });
  assert.equal(updateCount, 2);
  assert.equal(result.HANDLED_COUNT, 2);
  assert.deepEqual(JSON.parse(result.COUNTED_CALL_KEYS_JSON), ['call_A', 'call_B']);
});

test('integration: Advanced I/O resolver isolates two clients and rejects unknown configuration', async () => {
  const fixture = runtimeFixture();
  const resolvedA = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const resolvedB = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('B'), env: fixture.env });
  assert.equal(resolvedA.body.call_inbound.dynamic_variables.company_name, 'Synthetic Plumbing A');
  assert.equal(resolvedB.body.call_inbound.dynamic_variables.company_name, 'Synthetic Plumbing B');
  assert.equal(resolvedA.body.call_inbound.metadata.client_id, 'client_A');
  assert.equal(resolvedB.body.call_inbound.metadata.client_id, 'client_B');
  assert.deepEqual(Object.keys(resolvedA.body.call_inbound.dynamic_variables).sort(),
    [...RETELL_CONVERSATION_VARIABLE_FIELDS].sort());
  for (const internalField of [
    'configuration_version_id', 'number_binding_id', 'number_binding_version',
    'correlation_id', 'resolved_at', 'ownership_token',
  ]) {
    assert.equal(Object.hasOwn(resolvedA.body.call_inbound.dynamic_variables, internalField), false);
    assert.equal(Object.hasOwn(resolvedA.body.call_inbound.metadata, internalField), true);
  }
  const unknown = payloadInbound('A');
  unknown.call_inbound.to_number = '+15559999999';
  const rejected = await invoke(fixture.listener, { url: '/retell/inbound', payload: unknown, env: fixture.env });
  assert.deepEqual(rejected.body, { call_inbound: { reject: true } });
  assert.doesNotMatch(JSON.stringify(rejected.body), /client_[AB]|Synthetic Plumbing/);
});

test('integration: documented inbound call ID preserves signed routing and bounded replay effects', async () => {
  const fixture = runtimeFixture();
  const payload = payloadInbound('A');
  payload.call_inbound.call_id = 'call_synthetic_preallocated';
  const request = { url: '/retell/inbound', payload, env: fixture.env };
  const rejected = await invoke(fixture.listener, { ...request,
    headers: { 'x-retell-signature': null } });
  // Header validation rejects absence before signature verification runs.
  assert.equal(rejected.status, 400);
  const receipts = () => fixture.store.rows.get('RevenueDeskEventReceipts')
    .filter((row) => row.RECEIPT_KIND === 'inbound_resolution');
  assert.equal(receipts().length, 0);
  const first = await invoke(fixture.listener, request);
  const replay = await invoke(fixture.listener, request);
  assert.equal(first.status, 200);
  assert.equal(first.body.call_inbound.metadata.client_id, 'client_A');
  assert.deepEqual(replay.body, first.body);
  assert.equal(receipts().length, 1);
  assert.doesNotMatch(JSON.stringify([first.body, receipts(), fixture.logs]), /call_synthetic_preallocated/);
  assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.jobQueue.length, 0);
});

test('integration: malformed inbound call ID and unrelated fields still fail closed', async () => {
  for (const fields of [{ call_id: 'bad/id' }, { call_id: 'call_test', unknown_field: true }]) {
    const fixture = runtimeFixture();
    const payload = payloadInbound('A');
    Object.assign(payload.call_inbound, fields);
    const result = await invoke(fixture.listener, {
      url: '/retell/inbound', payload, env: fixture.env,
    });
    assert.deepEqual(result.body, { call_inbound: { reject: true } });
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
    assert.equal(fixture.jobQueue.length, 0);
  }
});

test('integration: a mismatched legacy body timestamp fails closed under the current signed contract', async () => {
  const fixture = runtimeFixture();
  const payload = payloadInbound('A', fixture.clock.value
    + fixture.config.maxSignatureAgeMs + 1);
  const rejected = await invoke(fixture.listener, {
    url: '/retell/inbound', payload, env: fixture.env,
    signatureTimestamp: fixture.clock.value,
  });
  assert.equal(rejected.status, 200);
  assert.deepEqual(rejected.body, { call_inbound: { reject: true } });
  assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
});

test('integration: resolver fails closed on an oversized encrypted configuration snapshot', async () => {
  const fixture = runtimeFixture();
  const version = fixture.store.rows.get('RevenueDeskConfigurationVersions')[0];
  const currentBytes = Buffer.byteLength(version.CONFIGURATION_JSON, 'utf8');
  version.CONFIGURATION_JSON += ' '.repeat(MAX_CATALYST_TEXT_BYTES - currentBytes + 1);
  const result = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  assert.deepEqual(result.body, { call_inbound: { reject: true } });
  assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
});

test('integration: ended/analyzed convergence counts once, records one dry-run notification, and replays safely', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const ended = eventPayload('call_ended', 'runtime_call_A', metadata, 'A');
  const analyzed = eventPayload('call_analyzed', 'runtime_call_A', metadata, 'A');
  assert.equal((await invoke(fixture.listener, { url: '/retell/events', payload: ended, env: fixture.env })).status, 200);
  assert.equal((await invoke(fixture.listener, { url: '/retell/events', payload: analyzed, env: fixture.env })).status, 200);
  const replay = await invoke(fixture.listener, { url: '/retell/events', payload: analyzed, env: fixture.env });
  assert.equal(replay.body.duplicate, true);
  const calls = fixture.store.rows.get('RevenueDeskCalls');
  const notifications = fixture.store.rows.get('RevenueDeskNotifications');
  const deployment = fixture.store.rows.get('RevenueDeskDeployments').find((row) => row.CLIENT_ID === 'client_A');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].PROCESSING_STATE, 'Completed');
  assert.equal(JSON.parse(calls[0].CANONICAL_CALL_JSON).schemaVersion, 2);
  assert.equal(JSON.parse(calls[0].CANONICAL_CALL_JSON).durationMs, 60_000);
  assert.equal(JSON.parse(calls[0].CANONICAL_CALL_JSON).coverageMode, 'AfterHoursOnly');
  assert.equal(deployment.HANDLED_COUNT, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].STATUS, 'DryRunRecorded');
  assert.equal(notifications[0].ATTEMPT_COUNT, 0);
  assert.equal(fixture.mailAccesses, 0);
  const outbox = fixture.store.rows.get('AnalyticsSyncOutbox');
  assert.equal(outbox.filter((row) => row.RECORD_TYPE === 'call').length, 1);
  assert.equal(outbox.filter((row) => row.RECORD_TYPE === 'deployment').length, 1);
  for (const row of outbox) {
    const parsed = parseOutboxRow(row, 'development');
    assert.equal(parsed.ROW_SCHEMA_VERSION, 2);
    const expectedDate = row.RECORD_TYPE === 'call'
      ? parsed.fact.STARTED_AT.slice(0, 10) : row.SOURCE_MODIFIED_AT.slice(0, 10);
    assert.equal(row.SOURCE_DATE_UTC, expectedDate);
    if (row.RECORD_TYPE === 'call') assert.equal(parsed.fact.COVERAGE_MODE, 'after_hours_only');
    if (row.RECORD_TYPE === 'deployment') assert.deepEqual(
      [parsed.fact.CAPABILITY_PROFILE, parsed.fact.PLAN_TIER,
        parsed.fact.LIMIT_POLICY, parsed.fact.BILLING_MODE],
      ['call_gap_monitor_v1', 'none',
        'seven_calendar_days_or_25_connected_calls_v1', 'none'],
    );
    assert.equal(JSON.stringify(row).includes('Caller A'), false);
    assert.equal(JSON.stringify(row).includes('+1555'), false);
  }
});

test('integration: new inbound requires monitored handoff but admitted calls can still settle', async () => {
  for (const missing of [true, false]) {
    const fixture = runtimeFixture();
    const row = fixture.store.rows.get('RevenueDeskDeployments')[0];
    const version = fixture.store.rows.get('RevenueDeskConfigurationVersions')[0];
    const configuration = JSON.parse(version.CONFIGURATION_JSON);
    if (missing) delete configuration.notificationHandoff;
    else configuration.notificationHandoff.monitored = false;
    version.CONFIGURATION_JSON = JSON.stringify(configuration);
    // Construct internally consistent historical approval/ownership fixtures,
    // not a new approval or a mutation under an existing real receipt.
    fixture.store.authorizationRows = [
      ...authorizationRows(row, version, 'A', fixture.config.authorizationEventSecret),
      ...fixture.store.authorizationRows.filter((item) => item.DEPLOYMENT_ID !== 'deployment_A'),
    ];
    const historical = await loadDeployment(fixture.store, row, fixture.config);
    const metadata = resolverMetadata(fixture.config, historical,
      'historical_handoff_A', new Date(fixture.clock.value).toISOString());
    const service = createRuntimeService({ store: fixture.store, mailAdapter: {},
      config: fixture.config, now: () => fixture.clock.value });
    const readiness = await service.readiness();
    assert.equal(readiness.activeDeploymentCount, 1, 'only the monitored company is admissible');
    assert.ok(readiness.terminalReconciliationPendingCount >= 1);
    const nextInbound = payloadInbound('A');
    nextInbound.call_inbound.from_number = '+15551119999';
    const rejected = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: nextInbound, env: fixture.env });
    assert.deepEqual(rejected.body, { call_inbound: { reject: true } });
    const decision = fixture.store.rows.get('RevenueDeskEventReceipts')
      .find((row) => row.LAST_ERROR_CODE === 'NOTIFICATION_HANDOFF_UNAPPROVED');
    assert.ok(decision);
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', 'unadmitted_handoff_A', undefined, 'A'), env: fixture.env });
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', 'admitted_handoff_A', metadata, 'A'), env: fixture.env });
    const call = fixture.store.rows.get('RevenueDeskCalls')[0];
    assert.equal(call.PROCESSING_STATE, 'Completed');
    assert.equal(call.NOTIFICATION_STATE, 'DryRunRecorded');
    assert.equal(fixture.mailAccesses, 0);
  }
});

test('integration: new notification template keeps callback evidence explicit across ended and analyzed events', async () => {
  for (const confirmation of [undefined, false, true]) {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const metadata = inbound.body.call_inbound.metadata;
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_ended', 'callback_evidence_A', metadata, 'A'), env: fixture.env });
    const call = fixture.store.rows.get('RevenueDeskCalls')[0];
    assert.equal(JSON.parse(call.CANONICAL_CALL_JSON).notificationPayloadVersion, 2);
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', 'callback_evidence_A', metadata, 'A',
        { callback_number_confirmed: confirmation }), env: fixture.env });
    const canonical = JSON.parse(call.CANONICAL_CALL_JSON);
    assert.equal(canonical.notificationPayloadVersion, 2);
    assert.equal(canonical.callbackNumberConfirmed, confirmation ?? null);
    assert.equal(canonical.callbackNumber, confirmation === true ? '+15551110001' : null);
    const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
    const payload = JSON.parse(notification.PAYLOAD_JSON);
    assert.equal(notification.TEMPLATE_VERSION, 'free_test_call_summary_v2');
    assert.equal(payload.notificationPayloadVersion, 2);
    assert.equal(payload.callbackNumberConfirmed, confirmation === true);
    assert.equal(payload.callbackNumber, confirmation === true ? '+15551110001' : null);
    assert.equal(fixture.mailAccesses, 0);
  }
});

test('integration: unmarked historical call retains its template and unsent legacy content is held without Mail', async () => {
  for (const status of ['Pending', 'RetryRequired']) {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const metadata = inbound.body.call_inbound.metadata;
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_ended', 'legacy_handoff_A', metadata, 'A'), env: fixture.env });
    const call = fixture.store.rows.get('RevenueDeskCalls')[0];
    const historical = JSON.parse(call.CANONICAL_CALL_JSON);
    delete historical.notificationPayloadVersion;
    delete historical.callbackNumberConfirmed;
    call.CANONICAL_CALL_JSON = JSON.stringify(historical);
    const analyzed = eventPayload('call_analyzed', 'legacy_handoff_A', metadata, 'A',
      { callback_number_confirmed: true });
    await invoke(fixture.listener, { url: '/retell/events', payload: analyzed, env: fixture.env });
    assert.equal(Object.hasOwn(JSON.parse(call.CANONICAL_CALL_JSON), 'notificationPayloadVersion'), false);
    const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
    assert.equal(notification.TEMPLATE_VERSION, 'free_test_call_summary_v1');
    const immutableBefore = [notification.NOTIFICATION_KEY, notification.TEMPLATE_VERSION,
      notification.PAYLOAD_JSON, notification.RECIPIENT_FINGERPRINT];
    notification.STATUS = status;
    notification.NEXT_ATTEMPT_AT = status === 'RetryRequired'
      ? new Date(fixture.clock.value).toISOString() : null;
    call.NOTIFICATION_STATE = status;
    const sendEnvironment = { ...fixture.env, REVENUE_DESK_NOTIFICATION_MODE: 'send_development' };
    const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk,
      environment: sendEnvironment, now: () => fixture.clock.value, storeFactory: () => fixture.store });
    await handler(retryJobRequest(sendEnvironment), retryJobContext());
    assert.equal(notification.STATUS, 'ReconciliationRequired');
    assert.equal(call.NOTIFICATION_STATE, 'ReconciliationRequired');
    assert.equal(notification.PROVIDER_CODE, 'LEGACY_HANDOFF_REVIEW_REQUIRED');
    assert.equal(notification.PROVIDER_RESULT_REFERENCE, null);
    assert.equal(notification.ATTEMPT_COUNT, 0);
    assert.equal(notification.SEND_TOKEN, null);
    assert.equal(notification.NEXT_ATTEMPT_AT, null);
    assert.deepEqual([notification.NOTIFICATION_KEY, notification.TEMPLATE_VERSION,
      notification.PAYLOAD_JSON, notification.RECIPIENT_FINGERPRINT], immutableBefore);
    await invoke(fixture.listener, { url: '/retell/events', payload: analyzed, env: fixture.env });
    fixture.clock.value += 60_000;
    assert.equal((await handler(retryJobRequest(sendEnvironment), retryJobContext())).notifications.examined, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 1);
    assert.equal(fixture.mailAccesses, 0);
  }
});

test('integration: contradictory persisted callback evidence fails settlement and notification retry closed', async () => {
  for (const patch of [
    { callbackNumberConfirmed: false, callbackNumber: '+15551110001' },
    { callbackNumberConfirmed: null, callbackNumber: '+15551110001' },
    { callbackNumberConfirmed: true, callbackNumber: null },
    { callbackNumberConfirmed: true, callbackNumber: 'not-a-number' },
    { callbackNumberConfirmed: undefined, callbackNumber: null },
  ]) {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const metadata = inbound.body.call_inbound.metadata;
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', 'invalid_callback_evidence_A', metadata, 'A'), env: fixture.env });
    const call = fixture.store.rows.get('RevenueDeskCalls')[0];
    const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
    call.CANONICAL_CALL_JSON = JSON.stringify({ ...JSON.parse(call.CANONICAL_CALL_JSON), ...patch });
    const canonicalBefore = call.CANONICAL_CALL_JSON;
    notification.STATUS = 'Pending';
    call.NOTIFICATION_STATE = 'Pending';
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_ended', 'invalid_callback_evidence_A', metadata, 'A'), env: fixture.env });
    assert.equal(fixture.workerErrors.at(-1).code, 'CALL_OWNERSHIP_UNRESOLVED');
    const sendEnvironment = { ...fixture.env, REVENUE_DESK_NOTIFICATION_MODE: 'send_development' };
    const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk,
      environment: sendEnvironment, now: () => fixture.clock.value, storeFactory: () => fixture.store });
    await handler(retryJobRequest(sendEnvironment), retryJobContext());
    assert.equal(notification.STATUS, 'ReconciliationRequired');
    assert.equal(notification.PROVIDER_CODE, 'NOTIFICATION_RECONCILIATION_REQUIRED');
    assert.equal(notification.ATTEMPT_COUNT, 0);
    assert.equal(call.NOTIFICATION_STATE, 'ReconciliationRequired');
    assert.equal(call.CANONICAL_CALL_JSON, canonicalBefore);
    assert.equal(fixture.mailAccesses, 0);
  }
});

async function historicalCallbackReceiptFixture({ processJobs = true } = {}) {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'historical_callback_receipt_A',
    inbound.body.call_inbound.metadata, 'A');
  await invoke(fixture.listener, { url: '/retell/events', payload: event,
    env: fixture.env, processJobs });
  const receipt = fixture.store.rows.get('RevenueDeskEventReceipts')
    .find((row) => row.RECEIPT_KIND === 'provider_event');
  // Exact pre-confirmation normalizer projection of the same synthetic raw
  // body. All other identity, source, lease, and audit fields remain intact.
  const historical = JSON.parse(receipt.EVENT_DATA_JSON);
  delete historical.analysis.callbackNumberConfirmed;
  delete historical.analysis.requestKind; // Exact historical shape predates both optional fields.
  historical.analysis.callbackNumber = event.call.call_analysis.custom_analysis_data.callback_number;
  receipt.EVENT_DATA_JSON = JSON.stringify(historical);
  return { fixture, event, receipt };
}

test('integration: exact historical callback receipt replay preserves old evidence and cannot duplicate dispatch', async () => {
  for (const processJobs of [true, false]) {
    const { fixture, event, receipt } = await historicalCallbackReceiptFixture({ processJobs });
    const before = structuredClone(receipt);
    const jobsBefore = fixture.jobQueue.length;
    const callsBefore = fixture.store.rows.get('RevenueDeskCalls').length;
    const notificationsBefore = fixture.store.rows.get('RevenueDeskNotifications').length;
    const replay = await invoke(fixture.listener, { url: '/retell/events', payload: event,
      env: fixture.env, processJobs: false });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.deepEqual(receipt, before);
    assert.equal(fixture.jobQueue.length, jobsBefore);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, callsBefore);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, notificationsBefore);
    assert.equal(fixture.mailAccesses, 0);
    if (!processJobs) {
      await fixture.listener.processQueuedJobs();
      assert.equal(receipt.EVENT_DATA_JSON, before.EVENT_DATA_JSON);
      assert.equal(receipt.STATUS, 'Completed');
      const call = JSON.parse(fixture.store.rows.get('RevenueDeskCalls')[0].CANONICAL_CALL_JSON);
      assert.equal(call.notificationPayloadVersion, 2);
      assert.equal(call.callbackNumberConfirmed, null);
      assert.equal(call.callbackNumber, null);
      assert.equal(fixture.mailAccesses, 0);
    }
  }
});

test('integration: historical callback compatibility never admits changed payload or unrelated durable evidence', async () => {
  for (const change of [
    ({ event }) => { event.call.call_analysis.custom_analysis_data.issue_summary = 'Different synthetic issue'; },
    ({ receipt }) => { const body = JSON.parse(receipt.EVENT_DATA_JSON);
      body.analysis.issueSummary = 'Changed stored issue'; receipt.EVENT_DATA_JSON = JSON.stringify(body); },
    ({ receipt }) => { const body = JSON.parse(receipt.EVENT_DATA_JSON);
      body.analysis.callbackNumber = '+15551119999'; receipt.EVENT_DATA_JSON = JSON.stringify(body); },
    ({ receipt }) => { const body = JSON.parse(receipt.EVENT_DATA_JSON);
      body.unreviewedField = true; receipt.EVENT_DATA_JSON = JSON.stringify(body); },
    ({ receipt }) => { receipt.CALL_KEY = `call_${'f'.repeat(64)}`; },
    ({ receipt }) => { receipt.SOURCE_ENVIRONMENT = 'production'; },
    ({ receipt }) => { receipt.SOURCE_REVISION = 'unverified'; },
  ]) {
    const state = await historicalCallbackReceiptFixture();
    change(state);
    const before = structuredClone(state.receipt);
    const replay = await invoke(state.fixture.listener, { url: '/retell/events', payload: state.event,
      env: state.fixture.env, processJobs: false });
    assert.equal(replay.status, 400);
    assert.deepEqual(state.receipt, before);
    assert.equal(state.fixture.jobQueue.length, 0);
    assert.equal(state.fixture.store.rows.get('RevenueDeskCalls').length, 1);
    assert.equal(state.fixture.store.rows.get('RevenueDeskNotifications').length, 1);
    assert.equal(state.fixture.mailAccesses, 0);
  }
});

test('integration: rollback claims reject unseen number-only events but preserve proven settlement', async () => {
  const fixture = runtimeFixture();
  const durableInbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  const signedInbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  const durableCallId = 'rollback_proven_durable_A';
  assert.equal((await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_ended', durableCallId,
      durableInbound.body.call_inbound.metadata, 'A'),
    env: fixture.env,
  })).status, 200);

  fixture.store.rows.get('RevenueDeskEventReceipts').push({
    ROWID: 'rollback_claim_runtime_A',
    EVENT_KEY: `rollback_claim_${'a'.repeat(64)}`,
    RECEIPT_KIND: 'control_claim',
    EVENT_TYPE: 'rollback_claim',
    DEPLOYMENT_ID: 'deployment_A',
    STATUS: 'Prepared',
    RECEIVED_AT: new Date(fixture.clock.value).toISOString(),
  });

  assert.equal((await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_ended', 'rollback_proven_signed_A',
      signedInbound.body.call_inbound.metadata, 'A'),
    env: fixture.env,
  })).status, 200, 'pre-claim signed ownership may still settle');
  assert.equal((await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_analyzed', durableCallId, undefined, 'A'),
    env: fixture.env,
  })).status, 200, 'an existing durable call may still settle');

  const unknown = await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_ended', 'rollback_unproven_number_only_A', undefined, 'A'),
    env: fixture.env,
  });
  assert.equal(unknown.status, 200);
  assert.equal(fixture.workerErrors.at(-1).code, 'CONFIGURATION_UNAVAILABLE');
  const calls = fixture.store.rows.get('RevenueDeskCalls');
  assert.equal(calls.length, 2);
  assert.equal(calls.some((row) => row.CALL_KEY === callLookupKey(
    fixture.config.eventSecret, 'rollback_unproven_number_only_A',
  )), false);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 2);
});

test('integration: unresolved provider timing blocks new admission, not historical settlement or expiry', async () => {
  for (const [mode, route] of [
    ['NoAnswerOverflowOnly', 'No Answer / Overflow Only'],
    ['AfterHoursAndOverflow', 'After Hours + Overflow'],
  ]) {
    const fixture = runtimeFixture();
    const row = fixture.store.rows.get('RevenueDeskDeployments')[0];
    const version = fixture.store.rows.get('RevenueDeskConfigurationVersions')[0];
    row.COVERAGE_MODE = mode;
    version.CONFIGURATION_JSON = JSON.stringify({ ...JSON.parse(version.CONFIGURATION_JSON),
      coverageMode: mode, approvedTestRoute: route, noAnswerDelay: 25 });
    // These are newly constructed, signed synthetic historical fixtures, not a
    // current admission or modified real receipt. No execution guard is bypassed.
    fixture.store.authorizationRows = [
      ...authorizationRows(row, version, 'A', fixture.config.authorizationEventSecret),
      ...fixture.store.authorizationRows.filter((item) => item.DEPLOYMENT_ID !== 'deployment_A'),
    ];
    const historical = await loadDeployment(fixture.store, row, fixture.config);
    const metadata = resolverMetadata(fixture.config, historical,
      `historical_${mode}`, new Date(fixture.clock.value).toISOString());
    const service = createRuntimeService({ store: fixture.store, mailAdapter: {},
      config: fixture.config, now: () => fixture.clock.value });
    const readiness = await service.readiness();
    assert.equal(readiness.activeDeploymentCount, 1, 'only the after-hours company is admissible');
    assert.ok(readiness.terminalReconciliationPendingCount >= 1);
    const blocked = await invoke(fixture.listener, {
      url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
    });
    assert.deepEqual(blocked.body, { call_inbound: { reject: true } });
    assert.equal(fixture.logs.at(-1).errorCode, 'PROVIDER_TIMING_UNVERIFIED');
    const unbound = await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_ended', `unbound_${mode}`, undefined), env: fixture.env });
    assert.equal(unbound.status, 200);
    assert.equal(fixture.workerErrors.at(-1).code, 'PROVIDER_TIMING_UNVERIFIED');
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    const id = `historical_${mode}`;
    assert.equal((await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_ended', id, metadata), env: fixture.env })).status, 200);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 1);
    assert.equal(row.HANDLED_COUNT, 1);
    assert.equal((await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', id, undefined, 'A',
        { coverage_trigger: 'NoAnswerOverflow' }), env: fixture.env })).status, 200);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls')[0].PROCESSING_STATE, 'Completed');
    assert.equal(row.HANDLED_COUNT, 1);
    fixture.clock.value = Date.parse(row.EXPIRES_AT);
    await service.rebuildReport('deployment_A');
    assert.equal(row.TEST_STATUS, 'Completed');
    assert.equal(row.STOP_REASON, 'seven_day_limit_reached');
    assert.equal(row.HANDLED_COUNT, 1);
    assert.equal(fixture.mailAccesses, 0);
  }
});

test('integration: conflicting lifecycle timestamps are quarantined without rewriting or notifying', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'conflicting_lifecycle_A';
  const ended = eventPayload('call_ended', callId, metadata, 'A');
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: ended, env: fixture.env })).status, 200);
  const callBefore = structuredClone(fixture.store.rows.get('RevenueDeskCalls')[0]);
  const countBefore = fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT;

  const conflicting = eventPayload('call_analyzed', callId, metadata, 'A');
  conflicting.call.start_timestamp += 30_000;
  const rejected = await invoke(fixture.listener, { url: '/retell/events',
    payload: conflicting, env: fixture.env });

  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'Queued');
  assert.equal(fixture.workerErrors.at(-1).code, 'DURABLE_IDEMPOTENCY_CONFLICT');
  assert.deepEqual(fixture.store.rows.get('RevenueDeskCalls')[0], callBefore);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, countBefore);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts').at(-1).STATUS, 'TerminalFailure');
});

test('integration: nonterminal post-call payloads cannot poison later terminal delivery', async () => {
  for (const event of ['call_ended', 'call_analyzed']) {
    for (const status of ['registered', 'ongoing']) {
      const fixture = runtimeFixture();
      const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
        payload: payloadInbound('A'), env: fixture.env });
      const metadata = inbound.body.call_inbound.metadata;
      const callId = `nonterminal_${event}_${status}`;
      const malformed = eventPayload(event, callId, metadata, 'A');
      malformed.call.call_status = status;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const rejected = await invoke(fixture.listener, { url: '/retell/events',
          payload: malformed, env: fixture.env, processJobs: false });
        assert.equal(rejected.status, 400);
        assert.equal(rejected.body.code, 'INVALID_SCHEMA');
      }
      const quarantined = fixture.store.rows.get('RevenueDeskEventReceipts')
        .filter(row => row.RECEIPT_KIND === 'provider_event');
      assert.equal(quarantined.length, 1);
      assert.match(quarantined[0].EVENT_KEY, /^evtq_/);
      assert.equal(quarantined[0].STATUS, 'TerminalFailure');
      assert.equal(quarantined[0].EVENT_DATA_JSON, '{}');
      assert.equal(fixture.jobQueue.length, 0);
      assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
      assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 0);
      assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);

      // Exercise both terminal orders, then replay both provider receipts.
      const order = event === 'call_ended'
        ? ['call_analyzed', 'call_ended'] : ['call_ended', 'call_analyzed'];
      for (const terminalEvent of [...order, ...order]) {
        const accepted = await invoke(fixture.listener, { url: '/retell/events',
          payload: eventPayload(terminalEvent, callId, metadata, 'A'), env: fixture.env });
        assert.equal(accepted.status, 200);
      }
      assert.deepEqual(fixture.workerErrors, []);
      const calls = fixture.store.rows.get('RevenueDeskCalls');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].PROCESSING_STATE, 'Completed');
      assert.equal(JSON.parse(calls[0].CANONICAL_CALL_JSON).callStatus, 'ended');
      assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
      assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 1);
      assert.equal(fixture.mailAccesses, 0);
    }
  }
});

test('integration: authoritative Retell duration converges across event order and conflicts fail closed', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;

  const analyzedFirst = eventPayload('call_analyzed', 'duration_analyzed_first_A', metadata, 'A');
  const endedSecond = eventPayload('call_ended', 'duration_analyzed_first_A', metadata, 'A');
  analyzedFirst.call.duration_ms = 45_000;
  endedSecond.call.duration_ms = 45_000;
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: analyzedFirst, env: fixture.env })).status, 200);
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: endedSecond, env: fixture.env })).status, 200);

  const endedFirst = eventPayload('call_ended', 'duration_ended_first_A', metadata, 'A');
  const analyzedSecond = eventPayload('call_analyzed', 'duration_ended_first_A', metadata, 'A');
  endedFirst.call.duration_ms = 30_000;
  analyzedSecond.call.duration_ms = 30_000;
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: endedFirst, env: fixture.env })).status, 200);
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: analyzedSecond, env: fixture.env })).status, 200);

  const calls = fixture.store.rows.get('RevenueDeskCalls');
  assert.deepEqual(calls.map((row) => JSON.parse(row.CANONICAL_CALL_JSON).durationMs).sort(),
    [30_000, 45_000]);
  const beforeConflict = structuredClone(calls.find((row) => JSON.parse(row.CANONICAL_CALL_JSON)
    .durationMs === 45_000));
  const conflict = eventPayload('call_analyzed', 'duration_analyzed_first_A', metadata, 'A');
  conflict.call.duration_ms = 46_000;
  const rejected = await invoke(fixture.listener, { url: '/retell/events',
    payload: conflict, env: fixture.env });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'DURABLE_IDEMPOTENCY_CONFLICT');
  assert.deepEqual(calls.find((row) => row.CALL_KEY === beforeConflict.CALL_KEY), beforeConflict);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 2);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 2);
});

test('integration: settled schema-v1 replay is preserved while incomplete analysis is quarantined', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'legacy_schema_v1_A';
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env })).status, 200);

  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  downgradeCanonicalCallToV1(call);
  const callBefore = structuredClone(call);
  const deploymentBefore = structuredClone(fixture.store.rows.get('RevenueDeskDeployments')[0]);

  // Simulate a missing legacy receipt for otherwise fully settled call-ended
  // state. The replay can be acknowledged without changing the durable call.
  fixture.store.rows.set('RevenueDeskEventReceipts', []);
  const settledReplay = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env });
  assert.equal(settledReplay.status, 200);
  assert.equal(settledReplay.body.status, 'Queued');
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts')[0].STATUS, 'Completed');
  assert.deepEqual(fixture.store.rows.get('RevenueDeskCalls')[0], callBefore);
  assert.deepEqual(fixture.store.rows.get('RevenueDeskDeployments')[0], deploymentBefore);

  const replayOrder = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', callId, metadata, 'A', {
      bookable_opportunity: true, office_follow_up_required: true,
    }), env: fixture.env });
  assert.equal(replayOrder.status, 200);
  assert.equal(replayOrder.body.status, 'Queued');
  assert.equal(fixture.workerErrors.at(-1).code, 'DURABLE_IDEMPOTENCY_CONFLICT');
  assert.deepEqual(fixture.store.rows.get('RevenueDeskCalls')[0], callBefore);
  assert.deepEqual(fixture.store.rows.get('RevenueDeskDeployments')[0], deploymentBefore);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts').at(-1).STATUS,
    'ReconciliationRequired');
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts').at(-1).LAST_ERROR_CODE,
    'DURABLE_IDEMPOTENCY_CONFLICT');

  const report = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', fixture.clock.value);
  assert.equal(report.callsCaptured, 1);
  assert.equal(report.actualAverageCallDurationSeconds, null);
  assert.equal(report.durationEvidenceComplete, false);
  assert.equal(report.durationWithheldCalls, 1);
  assert.equal(report.legacySchemaCallsWithheld, 1);
  assert.equal(report.bookableOpportunities, null);
  assert.equal(report.officeFollowUpCalls, null);
  assert.equal(report.structuredAnalysisComplete, false);
  assert.equal(report.calls[0].callDurationSeconds, null);
  assert.equal(report.calls[0].bookableOpportunity, null);
  assert.equal(report.calls[0].officeFollowUpRequired, null);
  assert.equal(report.calls[0].evidenceWithheldReason, 'legacy_schema_v1');
  assert.match(report.dataConfidenceNotes.join(' '), /no legacy duration is inferred/i);
});

test('integration: settled schema-v1 analysis proves its durable notification before completion', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'legacy_schema_v1_settled_analysis_A';
  const analyzed = eventPayload('call_analyzed', callId, metadata, 'A');
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: analyzed, env: fixture.env })).status, 200);

  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  downgradeCanonicalCallToV1(call);
  const callBefore = structuredClone(call);
  const deploymentBefore = structuredClone(fixture.store.rows.get('RevenueDeskDeployments')[0]);
  const notificationBefore = structuredClone(fixture.store.rows.get('RevenueDeskNotifications')[0]);
  fixture.store.rows.set('RevenueDeskEventReceipts', []);

  const replay = await invoke(fixture.listener, { url: '/retell/events',
    payload: analyzed, env: fixture.env });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, 'Queued');
  assert.deepEqual(fixture.store.rows.get('RevenueDeskCalls')[0], callBefore);
  assert.deepEqual(fixture.store.rows.get('RevenueDeskDeployments')[0], deploymentBefore);
  assert.deepEqual(fixture.store.rows.get('RevenueDeskNotifications')[0], notificationBefore);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts')[0].STATUS, 'Completed');
});

test('integration: partial schema-v1 handled state is quarantined instead of silently completed', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'legacy_schema_v1_partial_A';
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env })).status, 200);

  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  downgradeCanonicalCallToV1(call);
  call.HANDLED_RECORDED = false;
  fixture.store.rows.set('RevenueDeskEventReceipts', []);

  const replay = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, 'Queued');
  assert.equal(fixture.workerErrors.at(-1).code, 'DURABLE_IDEMPOTENCY_CONFLICT');
  assert.equal(call.HANDLED_RECORDED, false);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts')[0].STATUS,
    'ReconciliationRequired');
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts')[0].LAST_ERROR_CODE,
    'DURABLE_IDEMPOTENCY_CONFLICT');

  const duplicate = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.status, 'ReconciliationRequired');
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts')
    .filter((row) => row.RECEIPT_KIND === 'provider_event').length, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
});

test('integration: an environment-only source revision change cannot impersonate a rebuilt artifact', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'revision_delayed_analysis_A';
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env });

  const nextRevision = 'e'.repeat(40);
  fixture.env.SOURCE_REVISION = nextRevision;
  fixture.store.rows.get('RevenueDeskDeployments').forEach((row) => { row.SOURCE_REVISION = nextRevision; });
  fixture.store.rows.get('RevenueDeskConfigurationVersions')
    .forEach((row) => { row.SOURCE_REVISION = nextRevision; });
  const response = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', callId, metadata, 'A'), env: fixture.env });
  assert.equal(response.status, 503);
  assert.equal(response.body.code, 'SOURCE_REVISION_MISMATCH');
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  assert.equal(call.PROCESSING_STATE, 'AwaitingAnalysis');
  assert.equal(call.SOURCE_REVISION, SOURCE_REVISION);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
});

test('integration: call_ended counts toward the limit while notification waits for analysis', async () => {
  const fixture = runtimeFixture();
  const acceptedCalls = [];
  for (let index = 0; index < 25; index += 1) {
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
    const callId = `limit_call_${index}`;
    acceptedCalls.push({ callId, metadata: inbound.body.call_inbound.metadata });
    const event = eventPayload('call_ended', callId, inbound.body.call_inbound.metadata, 'A');
    assert.equal((await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env })).status, 200);
  }
  const deployment = fixture.store.rows.get('RevenueDeskDeployments').find((row) => row.CLIENT_ID === 'client_A');
  assert.equal(deployment.HANDLED_COUNT, 25);
  assert.equal(deployment.TEST_STATUS, 'Completed');
  assert.equal(deployment.STOP_REASON, 'call_limit_reached');
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 0,
    'terminal report waits for every in-flight analysis');
  for (const accepted of acceptedCalls.slice(0, -1)) {
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', accepted.callId, accepted.metadata, 'A'),
      env: fixture.env });
  }
  assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 0,
    'the final in-flight call remains a settlement gate');
  const last = acceptedCalls.at(-1);
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', last.callId, last.metadata, 'A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', last.callId, last.metadata, 'A'), env: fixture.env });
  assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 1);
  assert.equal(fixture.store.rows.get('CRMBillingOperations')[0].ACTION, 'sync_report_summary');
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 1);
  fixture.clock.value += 1;
  const extra = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A', fixture.clock.value), env: fixture.env,
    signatureTimestamp: fixture.clock.value,
  });
  assert.deepEqual(extra.body, { call_inbound: { reject: true } });
});

async function fixtureWithTwentyFifthCallInFlight() {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  for (let index = 0; index < 24; index += 1) {
    const inbound = await invoke(fixture.listener, {
      url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
    });
    await invoke(fixture.listener, {
      url: '/retell/events',
      payload: eventPayload('call_analyzed', `late_settlement_${index}`,
        inbound.body.call_inbound.metadata, 'A'),
      env: fixture.env,
    });
  }
  const inFlightInbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  const lateCallId = 'late_settlement_24';
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 24);
  return { fixture, inFlightInbound, lateCallId };
}

test('the first limit governs the report even if the 25th call settles before the expiry scan', async (t) => {
  for (const offset of [0, 30_000]) {
    await t.test(offset === 0 ? 'at expiry' : 'after expiry', async () => {
      const { fixture, inFlightInbound, lateCallId } = await fixtureWithTwentyFifthCallInFlight();
      const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
      fixture.clock.value = Date.parse(deployment.EXPIRES_AT) + offset;
      for (const event of ['call_ended', 'call_ended', 'call_analyzed']) {
        const response = await invoke(fixture.listener, {
          url: '/retell/events', env: fixture.env, signatureTimestamp: fixture.clock.value,
          payload: eventPayload(event, lateCallId, inFlightInbound.body.call_inbound.metadata, 'A'),
        });
        assert.equal(response.status, 200);
        assert.equal(deployment.HANDLED_COUNT, 25);
        assert.equal(deployment.STOP_REASON, 'seven_day_limit_reached');
        assert.equal(deployment.STOPPED_AT, deployment.EXPIRES_AT);
      }
      assert.deepEqual(fixture.workerErrors, []);
      const summaries = fixture.store.rows.get('CRMBillingOperations');
      assert.equal(summaries.length, 1);
      const summary = JSON.parse(summaries[0].OPERATION_PAYLOAD_JSON);
      assert.equal(summary.testEndAt, deployment.EXPIRES_AT);
      assert.equal(summary.testEndReason, 'Seven-Day Limit Reached');
      const finals = fixture.store.rows.get('AnalyticsSyncOutbox')
        .filter((row) => row.RECORD_TYPE === 'final_test_result');
      assert.equal(finals.length, 1);
      assert.equal(JSON.parse(finals[0].PAYLOAD_JSON).TEST_ENDED_AT, deployment.EXPIRES_AT);
    });
  }
});

test('a count retry crossing expiry rechecks the limit inside the versioned mutation', async () => {
  const { fixture, inFlightInbound, lateCallId } = await fixtureWithTwentyFifthCallInFlight();
  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  fixture.clock.value = Date.parse(deployment.EXPIRES_AT) - 1;
  const mutate = fixture.store.mutate.bind(fixture.store);
  let discarded;
  fixture.store.mutate = async (table, key, id, version, apply) => {
    if (version === 'COUNT_VERSION' && !discarded) {
      // The first proposal lost its conditional update. Retry after the deadline.
      discarded = apply({ ...deployment });
      fixture.clock.value += 2;
    }
    return mutate(table, key, id, version, apply);
  };
  await invoke(fixture.listener, { url: '/retell/events', env: fixture.env,
    signatureTimestamp: fixture.clock.value,
    payload: eventPayload('call_ended', lateCallId, inFlightInbound.body.call_inbound.metadata, 'A') });
  assert.deepEqual(fixture.workerErrors, []);
  assert.equal(discarded.STOP_REASON, 'call_limit_reached');
  assert.equal(deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(deployment.STOPPED_AT, deployment.EXPIRES_AT);
  assert.equal(deployment.HANDLED_COUNT, 25);
});

test('late in-flight calls preserve an earlier call-limit or manual stop and count overshoot once', async (t) => {
  for (const manual of [false, true]) {
    await t.test(manual ? 'operator stop' : 'call-limit stop', async () => {
      const { fixture, inFlightInbound, lateCallId } = await fixtureWithTwentyFifthCallInFlight();
      const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
      const extra = await invoke(fixture.listener, { url: '/retell/inbound', env: fixture.env,
        payload: payloadInbound('A') });
      const expiry = Date.parse(deployment.EXPIRES_AT);
      fixture.clock.value = expiry - 1;
      const stoppedAt = new Date(fixture.clock.value).toISOString();
      if (manual) {
        Object.assign(deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested', STOPPED_AT: stoppedAt });
        fixture.clock.value = expiry + 1;
      }
      await invoke(fixture.listener, { url: '/retell/events', env: fixture.env,
        signatureTimestamp: fixture.clock.value,
        payload: eventPayload('call_analyzed', lateCallId, inFlightInbound.body.call_inbound.metadata, 'A') });
      fixture.clock.value = expiry + 30_000;
      const payload = eventPayload('call_analyzed', 'late_settlement_25', extra.body.call_inbound.metadata, 'A');
      for (let i = 0; i < 2; i += 1) {
        await invoke(fixture.listener, { url: '/retell/events', env: fixture.env,
          signatureTimestamp: fixture.clock.value, payload });
      }
      assert.deepEqual(fixture.workerErrors, []);
      assert.equal(deployment.TEST_STATUS, manual ? 'Stopped' : 'Completed');
      assert.equal(deployment.STOP_REASON, manual ? 'operator_requested' : 'call_limit_reached');
      assert.equal(deployment.STOPPED_AT, stoppedAt);
      const report = await queryClientReport(fixture.store, fixture.config,
        'client_A', 'deployment_A', fixture.clock.value);
      assert.equal(report.testEnd, stoppedAt);
      assert.equal(report.testEndReason, manual ? 'Sylvara Stopped' : 'Call Limit Reached');
      assert.equal(report.callsCaptured, 26);
      assert.equal(report.inFlightOvershoot, 1);
    });
  }
});

test('integration: a pre-expiry in-flight call reopens terminal evidence and creates a new report revision', async () => {
  const { fixture, inFlightInbound, lateCallId } = await fixtureWithTwentyFifthCallInFlight();

  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk,
    environment: fixture.env,
    now: () => fixture.clock.value,
    storeFactory: () => fixture.store,
  });
  await handler(retryJobRequest(fixture.env), retryJobContext());
  let deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
  const firstOperation = structuredClone(fixture.store.rows.get('CRMBillingOperations')[0]);
  const firstFinal = structuredClone(fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.RECORD_TYPE === 'final_test_result'));

  await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_ended', lateCallId,
      inFlightInbound.body.call_inbound.metadata, 'A'),
    env: fixture.env,
    signatureTimestamp: fixture.clock.value,
  });
  deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  assert.equal(deployment.HANDLED_COUNT, 25);
  assert.equal(deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(deployment.STOPPED_AT, deployment.EXPIRES_AT);
  assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');

  await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_analyzed', lateCallId,
      inFlightInbound.body.call_inbound.metadata, 'A', { outcome: 'existing_customer' }),
    env: fixture.env,
    signatureTimestamp: fixture.clock.value,
  });
  const operations = fixture.store.rows.get('CRMBillingOperations');
  assert.equal(operations.length, 2);
  assert.deepEqual(operations.find((row) => row.OPERATION_KEY === firstOperation.OPERATION_KEY),
    firstOperation, 'the completed report revision remains immutable');
  const secondOperation = operations.find((row) => row.OPERATION_KEY !== firstOperation.OPERATION_KEY);
  assert.equal(secondOperation.STATUS, 'pending');
  const secondSummary = JSON.parse(secondOperation.OPERATION_PAYLOAD_JSON);
  assert.equal(secondSummary.callsCaptured, 25);
  assert.equal(secondSummary.testEndAt, deployment.EXPIRES_AT);
  assert.equal(secondSummary.testEndReason, 'Seven-Day Limit Reached');
  assert.equal(secondSummary.existingCustomerCalls, 1);
  const finalRows = fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result');
  assert.equal(finalRows.length, 2);
  const secondFinal = finalRows.find((row) => row.OUTBOX_KEY !== firstFinal.OUTBOX_KEY);
  assert.ok(Date.parse(secondFinal.SOURCE_MODIFIED_AT) > Date.parse(firstFinal.SOURCE_MODIFIED_AT));
  const lateCall = fixture.store.rows.get('RevenueDeskCalls')
    .find((row) => row.CALL_KEY === callLookupKey(fixture.config.eventSecret, lateCallId));
  assert.ok(Date.parse(lateCall.UPDATED_AT) > fixture.clock.value,
    'same-millisecond call mutations advance the Analytics source watermark');

  await handler(retryJobRequest(fixture.env), retryJobContext());
  deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  assert.equal(secondOperation.STATUS, 'completed');
  assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
});

test('integration: failed call lifecycle is preserved but is not counted or notified as handled', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const failed = eventPayload('call_ended', 'failed_lifecycle_A',
    inbound.body.call_inbound.metadata, 'A');
  failed.call.call_status = 'error';
  failed.call.disconnection_reason = 'error_retell';
  const response = await invoke(fixture.listener, { url: '/retell/events', payload: failed,
    env: fixture.env });
  assert.equal(response.status, 200);
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  const canonical = JSON.parse(call.CANONICAL_CALL_JSON);
  assert.equal(canonical.callStatus, 'error');
  assert.equal(canonical.disconnectionReason, 'error_retell');
  assert.equal(call.HANDLED_RECORDED, false);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
});

test('integration: Development readiness is private and minimal Production is unconditionally dark', async () => {
  const fixture = runtimeFixture();
  const denied = await invoke(fixture.listener, { method: 'GET', url: '/internal/readiness', env: fixture.env,
    headers: { 'x-revenue-desk-readiness-token': 'wrong-token' } });
  assert.equal(denied.status, 401);
  const ready = await invoke(fixture.listener, { method: 'GET', url: '/internal/readiness', env: fixture.env,
    headers: { 'x-revenue-desk-readiness-token': fixture.env.INTERNAL_READINESS_TOKEN } });
  assert.equal(ready.body.table_count, 7);
  assert.equal(ready.body.active_authorized_deployment_count, 2);
  assert.equal(ready.body.terminal_reconciliation_pending_count, 0);
  assert.equal(ready.body.mail_mode, 'dry_run');
  assert.equal(ready.body.traffic_enabled, true);
  assert.equal(ready.body.production_activation_authorized, false);

  const darkEnvironment = {
    DEPLOYMENT_ENVIRONMENT: 'production', DEPLOYMENT_MODE: 'dark', SOURCE_REVISION,
  };
  let sdkInitializations = 0;
  let storeAccesses = 0;
  const darkListener = createRequestListener({
    environment: darkEnvironment,
    artifactSourceRevision: SOURCE_REVISION,
    catalystSdk: { initialize() { sdkInitializations += 1; throw new Error('unreachable'); } },
    storeFactory() { storeAccesses += 1; throw new Error('unreachable'); },
  });
  for (const request of [
    { method: 'GET', url: '/internal/readiness' },
    { method: 'POST', url: '/retell/inbound' },
    { method: 'POST', url: '/retell/events' },
  ]) {
    const rejected = await invoke(darkListener, { ...request, env: darkEnvironment });
    assert.equal(rejected.status, 503);
    assert.equal(rejected.body.code, 'PRODUCTION_DARK');
  }
  assert.equal(sdkInitializations, 0);
  assert.equal(storeAccesses, 0);
});

test('integration: retry_scan expires a no-call test, materializes terminal artifacts, and replays once', async () => {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');

  const before = await invoke(fixture.listener, {
    method: 'GET', url: '/internal/readiness', env: fixture.env,
    headers: { 'x-revenue-desk-readiness-token': fixture.env.INTERNAL_READINESS_TOKEN },
  });
  assert.equal(before.status, 200);
  assert.equal(before.body.active_authorized_deployment_count, 0);
  assert.equal(before.body.terminal_reconciliation_pending_count, 1);

  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk,
    environment: fixture.env,
    now: () => fixture.clock.value,
    storeFactory: () => fixture.store,
  });
  await handler(retryJobRequest(fixture.env), retryJobContext());
  await handler(retryJobRequest(fixture.env), retryJobContext());

  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  assert.equal(deployment.TEST_STATUS, 'Completed');
  assert.equal(deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(deployment.STOPPED_AT, deployment.EXPIRES_AT);
  assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
  const operations = fixture.store.rows.get('CRMBillingOperations');
  assert.equal(operations.length, 1);
  const summary = JSON.parse(operations[0].OPERATION_PAYLOAD_JSON);
  assert.equal(summary.callsCaptured, 0);
  assert.equal(summary.testEndAt, deployment.EXPIRES_AT);
  assert.equal(summary.testEndReason, 'Seven-Day Limit Reached');
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 1);

  const after = await invoke(fixture.listener, {
    method: 'GET', url: '/internal/readiness', env: fixture.env,
    headers: { 'x-revenue-desk-readiness-token': fixture.env.INTERNAL_READINESS_TOKEN },
  });
  assert.equal(after.body.terminal_reconciliation_pending_count, 0);
});

test('integration: readiness tracks CRM states and retry_scan repairs missing or corrupt terminal artifacts', async () => {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  const service = createRuntimeService({
    store: fixture.store, mailAdapter: {}, config: fixture.config,
    now: () => fixture.clock.value,
  });
  const first = await service.reconcileDueDeployments(25);
  assert.equal(first.results[0].status, 'AwaitingCrmReportReadback');
  const operation = fixture.store.rows.get('CRMBillingOperations')[0];
  assert.equal(operation.STATUS, 'pending');
  assert.equal((await service.readiness()).terminalReconciliationPendingCount, 1);

  for (const status of ['processing', 'reconciliation_required']) {
    await fixture.store.mutate('CRMBillingOperations', 'OPERATION_KEY', operation.OPERATION_KEY,
      'OPERATION_VERSION', () => ({ STATUS: status, LAST_OUTCOME: 'report_summary_readback_required' }));
    assert.equal((await service.readiness()).terminalReconciliationPendingCount, 1);
  }
  await fixture.store.mutate('CRMBillingOperations', 'OPERATION_KEY', operation.OPERATION_KEY,
    'OPERATION_VERSION', () => ({
      STATUS: 'completed', LAST_OUTCOME: 'report_summary_readback_confirmed',
    }));
  assert.equal((await service.readiness()).terminalReconciliationPendingCount, 1,
    'the deployment marker remains pending until the completed CRM row is reconciled');
  await service.reconcileDeployment('deployment_A');
  assert.equal((await service.readiness()).terminalReconciliationPendingCount, 0);

  const expectedFinal = structuredClone(fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.RECORD_TYPE === 'final_test_result'));
  fixture.store.rows.set('AnalyticsSyncOutbox', fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE !== 'final_test_result'));
  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk,
    environment: fixture.env,
    now: () => fixture.clock.value,
    storeFactory: () => fixture.store,
  });
  await handler(retryJobRequest(fixture.env), retryJobContext());
  let repaired = fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.OUTBOX_KEY === expectedFinal.OUTBOX_KEY);
  assert.ok(repaired, 'retry_scan restores a missing final artifact');
  for (const column of OUTBOX_IMMUTABLE) assert.equal(repaired[column], expectedFinal[column]);

  const fenceBeforeCorruption = Number(repaired.FENCE_VERSION);
  Object.assign(repaired, {
    PAYLOAD_HASH: '0'.repeat(64), SYNC_STATUS: 'Succeeded',
    LEASE_OWNER: 'synthetic_worker', LEASE_TOKEN: 's'.repeat(32),
    LEASE_EXPIRES_AT: '2026-08-27T12:05:00.000Z',
    PROVIDER_JOB_ID: 'synthetic_job', PROVIDER_STATE: 'submitted',
  });
  await handler(retryJobRequest(fixture.env), retryJobContext());
  repaired = fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.OUTBOX_KEY === expectedFinal.OUTBOX_KEY);
  for (const column of OUTBOX_IMMUTABLE) assert.equal(repaired[column], expectedFinal[column]);
  assert.equal(repaired.SYNC_STATUS, 'Pending');
  for (const column of [
    'LEASE_OWNER', 'LEASE_TOKEN', 'LEASE_EXPIRES_AT', 'PROVIDER_JOB_ID', 'PROVIDER_STATE',
  ]) assert.equal(repaired[column], null, column);
  assert.equal(Number(repaired.FENCE_VERSION), fenceBeforeCorruption + 1,
    'repair fences any pre-existing Analytics owner before retry');
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.OUTBOX_KEY === expectedFinal.OUTBOX_KEY).length, 1);

  const fenceBeforeKeyRepair = Number(repaired.FENCE_VERSION);
  repaired.OUTBOX_KEY = 'f'.repeat(64);
  await handler(retryJobRequest(fixture.env), retryJobContext());
  repaired = fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.OUTBOX_KEY === expectedFinal.OUTBOX_KEY);
  assert.ok(repaired, 'the bounded provider identity lookup repairs a corrupt outbox key');
  assert.equal(Number(repaired.FENCE_VERSION), fenceBeforeKeyRepair + 1);
  await handler(retryJobRequest(fixture.env), retryJobContext());
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.OUTBOX_KEY === expectedFinal.OUTBOX_KEY).length, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0]
    .REPORT_RECONCILIATION_STATUS, 'Completed');
  assert.equal((await service.readiness()).terminalReconciliationPendingCount, 0);
});

test('integration: terminal reconciliation preserves historical final payloads on replay and resume', async () => {
  for (const status of ['Completed', 'Pending']) {
    const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
    const legacy = JSON.parse(finalRow.PAYLOAD_JSON);
    for (const field of [
      'ACTUAL_AVERAGE_CALL_DURATION_MILLISECONDS',
      'EXPECTED_MONTHLY_CONNECTED_MINUTES_MIN_HUNDREDTHS',
      'EXPECTED_MONTHLY_CONNECTED_MINUTES_MAX_HUNDREDTHS', 'MONTHLY_MINUTES_METHODOLOGY_ID',
      'OBSERVED_WORKFLOW_FAILURES', 'WORKFLOW_FAILURE_EVIDENCE_COMPLETE',
      'DURATION_WITHHELD_CALLS', 'LEGACY_SCHEMA_CALLS_WITHHELD',
      'RECOMMENDED_COVERAGE_MODE', 'IN_FLIGHT_OVERSHOOT',
    ]) delete legacy[field];
    assert.notEqual(canonicalJson(legacy), finalRow.PAYLOAD_JSON);
    finalRow.PAYLOAD_JSON = canonicalJson(legacy);
    finalRow.PAYLOAD_HASH = sha256(finalRow.PAYLOAD_JSON);
    finalRow.SYNC_STATUS = 'Succeeded';
    const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
    deployment.REPORT_RECONCILIATION_STATUS = status;
    const originalFinal = structuredClone(finalRow);
    const finalCount = fixture.store.rows.get('AnalyticsSyncOutbox')
      .filter((row) => row.RECORD_TYPE === 'final_test_result').length;
    const operationCount = fixture.store.rows.get('CRMBillingOperations').length;

    await service.reconcileDeployment('deployment_A');
    const outboxCount = fixture.store.rows.get('AnalyticsSyncOutbox').length;
    await service.reconcileDeployment('deployment_A');
    assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
    assert.deepEqual(fixture.store.rows.get('AnalyticsSyncOutbox')
      .find((row) => row.ROWID === originalFinal.ROWID), originalFinal,
    'the actual terminal path must not enrich, repair, or requeue historical evidence');
    assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox').length, outboxCount);
    assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
      .filter((row) => row.RECORD_TYPE === 'final_test_result').length, finalCount);
    assert.equal(fixture.store.rows.get('CRMBillingOperations').length, operationCount);

    legacy.QUALIFIED_OPPORTUNITIES += 1;
    finalRow.PAYLOAD_JSON = canonicalJson(legacy);
    finalRow.PAYLOAD_HASH = sha256(finalRow.PAYLOAD_JSON);
    const conflicting = structuredClone(finalRow);
    await assert.rejects(service.reconcileDeployment('deployment_A'), {
      code: 'DURABLE_IDEMPOTENCY_CONFLICT',
    });
    assert.deepEqual(fixture.store.rows.get('AnalyticsSyncOutbox')
      .find((row) => row.ROWID === conflicting.ROWID), conflicting,
    'legacy compatibility never authorizes a changed original metric');
  }
});

test('integration: final reconciliation neither accepts nor requeues qualification rows', async () => {
  for (const corruptKey of [false, true]) {
    const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
    Object.assign(finalRow, { Status: 'Held', SYNC_STATUS: 'QualificationOnly' });
    if (corruptKey) finalRow.OUTBOX_KEY = 'd'.repeat(64);
    const before = structuredClone(fixture.store.rows.get('AnalyticsSyncOutbox'));
    await assert.rejects(service.reconcileDeployment('deployment_A'), {
      code: 'DURABLE_IDEMPOTENCY_CONFLICT',
    });
    assert.deepEqual(fixture.store.rows.get('AnalyticsSyncOutbox'), before);
  }
});

test('integration: a final report cannot rely on a single lookup or an unidentified row', async () => {
  for (const status of ['Completed', 'Pending']) {
    for (const missing of ['key', 'identity', 'rowId']) {
      const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
      const { store } = fixture;
      store.rows.get('RevenueDeskDeployments')[0].REPORT_RECONCILIATION_STATUS = status;
      if (missing === 'rowId') delete finalRow.ROWID;
      const before = structuredClone(finalRow);
      const unique = store.unique.bind(store);
      const byIdentity = store.uniqueOutboxProviderIdentity.bind(store);
      store.unique = async (table, column, value) => missing === 'key'
        && column === 'OUTBOX_KEY' && value === finalRow.OUTBOX_KEY ? null : unique(table, column, value);
      store.uniqueOutboxProviderIdentity = async (table, identity) => missing === 'identity'
        && identity.RECORD_TYPE === 'final_test_result' ? null : byIdentity(table, identity);
      await assert.rejects(service.reconcileDeployment('deployment_A'), {
        code: 'DURABLE_IDEMPOTENCY_CONFLICT',
      }, `${status} without ${missing}`);
      assert.deepEqual(store.rows.get('AnalyticsSyncOutbox')
        .filter((row) => row.RECORD_TYPE === 'final_test_result'), [before]);
    }
  }
});

test('integration: terminal replay rechecks a missing key once for a concurrent winner', async () => {
  const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
  const unique = fixture.store.unique.bind(fixture.store);
  let reads = 0;
  fixture.store.unique = async (table, column, value) => {
    if (column === 'OUTBOX_KEY' && value === finalRow.OUTBOX_KEY && ++reads === 1) return null;
    return unique(table, column, value);
  };
  assert.equal((await service.reconcileDeployment('deployment_A')).status, 'DeploymentReconciled');
  assert.equal(reads, 2);
});

test('integration: a repaired final row needs both current ownership reads before CRM work', async () => {
  for (const fault of ['missing', 'differentRow', 'qualification', 'staleFence']) {
    const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
    const { store } = fixture;
    store.rows.get('RevenueDeskDeployments')[0].REPORT_RECONCILIATION_STATUS = 'Pending';
    store.rows.set('CRMBillingOperations', []);
    const { OUTBOX_KEY: key, FENCE_VERSION: fence } = finalRow;
    finalRow.OUTBOX_KEY = 'd'.repeat(64);
    const byIdentity = store.uniqueOutboxProviderIdentity.bind(store);
    store.uniqueOutboxProviderIdentity = async (table, identity) => {
      const row = await byIdentity(table, identity);
      if (identity.RECORD_TYPE !== 'final_test_result' || row.OUTBOX_KEY !== key) return row;
      if (fault === 'missing') return null;
      if (fault === 'differentRow') return { ...row, ROWID: '999999' };
      if (fault === 'qualification') return { ...row, SYNC_STATUS: 'QualificationOnly' };
      return { ...row, FENCE_VERSION: fence };
    };
    await assert.rejects(service.reconcileDeployment('deployment_A'), {
      code: fault === 'staleFence' ? 'REPORT_RECONCILIATION_REQUIRED' : 'DURABLE_IDEMPOTENCY_CONFLICT',
    }, fault);
    assert.equal(finalRow.OUTBOX_KEY, key);
    assert.equal(finalRow.FENCE_VERSION, Number(fence) + 1);
    assert.equal(store.rows.get('CRMBillingOperations').length, 0, fault);
  }
});

test('integration: final artifact repair rechecks qualification at mutation time', async () => {
  const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
  finalRow.PAYLOAD_HASH = '0'.repeat(64);
  const held = { ...finalRow, SYNC_STATUS: 'QualificationOnly', Status: 'Held' };
  const mutate = fixture.store.mutate.bind(fixture.store);
  fixture.store.mutate = async (table, ...args) => {
    if (table === 'AnalyticsSyncOutbox') Object.assign(finalRow, held);
    return mutate(table, ...args);
  };
  await assert.rejects(service.reconcileDeployment('deployment_A'), {
    code: 'DURABLE_IDEMPOTENCY_CONFLICT',
  });
  assert.deepEqual(finalRow, held);
});

test('integration: final artifact reconciliation never overwrites a divergent payload', async () => {
  const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
  const divergent = JSON.parse(finalRow.PAYLOAD_JSON);
  divergent.QUALIFIED_OPPORTUNITIES += 1;
  finalRow.PAYLOAD_JSON = canonicalJson(divergent);
  finalRow.PAYLOAD_HASH = sha256(finalRow.PAYLOAD_JSON);
  finalRow.SYNC_STATUS = 'Succeeded';
  const before = structuredClone(finalRow);

  await assert.rejects(service.reconcileDeployment('deployment_A'), {
    code: 'DURABLE_IDEMPOTENCY_CONFLICT',
  });
  const after = fixture.store.rows.get('AnalyticsSyncOutbox')
    .find((row) => row.ROWID === before.ROWID);
  assert.deepEqual(after, before, 'conflicting payload remains untouched for operator review');
});

test('integration: final artifact reconciliation fails closed on ambiguous identity fallback', async () => {
  const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
  finalRow.OUTBOX_KEY = 'd'.repeat(64);
  const duplicate = {
    ...structuredClone(finalRow), OUTBOX_KEY: 'e'.repeat(64), ROWID: '999999',
  };
  fixture.store.rows.get('AnalyticsSyncOutbox').push(duplicate);
  const before = structuredClone(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result'));

  await assert.rejects(service.reconcileDeployment('deployment_A'), {
    code: 'AMBIGUOUS_DURABLE_OWNERSHIP',
  });
  assert.deepEqual(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result'), before,
  'ambiguous candidates remain untouched for operator review');
});

test('integration: exact final key cannot hide a corrupt-key duplicate identity', async () => {
  const { fixture, service, finalRow } = await reconciledTerminalAnalyticsFixture();
  const duplicate = {
    ...structuredClone(finalRow), OUTBOX_KEY: 'e'.repeat(64), ROWID: '999999',
  };
  fixture.store.rows.get('AnalyticsSyncOutbox').push(duplicate);
  const before = structuredClone(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result'));

  await assert.rejects(service.reconcileDeployment('deployment_A'), {
    code: 'AMBIGUOUS_DURABLE_OWNERSHIP',
  });
  assert.deepEqual(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result'), before,
  'the exact row and corrupt-key duplicate remain untouched for operator review');
});

test('integration: retry_scan recovers an AwaitingSettlement row after a lost terminal wakeup', async () => {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  const inbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_analyzed', 'lost_terminal_wakeup_A',
      inbound.body.call_inbound.metadata, 'A'),
    env: fixture.env,
  });
  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  fixture.clock.value = Date.parse(deployment.EXPIRES_AT);
  Object.assign(deployment, {
    TEST_STATUS: 'Completed', STOP_REASON: 'seven_day_limit_reached',
    STOPPED_AT: deployment.EXPIRES_AT,
    REPORT_RECONCILIATION_STATUS: 'AwaitingSettlement',
    REPORT_RECONCILIATION_VERSION: 1,
    UPDATED_AT: new Date(fixture.clock.value - 1000).toISOString(),
  });

  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk,
    environment: fixture.env,
    now: () => fixture.clock.value,
    storeFactory: () => fixture.store,
  });
  const result = await handler(retryJobRequest(fixture.env), retryJobContext());
  assert.equal(result.deployments.examined, 1);
  assert.equal(result.reportSummaries.examined, 1);
  assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
  assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 1);
  assert.equal(fixture.store.rows.get('CRMBillingOperations')[0].STATUS, 'completed');
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 1);
});

test('integration: documented Development hosts pass while a production-shaped host fails before SDK initialization', async () => {
  const alternateDevelopmentHost = 'revenue-desk-call-runtime.development.zohocatalyst.com';
  const alternate = runtimeFixture({ environment: { REVENUE_DESK_RUNTIME_HOST: alternateDevelopmentHost } });
  const accepted = await invoke(alternate.listener, { url: '/retell/inbound', payload: payloadInbound('A'),
    env: alternate.env, headers: { host: alternateDevelopmentHost } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.call_inbound.dynamic_variables.resolver_status, 'Resolved');

  const defaultTlsPort = runtimeFixture();
  const acceptedDefaultTlsPort = await invoke(defaultTlsPort.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: defaultTlsPort.env,
    headers: { host: `${defaultTlsPort.env.REVENUE_DESK_RUNTIME_HOST}:443` } });
  assert.equal(acceptedDefaultTlsPort.status, 200);
  assert.equal(acceptedDefaultTlsPort.body.call_inbound.dynamic_variables.resolver_status, 'Resolved');

  const fixture = runtimeFixture();
  const rejected = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'),
    env: fixture.env, headers: { host: 'revenue-desk-call-runtime.catalystserverless.com' } });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.code, 'CATALYST_HOST_MISMATCH');
  assert.equal(fixture.initialized, 0);

  for (const invalidAuthority of [
    `${fixture.env.REVENUE_DESK_RUNTIME_HOST}:80`,
    `${fixture.env.REVENUE_DESK_RUNTIME_HOST}:444`,
    `user@${fixture.env.REVENUE_DESK_RUNTIME_HOST}`,
    `${fixture.env.REVENUE_DESK_RUNTIME_HOST}/path`,
  ]) {
    const invalid = runtimeFixture();
    const result = await invoke(invalid.listener, { url: '/retell/inbound', payload: payloadInbound('A'),
      env: invalid.env, headers: { host: invalidAuthority } });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'CATALYST_HOST_MISMATCH');
    assert.equal(invalid.initialized, 0);
  }
});

test('integration: Catalyst platform environment and project identity fail closed before store or Mail use', async () => {
  const noHeader = runtimeFixture();
  const acceptedWithoutOptionalHeader = await invoke(noHeader.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: noHeader.env });
  assert.equal(acceptedWithoutOptionalHeader.status, 200);
  assert.equal(acceptedWithoutOptionalHeader.body.call_inbound.dynamic_variables.resolver_status, 'Resolved');

  const untrustedHeader = runtimeFixture();
  const acceptedWithUntrustedHeader = await invoke(untrustedHeader.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: untrustedHeader.env,
    headers: { 'x-zc-environment': 'Production' } });
  assert.equal(acceptedWithUntrustedHeader.status, 200);
  assert.equal(acceptedWithUntrustedHeader.body.call_inbound.dynamic_variables.resolver_status, 'Resolved');

  const productionSdk = runtimeFixture();
  productionSdk.app.config.environment = 'production';
  const rejectedProductionSdk = await invoke(productionSdk.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: productionSdk.env });
  assert.equal(rejectedProductionSdk.status, 503);
  assert.equal(rejectedProductionSdk.body.code, 'CATALYST_ENVIRONMENT_MISMATCH');
  assert.equal(productionSdk.store.rows.get('RevenueDeskCalls').length, 0);
  assert.equal(productionSdk.mailAccesses, 0);

  for (const environmentValue of ['', null, undefined, {}]) {
    const missingSdkEnvironment = runtimeFixture();
    missingSdkEnvironment.app.config.environment = environmentValue;
    const rejectedMissingSdkEnvironment = await invoke(missingSdkEnvironment.listener, {
      url: '/retell/inbound', payload: payloadInbound('A'), env: missingSdkEnvironment.env });
    assert.equal(rejectedMissingSdkEnvironment.status, 503);
    assert.equal(rejectedMissingSdkEnvironment.body.code, 'CATALYST_ENVIRONMENT_MISMATCH');
    assert.equal(missingSdkEnvironment.store.rows.get('RevenueDeskCalls').length, 0);
    assert.equal(missingSdkEnvironment.mailAccesses, 0);
  }

  const sdkMismatch = runtimeFixture();
  sdkMismatch.app.config.projectId = '999';
  const rejectedProject = await invoke(sdkMismatch.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: sdkMismatch.env });
  assert.equal(rejectedProject.status, 503);
  assert.equal(rejectedProject.body.code, 'CATALYST_PROJECT_MISMATCH');
  assert.equal(sdkMismatch.store.rows.get('RevenueDeskCalls').length, 0);
  assert.equal(sdkMismatch.mailAccesses, 0);

  const projectKeyMismatch = runtimeFixture();
  projectKeyMismatch.app.config.projectKey = 'invalid project key';
  const rejectedProjectKey = await invoke(projectKeyMismatch.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: projectKeyMismatch.env });
  assert.equal(rejectedProjectKey.status, 503);
  assert.equal(rejectedProjectKey.body.code, 'CATALYST_PROJECT_MISMATCH');
  assert.equal(projectKeyMismatch.store.rows.get('RevenueDeskCalls').length, 0);
  assert.equal(projectKeyMismatch.mailAccesses, 0);
});

test('integration: duplicate readiness token header fails closed', async () => {
  const fixture = runtimeFixture();
  const token = fixture.env.INTERNAL_READINESS_TOKEN;
  const rejected = await invoke(fixture.listener, { method: 'GET', url: '/internal/readiness', env: fixture.env,
    headers: { 'x-revenue-desk-readiness-token': token }, rawHeaders: [
      'host', fixture.env.REVENUE_DESK_RUNTIME_HOST,
      'x-revenue-desk-readiness-token', token,
      'x-revenue-desk-readiness-token', token,
    ] });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, 'INVALID_REQUEST_HEADER');
});

test('integration: gateway exposes only the three exact Advanced I/O routes', async () => {
  const fixture = runtimeFixture();
  const rejected = await invoke(fixture.listener, { url: '/retell/inbound?tenant=client_A',
    payload: payloadInbound('A'), env: fixture.env });
  assert.equal(rejected.status, 404);
  assert.equal(rejected.body.code, 'ROUTE_NOT_FOUND');
  assert.equal(fixture.initialized, 0);

  const approvalRoute = runtimeFixture();
  const approvalRejected = await invoke(approvalRoute.listener, {
    url: '/internal/approval', payload: {}, env: approvalRoute.env,
  });
  assert.equal(approvalRejected.status, 404);
  assert.equal(approvalRejected.body.code, 'ROUTE_NOT_FOUND');
  assert.equal(approvalRoute.initialized, 0);
});

test('integration: authenticated malformed event creates one replay-safe minimized quarantine receipt', async () => {
  const fixture = runtimeFixture();
  const malformed = { event: 'call_analyzed', call: { agent_id: 'agent_shared_free_test' } };
  const first = await invoke(fixture.listener, { url: '/retell/events', payload: malformed, env: fixture.env });
  const replay = await invoke(fixture.listener, { url: '/retell/events', payload: malformed, env: fixture.env });
  assert.equal(first.status, 400);
  assert.equal(replay.status, 400);
  const receipts = fixture.store.rows.get('RevenueDeskEventReceipts');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].STATUS, 'TerminalFailure');
  assert.equal(receipts[0].EVENT_DATA_JSON, '{}');
  assert.equal(JSON.stringify(receipts[0]).includes('agent_shared_free_test'), false);
});

test('integration: Catalyst retry job honors notification backoff and converges an explicit pre-send rejection', async () => {
  let sends = 0;
  const fixture = runtimeFixture({
    environment: { REVENUE_DESK_NOTIFICATION_MODE: 'send_development' },
    mailBehavior: async () => {
      sends += 1;
      if (sends === 1) {
        const error = new Error('synthetic retryable pre-send rejection');
        error.preSend = true;
        error.retryable = true;
        throw error;
      }
      return { isAsync: false, project_details: { id: 'synthetic-project' },
        from_email: 'verified-sender@example.invalid', to_email: ['a@example.invalid'] };
    },
  });
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'job_retry_A', inbound.body.call_inbound.metadata, 'A');
  assert.equal((await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env })).status, 200);
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  assert.equal(notification.STATUS, 'RetryRequired');
  assert.equal(notification.ATTEMPT_COUNT, 1);
  const context = retryJobContext({ closed: false, closeWithSuccess() { this.closed = true; } });
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk, environment: fixture.env,
    now: () => fixture.clock.value, storeFactory: () => fixture.store });
  assert.equal((await handler(retryJobRequest(fixture.env), context)).notifications.examined, 0);
  fixture.clock.value += 1000;
  const result = await handler(retryJobRequest(fixture.env), context);
  assert.equal(result.notifications.examined, 1);
  assert.equal(notification.STATUS, 'Sent');
  assert.equal(notification.ATTEMPT_COUNT, 2);
  assert.equal(notification.TEMPLATE_VERSION, 'free_test_call_summary_v2');
  assert.match(notification.PROVIDER_RESULT_REFERENCE, /^mail_[a-f0-9]{64}$/);
  assert.equal(sends, 2);
  assert.equal(fixture.store.rows.get('RevenueDeskCalls')[0].NOTIFICATION_STATE, 'Sent');
  assert.equal(context.closed, true);
});

test('integration: repeated retryable Mail rejections stop durably after the third attempt', async () => {
  let sends = 0;
  const fixture = runtimeFixture({
    environment: { REVENUE_DESK_NOTIFICATION_MODE: 'send_development' },
    mailBehavior: async () => {
      sends += 1;
      const error = new Error('synthetic repeated pre-send rejection');
      error.preSend = true;
      error.retryable = true;
      throw error;
    },
  });
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'job_terminal_A', inbound.body.call_inbound.metadata, 'A');
  assert.equal((await invoke(fixture.listener, { url: '/retell/events', payload: event,
    env: fixture.env })).status, 200);
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  assert.equal(notification.STATUS, 'RetryRequired');
  assert.equal(notification.ATTEMPT_COUNT, 1);

  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk,
    environment: fixture.env, now: () => fixture.clock.value,
    storeFactory: () => fixture.store });
  fixture.clock.value += 1000;
  assert.equal((await handler(retryJobRequest(fixture.env), retryJobContext()))
    .notifications.results[0].status, 'RetryRequired');
  assert.equal(notification.ATTEMPT_COUNT, 2);
  fixture.clock.value += 5000;
  assert.equal((await handler(retryJobRequest(fixture.env), retryJobContext()))
    .notifications.results[0].status, 'TerminalFailure');
  assert.equal(notification.STATUS, 'TerminalFailure');
  assert.equal(notification.ATTEMPT_COUNT, 3);
  assert.equal(notification.NEXT_ATTEMPT_AT, null);
  assert.equal(notification.LAST_ERROR_CODE, 'CATALYST_MAIL_RETRYABLE_REJECTION');
  assert.equal(call.NOTIFICATION_STATE, 'TerminalFailure');
  assert.equal(sends, 3);
  fixture.clock.value += 60_000;
  assert.equal((await handler(retryJobRequest(fixture.env), retryJobContext()))
    .notifications.examined, 0);
  assert.equal(sends, 3);
});

test('integration: transient pre-send reads remain retryable and invoke Mail only after recovery', async () => {
  let sends = 0;
  const fixture = runtimeFixture({
    mailBehavior: async () => {
      sends += 1;
      return { isAsync: false, project_details: { id: 'synthetic-project' },
        from_email: 'verified-sender@example.invalid', to_email: ['a@example.invalid'] };
    },
  });
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', 'notification_read_retry_A',
      inbound.body.call_inbound.metadata, 'A'), env: fixture.env });
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  Object.assign(notification, { STATUS: 'Pending', ATTEMPT_COUNT: 0, PROVIDER_CODE: 'NOT_ATTEMPTED',
    PROVIDER_RESULT_REFERENCE: null, SEND_TOKEN: null, LAST_ATTEMPT_AT: null,
    NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null });
  call.NOTIFICATION_STATE = 'Pending';

  const query = fixture.store.query.bind(fixture.store);
  let failCallRead = true;
  fixture.store.query = async (...args) => {
    if (failCallRead && args[0] === 'RevenueDeskCalls' && args[1] === 'CALL_KEY') {
      failCallRead = false;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'synthetic transient call read',
        { httpStatus: 503, retryable: true });
    }
    return query(...args);
  };
  const sendEnvironment = { ...fixture.env, REVENUE_DESK_NOTIFICATION_MODE: 'send_development' };
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk,
    environment: sendEnvironment, now: () => fixture.clock.value,
    storeFactory: () => fixture.store });
  const first = await handler(retryJobRequest(sendEnvironment), retryJobContext());
  assert.deepEqual(first.notifications.results,
    [{ status: 'RetryRequired', errorCode: 'CATALYST_QUERY_FAILED' }]);
  assert.equal(notification.STATUS, 'RetryRequired');
  assert.equal(notification.ATTEMPT_COUNT, 1);
  assert.equal(notification.NEXT_ATTEMPT_AT,
    new Date(fixture.clock.value + 1000).toISOString());
  assert.equal(notification.PROVIDER_CODE, 'NOT_ATTEMPTED');
  assert.equal(notification.LAST_ERROR_CODE, 'CATALYST_QUERY_FAILED');
  assert.equal(call.NOTIFICATION_STATE, 'RetryRequired');
  assert.equal(sends, 0);
  assert.equal(fixture.mailAccesses, 0);

  fixture.clock.value += 1000;
  const recovered = await handler(retryJobRequest(sendEnvironment), retryJobContext());
  assert.equal(recovered.notifications.results[0].status, 'Sent');
  assert.equal(notification.STATUS, 'Sent');
  assert.equal(notification.ATTEMPT_COUNT, 2);
  assert.equal(notification.PROVIDER_CODE, 'CATALYST_MAIL_ACCEPTED');
  assert.equal(call.NOTIFICATION_STATE, 'Sent');
  assert.equal(sends, 1);
  assert.equal(fixture.mailAccesses, 1);
});

test('integration: repeated pre-send read failures terminate without a provider invocation', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', 'notification_read_terminal_A',
      inbound.body.call_inbound.metadata, 'A'), env: fixture.env });
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  Object.assign(notification, { STATUS: 'Pending', ATTEMPT_COUNT: 0, PROVIDER_CODE: 'NOT_ATTEMPTED',
    PROVIDER_RESULT_REFERENCE: null, SEND_TOKEN: null, LAST_ATTEMPT_AT: null,
    NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null });
  call.NOTIFICATION_STATE = 'Pending';

  const query = fixture.store.query.bind(fixture.store);
  let failNextCallRead = false;
  fixture.store.query = async (...args) => {
    if (failNextCallRead && args[0] === 'RevenueDeskCalls' && args[1] === 'CALL_KEY') {
      failNextCallRead = false;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'synthetic persistent call read',
        { httpStatus: 503, retryable: true });
    }
    return query(...args);
  };
  const sendEnvironment = { ...fixture.env, REVENUE_DESK_NOTIFICATION_MODE: 'send_development' };
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk,
    environment: sendEnvironment, now: () => fixture.clock.value,
    storeFactory: () => fixture.store });
  for (const delay of [0, 1000, 5000]) {
    fixture.clock.value += delay;
    failNextCallRead = true;
    await handler(retryJobRequest(sendEnvironment), retryJobContext());
  }
  assert.equal(notification.STATUS, 'TerminalFailure');
  assert.equal(notification.ATTEMPT_COUNT, 3);
  assert.equal(notification.NEXT_ATTEMPT_AT, null);
  assert.equal(notification.PROVIDER_CODE, 'NOT_ATTEMPTED');
  assert.equal(notification.PROVIDER_RESULT_REFERENCE, null);
  assert.equal(notification.LAST_ERROR_CODE, 'CATALYST_QUERY_FAILED');
  assert.equal(call.NOTIFICATION_STATE, 'TerminalFailure');
  assert.equal(fixture.mailAccesses, 0);
  fixture.clock.value += 60_000;
  assert.equal((await handler(retryJobRequest(sendEnvironment), retryJobContext()))
    .notifications.examined, 0);
});

test('integration: stale Mail invocation becomes ambiguous in notification and call state without resending', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', 'stale_mail_A', inbound.body.call_inbound.metadata, 'A'),
    env: fixture.env });
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  Object.assign(notification, { STATUS: 'Sending', SEND_TOKEN: 'e'.repeat(32),
    LAST_ATTEMPT_AT: new Date(fixture.clock.value - 10_000).toISOString() });
  call.NOTIFICATION_STATE = 'Sending';
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk, environment: fixture.env,
    now: () => fixture.clock.value, storeFactory: () => fixture.store });
  const result = await handler(retryJobRequest(fixture.env), retryJobContext());
  assert.equal(result.notifications.staleSending, 1);
  assert.equal(notification.STATUS, 'Ambiguous');
  assert.equal(notification.SEND_TOKEN, null);
  assert.equal(call.NOTIFICATION_STATE, 'Ambiguous');
  assert.equal(fixture.mailAccesses, 0);
});

test('integration: a late Mail acceptance cannot override stale-send containment', async () => {
  let releaseAcceptance;
  let signalInvoked;
  let fakeSends = 0;
  const invoked = new Promise((resolve) => { signalInvoked = resolve; });
  const fixture = runtimeFixture({
    environment: { REVENUE_DESK_NOTIFICATION_MODE: 'send_development' },
    mailBehavior: () => {
      fakeSends += 1;
      signalInvoked();
      return new Promise((resolve) => {
        releaseAcceptance = () => resolve({ isAsync: false,
          project_details: { id: 'synthetic-project' },
          from_email: 'verified-sender@example.invalid', to_email: ['a@example.invalid'] });
      });
    },
  });
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'racing_mail_A',
    inbound.body.call_inbound.metadata, 'A');
  const processing = invoke(fixture.listener,
    { url: '/retell/events', payload: event, env: fixture.env });
  await invoked;
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  assert.equal(notification.STATUS, 'Sending');
  fixture.clock.value += fixture.config.mailTimeoutMs + 1;
  const recovery = createRuntimeService({ store: fixture.store, mailAdapter: {},
    config: fixture.config, now: () => fixture.clock.value });
  assert.equal((await recovery.retryDueNotifications()).staleSending, 1);
  assert.equal(notification.STATUS, 'Ambiguous');
  assert.equal(notification.SEND_TOKEN, null);
  releaseAcceptance();
  await processing;
  assert.equal(notification.STATUS, 'Ambiguous');
  assert.equal(notification.PROVIDER_RESULT_REFERENCE, null);
  assert.equal(fixture.store.rows.get('RevenueDeskCalls')[0].NOTIFICATION_STATE, 'Ambiguous');
  const report = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', fixture.clock.value);
  assert.equal(report.notificationStates.Ambiguous, 1);
  await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env });
  fixture.clock.value += 60_000;
  assert.equal((await recovery.retryDueNotifications()).examined, 0);
  assert.equal(fakeSends, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 1);
});

test('integration: signed provider artifacts are discarded while approved structured analysis survives', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'artifact_minimization_A',
    inbound.body.call_inbound.metadata, 'A', {
      callback_number_confirmed: true, request_kind: 'new_service_request', bookable_opportunity: true, office_follow_up_required: true,
    });
  const marker = 'synthetic-excluded-provider-artifact';
  Object.assign(event.call, {
    transcript: marker, transcript_object: [{ content: marker }],
    transcript_with_tool_calls: [{ role: 'tool_call_invocation', arguments: marker }],
    recording_url: `https://example.invalid/${marker}`,
    recording_multi_channel_url: `https://example.invalid/${marker}`,
    scrubbed_recording_url: `https://example.invalid/${marker}`,
    public_log_url: `https://example.invalid/${marker}`,
    retell_llm_dynamic_variables: { synthetic_private_context: marker },
    collected_dynamic_variables: { synthetic_private_context: marker },
  });
  event.call.call_analysis.call_summary = marker;
  const accepted = await invoke(fixture.listener, {
    url: '/retell/events', payload: event, env: fixture.env, processJobs: false,
  });
  assert.equal(accepted.status, 200);
  const receipt = fixture.store.rows.get('RevenueDeskEventReceipts')
    .find((row) => row.RECEIPT_KIND === 'provider_event');
  assert.deepEqual(fixture.jobQueue, [{ mode: 'process_event', event_key: receipt.EVENT_KEY }]);
  assert.equal(JSON.stringify([...fixture.store.rows]).includes(marker), false,
    'provider artifacts are discarded before worker dispatch');
  // Privacy-mode recording URLs can expire after ten minutes. The worker uses
  // the minimized receipt, so advancing a fake clock needs no URL or recovery.
  fixture.clock.value += 11 * 60_000;
  await fixture.listener.processQueuedJobs();
  assert.equal(fixture.workerErrors.length, 0);
  assert.equal(receipt.STATUS, 'Completed');
  assert.ok(Date.parse(receipt.PROCESSED_AT) - Date.parse(receipt.RECEIVED_AT) > 10 * 60_000);
  const canonical = JSON.parse(fixture.store.rows.get('RevenueDeskCalls')[0].CANONICAL_CALL_JSON);
  assert.equal(canonical.issueSummary, 'Leaking water heater');
  assert.equal(canonical.callbackNumber, '+15551110001');
  assert.equal(canonical.bookableOpportunity, true);
  assert.equal(canonical.officeFollowUpRequired, true);
  assert.equal(JSON.stringify([...fixture.store.rows]).includes(marker), false);
  assert.equal(JSON.stringify({ logs: fixture.logs, response: accepted.body }).includes(marker), false);
});

test('integration: receipt failure diagnostics are contained without changing retry or ambiguity state', async () => {
  const marker = 'synthetic-private-receipt-diagnostic';
  const cases = [
    { failure: Object.assign(new Error(marker), { code: `https://example.invalid/${marker}` }),
      status: 'TerminalFailure', errorCode: 'UNEXPECTED_ERROR' },
    { failure: Object.assign(new Error(marker), { code: 'SYNTHETIC_PRIVATE_CONTENT' }),
      status: 'TerminalFailure', errorCode: 'UNEXPECTED_ERROR' },
    { failure: new RevenueDeskError('CATALYST_QUERY_FAILED', marker,
      { httpStatus: 503, retryable: true }), status: 'RetryRequired', errorCode: 'CATALYST_QUERY_FAILED' },
    { failure: new RevenueDeskError('CATALYST_UPDATE_FAILED', marker,
      { httpStatus: 503, retryable: true, ambiguous: true }),
      status: 'ReconciliationRequired', errorCode: 'CATALYST_UPDATE_FAILED' },
  ];
  for (const { failure, status, errorCode } of cases) {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const query = fixture.store.query.bind(fixture.store);
    fixture.store.query = async (...args) => {
      if (args[0] === 'RevenueDeskDeployments' && args[1] === 'DEPLOYMENT_ID') throw failure;
      return query(...args);
    };
    const accepted = await invoke(fixture.listener, { url: '/retell/events', env: fixture.env,
      payload: eventPayload('call_ended', 'diagnostic_containment_A',
        inbound.body.call_inbound.metadata, 'A') });
    assert.equal(accepted.status, 200);
    assert.equal(fixture.workerErrors.length, 1);
    const receipt = fixture.store.rows.get('RevenueDeskEventReceipts')
      .find((row) => row.RECEIPT_KIND === 'provider_event');
    assert.equal(receipt.STATUS, status);
    assert.equal(receipt.LAST_ERROR_CODE, errorCode);
    assert.equal(receipt.NEXT_ATTEMPT_AT !== null, status === 'RetryRequired');
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    const diagnostic = fixture.logs.find(({ event }) => event === 'retell_event_failed');
    assert.equal(diagnostic.errorCode, errorCode);
    assert.equal(JSON.stringify({ rows: [...fixture.store.rows], logs: fixture.logs,
      response: accepted.body }).includes(marker), false);
  }
});

test('integration: Catalyst retry job replays a due minimized event receipt without raw provider payload', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_ended', 'event_job_retry_A', inbound.body.call_inbound.metadata, 'A');
  const query = fixture.store.query.bind(fixture.store);
  let failOnce = true;
  fixture.store.query = async (...args) => {
    if (failOnce && args[0] === 'RevenueDeskDeployments' && args[1] === 'DEPLOYMENT_ID') {
      failOnce = false;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'synthetic transient query',
        { httpStatus: 503, retryable: true });
    }
    return query(...args);
  };
  const failed = await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.status, 'Queued');
  const receipt = fixture.store.rows.get('RevenueDeskEventReceipts')
    .find((row) => row.RECEIPT_KIND === 'provider_event');
  assert.equal(receipt.STATUS, 'RetryRequired');
  assert.equal(JSON.parse(receipt.EVENT_DATA_JSON).numberLookupHash.startsWith('num_'), true);
  assert.equal(receipt.EVENT_DATA_JSON.includes('+1555'), false);
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk, environment: fixture.env,
    now: () => fixture.clock.value, storeFactory: () => fixture.store });
  assert.equal((await handler(retryJobRequest(fixture.env), retryJobContext())).events.examined, 0);
  fixture.clock.value += 1000;
  assert.equal((await handler(retryJobRequest(fixture.env), retryJobContext())).events.results[0].status, 'Completed');
  assert.equal(receipt.STATUS, 'Completed');
  assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
});

test('integration: retry Job durably terminates an unreadable claimed event receipt', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_ended', 'event_job_invalid_A',
    inbound.body.call_inbound.metadata, 'A');
  const query = fixture.store.query.bind(fixture.store);
  let failOnce = true;
  fixture.store.query = async (...args) => {
    if (failOnce && args[0] === 'RevenueDeskDeployments' && args[1] === 'DEPLOYMENT_ID') {
      failOnce = false;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'synthetic transient query',
        { httpStatus: 503, retryable: true });
    }
    return query(...args);
  };
  await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env });
  const receipt = fixture.store.rows.get('RevenueDeskEventReceipts')
    .find((row) => row.RECEIPT_KIND === 'provider_event');
  receipt.EVENT_DATA_JSON = '{';
  fixture.clock.value += 1000;
  const handler = createWorkerJobHandler({ catalystSdk: fixture.catalystSdk, environment: fixture.env,
    now: () => fixture.clock.value, storeFactory: () => fixture.store });
  const result = await handler(retryJobRequest(fixture.env), retryJobContext());
  assert.deepEqual(result.events.results,
    [{ status: 'TerminalFailure', errorCode: 'CONFIGURATION_UNAVAILABLE' }]);
  assert.equal(receipt.STATUS, 'TerminalFailure');
  assert.equal(receipt.LEASE_TOKEN, null);
  assert.equal(receipt.LAST_ERROR_CODE, 'CONFIGURATION_UNAVAILABLE');
});

test('integration: canonical-table report query and CSV remain client partitioned and value-evidence explicit', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env });
  const event = eventPayload('call_analyzed', 'report_A', inbound.body.call_inbound.metadata, 'A', {
    outcome: 'urgent_potential_job', urgency: 'urgent',
    request_kind: 'new_service_request', bookable_opportunity: true, office_follow_up_required: true,
    workflow_failure_code: 'office_queue_unavailable',
    workflow_failure_text: 'The synthetic office queue was unavailable.',
    value_evidence_class: 'customer_supplied_estimate', value_minor_units: 12500, value_currency: 'USD',
  });
  // Provider connected duration is authoritative and intentionally differs from the wall-clock timestamps.
  event.call.duration_ms = 45_000;
  await invoke(fixture.listener, { url: '/retell/events', payload: event, env: fixture.env });
  const completed = fixture.store.rows.get('RevenueDeskCalls')[0];
  fixture.store.rows.get('RevenueDeskCalls').push({ ...structuredClone(completed), ROWID: '999',
    CALL_KEY: `call_${'f'.repeat(64)}`, CORRELATION_ID: `corr_${'f'.repeat(32)}`,
    HANDLED_RECORDED: false, OUTCOME: 'unresolved', PROCESSING_STATE: 'AwaitingAnalysis',
    NOTIFICATION_STATE: null,
    CANONICAL_CALL_JSON: JSON.stringify({ ...JSON.parse(completed.CANONICAL_CALL_JSON),
      callKey: `call_${'f'.repeat(64)}`, correlationId: `corr_${'f'.repeat(32)}`,
      outcome: 'unresolved', urgency: 'unknown', bookableOpportunity: null,
      officeFollowUpRequired: null }) });
  const report = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', fixture.clock.value);
  assert.equal(report.clientId, 'client_A');
  assert.equal(report.metrics.totalCallsHandled, 1);
  assert.equal(report.metrics.urgentPotentialJobs, 1);
  assert.equal(report.metrics.potentialJobs, 0);
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.callsCaptured, 1);
  assert.equal(report.actualAverageCallDurationSeconds, 45);
  assert.equal(report.qualifiedOpportunities, 1);
  assert.equal(report.existingCustomerCalls, 0);
  assert.equal(report.outOfAreaOrWrongFitCalls, 0);
  assert.equal(report.urgentRequests, 1);
  assert.equal(report.bookableOpportunities, 1);
  assert.equal(report.officeFollowUpCalls, 1);
  assert.equal(report.observedWorkflowFailures, 1);
  assert.equal(report.recommendedPaidCoverage, 'After Hours Only');
  assert.equal(report.expectedMonthlyConnectedMinutesMin, 10.5);
  assert.equal(report.expectedMonthlyConnectedMinutesMax, 11.63);
  assert.match(report.expectedMonthlyConnectedMinutesMethodology,
    /observed handled connected minutes.*28 and 31/i);
  assert.equal(report.testStart, '2026-08-20T12:00:00.000Z');
  assert.equal(report.testEnd, null);
  assert.equal(report.testEndReason, null);
  assert.equal(report.callsRemaining, 24);
  assert.equal(report.limitReached, false);
  assert.equal(report.inFlightOvershoot, 0);
  assert.equal(report.durationEvidenceComplete, true);
  assert.equal(report.structuredAnalysisComplete, true);
  assert.equal(report.legacySchemaCallsWithheld, 0);
  assert.equal(report.durationWithheldCalls, 0);
  assert.equal(report.dataConfidenceNotes.length, 8);
  assert.match(report.dataConfidenceNotes.join(' '), /0.75 observed minutes across 2 elapsed approved test days/);
  assert.match(report.dataConfidenceNotes.join(' '), /source-qualified per call/);
  const reportedCall = report.calls.find(({ outcome }) => outcome === 'urgent_potential_job');
  assert.equal(reportedCall.callDurationSeconds, 45);
  assert.equal(reportedCall.bookableOpportunity, true);
  assert.equal(reportedCall.officeFollowUpRequired, true);
  assert.equal(reportedCall.workflowFailureCode, 'office_queue_unavailable');
  assert.equal(reportedCall.analysisEvidenceComplete, true);
  assert.equal(reportedCall.evidenceWithheldReason, null);
  assert.equal(Object.hasOwn(reportedCall, 'workflowFailureText'), false);
  assert.equal(Object.hasOwn(reportedCall, 'callbackNumber'), false);
  assert.equal(Object.hasOwn(reportedCall, 'callerName'), false);
  assert.equal(Object.hasOwn(reportedCall, 'issueSummary'), false);
  assert.equal(Object.hasOwn(reportedCall, 'cityOrZip'), false);
  assert.equal(Object.hasOwn(reportedCall, 'specificPersonRequested'), false);
  assert.equal(reportedCall.valueEvidenceClass, 'customer_supplied_estimate');
  assert.equal(report.notificationStates.DryRunRecorded, 1);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /numberLookupHash|recording|transcript|\+15550000001/);
  assert.doesNotMatch(serialized, /\+15551110001|Caller A|Leaking water heater|Lenexa/);
  const csv = reportToCsv(report);
  const [header, summary, ...callRows] = csv.split('\r\n');
  assert.match(header, /^recordType,clientId,deploymentId,configurationVersionId,configurationVersion,engagementType,capabilityProfile,coverageMode,/);
  assert.match(summary, /^summary,client_A,deployment_A,configuration_version_A,cfg_A_v1,free_test,call_gap_monitor_v1,AfterHoursOnly,1,0,1,/);
  assert.equal(callRows.length, report.calls.length);
  assert.ok(callRows.every((row) => row.startsWith(
    'call,client_A,deployment_A,configuration_version_A,cfg_A_v1,free_test,call_gap_monitor_v1,',
  )));
  assert.match(summary, /DryRunRecorded/);
  assert.match(header, /actualAverageCallDurationSeconds,qualifiedOpportunities/);
  assert.match(header, /recommendedPaidCoverage,expectedMonthlyConnectedMinutesMin/);
  assert.match(header, /bookableOpportunity,officeFollowUpRequired,analysisEvidenceComplete/);
  assert.match(csv, /urgent_potential_job/);
  assert.match(csv, /office_queue_unavailable/);
  assert.doesNotMatch(csv, /\+15550000001|\+15551110001|Caller A|Leaking water heater|Lenexa|numberLookupHash|recording|transcript/);
  assert.doesNotMatch(csv, /client_B|Synthetic Plumbing B/);

  const completedPeriod = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', Date.parse(report.testExpiresAt));
  assert.equal(completedPeriod.testEnd, report.testExpiresAt);
  assert.equal(completedPeriod.testEndReason, 'Seven-Day Limit Reached');
  assert.equal(completedPeriod.testPeriodProgress, 1);
  assert.equal(completedPeriod.expectedMonthlyConnectedMinutesMin, 3);
  assert.equal(completedPeriod.expectedMonthlyConnectedMinutesMax, 3.32);
});

test('integration: only a terminal authoritative report emits one immutable sanitized final-test fact', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  await invoke(fixture.listener, {
    url: '/retell/events',
    payload: eventPayload('call_analyzed', 'final_report_A',
      inbound.body.call_inbound.metadata, 'A', {
        outcome: 'potential_job', request_kind: 'new_service_request', bookable_opportunity: true,
        office_follow_up_required: true,
        workflow_failure_code: null, workflow_failure_text: null,
      }),
    env: fixture.env,
  });
  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk,
    environment: fixture.env,
    now: () => fixture.clock.value,
    storeFactory: () => fixture.store,
  });
  const request = retryJobRequest(fixture.env, {
    mode: 'rebuild_report', deployment_id: 'deployment_A',
  });
  await handler(request, retryJobContext());
  assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 0);

  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  await handler(request, retryJobContext());
  await handler(request, retryJobContext());
  const finalRows = fixture.store.rows.get('AnalyticsSyncOutbox')
    .filter((row) => row.RECORD_TYPE === 'final_test_result');
  assert.equal(finalRows.length, 1);
  const parsed = parseOutboxRow(finalRows[0], 'development');
  assert.deepEqual({
    endedAt: parsed.fact.TEST_ENDED_AT,
    endReason: parsed.fact.TEST_END_REASON,
    calls: parsed.fact.CALLS_CAPTURED,
    opportunities: parsed.fact.QUALIFIED_OPPORTUNITIES,
  }, {
    endedAt: '2026-08-27T12:00:00.000Z',
    endReason: 'seven_day_limit_reached',
    calls: 1,
    opportunities: 1,
  });
  assert.equal(parsed.fact.RECORD_KEY, parsed.fact.DEPLOYMENT_KEY);
  assert.equal(parsed.fact.ENGAGEMENT_TYPE, 'free_test');
  assert.equal(parsed.fact.DURATION_EVIDENCE_COMPLETE, true);
  assert.equal(parsed.fact.ANALYSIS_EVIDENCE_COMPLETE, true);
  assert.doesNotMatch(finalRows[0].PAYLOAD_JSON,
    /Caller|Synthetic Plumbing|\+1555|email|transcript|recording|secret/i);
});

test('integration: report classifications distinguish existing-customer and wrong-fit calls', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  for (const [callId, data] of [
    ['report_existing_A', { outcome: 'existing_customer', customer_type: 'existing',
      office_follow_up_required: true }],
    ['report_out_of_area_A', { outcome: 'out_of_area' }],
    ['report_unsupported_A', { outcome: 'unsupported_service' }],
  ]) {
    const response = await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', callId,
        inbound.body.call_inbound.metadata, 'A', data), env: fixture.env });
    assert.equal(response.status, 200);
  }
  const report = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', fixture.clock.value);
  assert.equal(report.callsCaptured, 3);
  assert.equal(report.qualifiedOpportunities, 0);
  assert.equal(report.existingCustomerCalls, 1);
  assert.equal(report.outOfAreaOrWrongFitCalls, 2);
  assert.equal(report.urgentRequests, 0);
  assert.equal(report.bookableOpportunities, null);
  assert.equal(report.officeFollowUpCalls, null);
  assert.equal(report.structuredAnalysisComplete, false);
  assert.equal(report.observedWorkflowFailures, null);
  assert.equal(report.recommendedPaidCoverage, 'After Hours Only');
  assert.equal(report.actualAverageCallDurationSeconds, 60);
  assert.equal(report.expectedMonthlyConnectedMinutesMin, 42);
  assert.equal(report.expectedMonthlyConnectedMinutesMax, 46.5);
});

test('integration: canonical JSON tenant conflicts fail before notification preparation or reporting', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', 'canonical_conflict_A',
      inbound.body.call_inbound.metadata, 'A'), env: fixture.env });
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  call.CANONICAL_CALL_JSON = JSON.stringify({ ...JSON.parse(call.CANONICAL_CALL_JSON),
    clientId: 'client_B' });
  const corruptedCall = structuredClone(call);
  const countBefore = fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT;
  const conflictedEvent = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', 'canonical_conflict_A',
      inbound.body.call_inbound.metadata, 'A'), env: fixture.env });
  assert.equal(conflictedEvent.status, 200);
  assert.equal(conflictedEvent.body.status, 'Queued');
  assert.equal(fixture.workerErrors.at(-1).code, 'CALL_OWNERSHIP_UNRESOLVED');
  assert.deepEqual(call, corruptedCall);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, countBefore);
  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  Object.assign(notification, { STATUS: 'Pending', NEXT_ATTEMPT_AT: null });
  let prepares = 0;
  let sends = 0;
  const handler = createWorkerJobHandler({
    catalystSdk: fixture.catalystSdk, environment: fixture.env,
    now: () => fixture.clock.value, storeFactory: () => fixture.store,
    mailFactory: () => ({
      prepare() { prepares += 1; throw new Error('must remain unreachable'); },
      async notify() { sends += 1; throw new Error('must remain unreachable'); },
    }),
  });
  const retry = await handler(retryJobRequest(fixture.env), retryJobContext());
  assert.deepEqual(retry.notifications.results,
    [{ status: 'ReconciliationRequired', errorCode: 'CALL_OWNERSHIP_UNRESOLVED' }]);
  assert.equal(retry.notifications.reconciliationRequired, 1);
  assert.equal(prepares, 0);
  assert.equal(sends, 0);
  assert.equal(notification.STATUS, 'ReconciliationRequired');
  assert.equal(notification.LAST_ERROR_CODE, 'CALL_OWNERSHIP_UNRESOLVED');
  assert.equal(call.NOTIFICATION_STATE, 'ReconciliationRequired');
  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_OWNERSHIP_CONFLICT' },
  );
});

test('integration: engagement, capability, and immutable configuration identity cannot cross call ownership', async () => {
  for (const [field, value] of [
    ['ENGAGEMENT_TYPE', 'paid_service'],
    ['CAPABILITY_PROFILE', 'launch_v1'],
    ['CONFIGURATION_VERSION_ID', 'configuration_version_conflict'],
  ]) {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    await invoke(fixture.listener, { url: '/retell/events',
      payload: eventPayload('call_analyzed', `attribution_${field}`, inbound.body.call_inbound.metadata, 'A'),
      env: fixture.env });
    fixture.store.rows.get('RevenueDeskCalls')[0][field] = value;
    await assert.rejects(queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value), { code: 'REPORT_OWNERSHIP_CONFLICT' });
  }
});

test('integration: reports fail closed on client, count, or notification reconciliation drift', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', 'report_reconcile_A',
      inbound.body.call_inbound.metadata, 'A', {
        value_evidence_class: 'customer_supplied_estimate',
        value_minor_units: 10_000, value_currency: 'USD',
      }), env: fixture.env });

  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_B', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_OWNERSHIP_CONFLICT' },
  );

  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  const originalOutcome = call.OUTCOME;
  call.OUTCOME = 'spam';
  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' },
  );
  call.OUTCOME = originalOutcome;

  const originalCanonical = call.CANONICAL_CALL_JSON;
  const absentProvenance = JSON.parse(originalCanonical);
  delete absentProvenance.value.source;
  call.CANONICAL_CALL_JSON = JSON.stringify(absentProvenance);
  const legacyAuthorized = await queryClientReport(fixture.store, fixture.config,
    'client_A', 'deployment_A', fixture.clock.value);
  assert.equal(legacyAuthorized.calls[0].valueEvidenceClass, 'customer_supplied_estimate');
  assert.equal(legacyAuthorized.calls[0].bookableOpportunity, null);
  assert.equal(legacyAuthorized.calls[0].officeFollowUpRequired, null);
  assert.equal(legacyAuthorized.structuredAnalysisComplete, false);
  assert.equal(legacyAuthorized.bookableOpportunities, null);
  assert.equal(legacyAuthorized.officeFollowUpCalls, null);

  for (const corrupted of [
    { ...absentProvenance, customerType: 'unreviewed_type' },
    { ...absentProvenance, sensitiveDataMinimized: true },
    { ...absentProvenance, urgency: 'urgent' },
    { ...absentProvenance, value: { ...absentProvenance.value,
      evidenceClass: 'confirmed_revenue' } },
    { ...absentProvenance, value: { ...absentProvenance.value,
      source: 'verified_downstream' } },
    { ...absentProvenance, value: { evidenceClass: 'confirmed_revenue',
      valueMinorUnits: 10_000, currency: 'USD', methodId: null, methodVersion: null,
      source: 'verified_downstream' } },
    { ...absentProvenance, value: { evidenceClass: 'internal_estimate_with_method',
      valueMinorUnits: 10_000, currency: 'USD', methodId: 'unapproved', methodVersion: 'v1',
      source: 'server_method' } },
    { ...absentProvenance, value: { ...absentProvenance.value,
      unreviewedProvenance: 'untrusted' } },
  ]) {
    call.CANONICAL_CALL_JSON = JSON.stringify(corrupted);
    await assert.rejects(
      queryClientReport(fixture.store, fixture.config,
        'client_A', 'deployment_A', fixture.clock.value),
      { code: 'REPORT_DATA_INVALID' },
    );
  }
  call.CANONICAL_CALL_JSON = originalCanonical;

  call.HANDLED_RECORDED = false;
  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' },
  );
  call.HANDLED_RECORDED = true;

  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  const countedCallKeys = deployment.COUNTED_CALL_KEYS_JSON;
  deployment.COUNTED_CALL_KEYS_JSON = JSON.stringify([`call_${'e'.repeat(64)}`]);
  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' },
  );
  deployment.COUNTED_CALL_KEYS_JSON = countedCallKeys;

  const notification = fixture.store.rows.get('RevenueDeskNotifications')[0];
  notification.STATUS = 'RetryRequired';
  await assert.rejects(
    queryClientReport(fixture.store, fixture.config,
      'client_A', 'deployment_A', fixture.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' },
  );
});

test('integration: later analysis cannot overwrite a corrupted canonical tenant binding', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
    payload: payloadInbound('A'), env: fixture.env });
  const metadata = inbound.body.call_inbound.metadata;
  const callId = 'canonical_overwrite_A';
  assert.equal((await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_ended', callId, metadata, 'A'), env: fixture.env })).status, 200);
  const call = fixture.store.rows.get('RevenueDeskCalls')[0];
  call.CANONICAL_CALL_JSON = JSON.stringify({ ...JSON.parse(call.CANONICAL_CALL_JSON),
    deploymentId: 'deployment_B' });

  const analyzed = await invoke(fixture.listener, { url: '/retell/events',
    payload: eventPayload('call_analyzed', callId, metadata, 'A'), env: fixture.env });
  assert.equal(analyzed.status, 200);
  assert.equal(analyzed.body.status, 'Queued');
  assert.equal(fixture.workerErrors.at(-1).code, 'CALL_OWNERSHIP_UNRESOLVED');
  assert.equal(JSON.parse(call.CANONICAL_CALL_JSON).deploymentId, 'deployment_B');
  assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
  assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
  assert.equal(fixture.store.rows.get('RevenueDeskEventReceipts').at(-1).STATUS, 'TerminalFailure');
});

test('integration: event retry lanes are provider-bounded, due-ordered, and fair around poison', async () => {
  const fixture = runtimeFixture();
  const inbound = await invoke(fixture.listener, {
    url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
  });
  for (let index = 0; index < 7; index += 1) {
    await invoke(fixture.listener, {
      url: '/retell/events',
      payload: eventPayload('call_ended', `bounded_event_lane_${index}`,
        inbound.body.call_inbound.metadata, 'A'),
      env: fixture.env,
      processJobs: false,
    });
  }
  const receipts = fixture.store.rows.get('RevenueDeskEventReceipts')
    .filter((row) => row.RECEIPT_KIND === 'provider_event');
  const timestamp = (offset) => new Date(fixture.clock.value + offset).toISOString();
  receipts.forEach((row, index) => Object.assign(row, {
    STATUS: index < 4 ? 'Pending' : index === 4 ? 'Queued'
      : index === 5 ? 'RetryRequired' : 'Processing',
    RECEIVED_AT: timestamp(-7000 + index * 500),
    PROCESSED_AT: null,
    LEASE_TOKEN: null,
    LEASE_EXPIRES_AT: index === 6 ? timestamp(-2000) : null,
    NEXT_ATTEMPT_AT: index === 5 ? timestamp(-3000) : null,
  }));
  receipts[6].LEASE_TOKEN = 'a'.repeat(32);
  receipts[0].EVENT_DATA_JSON = '{';

  const query = fixture.store.query.bind(fixture.store);
  fixture.store.query = async (...args) => {
    if (args[0] === 'RevenueDeskEventReceipts' && args[1] === 'STATUS') {
      throw new Error('event retry candidates must use queryBounded');
    }
    return query(...args);
  };
  const service = createRuntimeService({
    store: fixture.store,
    mailAdapter: {},
    config: fixture.config,
    now: () => fixture.clock.value,
  });
  const result = await service.retryDueEvents(4);
  assert.equal(result.examined, 4);
  assert.deepEqual(result.results.map((item) => item.status).sort(),
    ['Completed', 'Completed', 'Completed', 'TerminalFailure']);
  assert.equal(receipts[0].STATUS, 'TerminalFailure');
  assert.equal(receipts[4].STATUS, 'Completed');
  assert.equal(receipts[5].STATUS, 'Completed');
  assert.equal(receipts[6].STATUS, 'Completed');
  assert.equal(receipts.slice(1, 4).every((row) => row.STATUS === 'Pending'), true,
    'the busy Pending lane cannot consume another lane\'s reserved capacity');
  assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 3);
});

test('integration: notification retry lanes contain poison without starving stale or retry work', async () => {
  const fixture = runtimeFixture();
  for (let index = 0; index < 4; index += 1) {
    const inbound = await invoke(fixture.listener, {
      url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
    });
    await invoke(fixture.listener, {
      url: '/retell/events',
      payload: eventPayload('call_analyzed', `bounded_notification_lane_${index}`,
        inbound.body.call_inbound.metadata, 'A'),
      env: fixture.env,
    });
  }
  const notifications = fixture.store.rows.get('RevenueDeskNotifications');
  const calls = fixture.store.rows.get('RevenueDeskCalls');
  const timestamp = (offset) => new Date(fixture.clock.value + offset).toISOString();
  Object.assign(notifications[0], {
    STATUS: 'Pending', CREATED_AT: 'not-a-timestamp', NEXT_ATTEMPT_AT: null,
    SEND_TOKEN: null,
  });
  calls[0].NOTIFICATION_STATE = 'Pending';
  Object.assign(notifications[1], {
    STATUS: 'Pending', CREATED_AT: timestamp(-4000), NEXT_ATTEMPT_AT: null,
    SEND_TOKEN: null,
  });
  calls[1].NOTIFICATION_STATE = 'Pending';
  Object.assign(notifications[2], {
    STATUS: 'RetryRequired', NEXT_ATTEMPT_AT: timestamp(-3000), SEND_TOKEN: null,
  });
  calls[2].NOTIFICATION_STATE = 'RetryRequired';
  Object.assign(notifications[3], {
    STATUS: 'Sending', LAST_ATTEMPT_AT: timestamp(-10_000),
    SEND_TOKEN: 'b'.repeat(32), NEXT_ATTEMPT_AT: null,
  });
  calls[3].NOTIFICATION_STATE = 'Sending';

  const query = fixture.store.query.bind(fixture.store);
  fixture.store.query = async (...args) => {
    if (args[0] === 'RevenueDeskNotifications' && args[1] === 'STATUS') {
      throw new Error('notification retry candidates and counts must use queryBounded');
    }
    return query(...args);
  };
  const service = createRuntimeService({
    store: fixture.store,
    mailAdapter: new CatalystMailAdapter({ app: fixture.app, config: fixture.config }),
    config: fixture.config,
    now: () => fixture.clock.value,
  });
  const first = await service.retryDueNotifications(3);
  assert.equal(first.examined, 2);
  assert.equal(first.staleSending, 1);
  assert.deepEqual(first.results.map((item) => item.status).sort(),
    ['DryRunRecorded', 'ReconciliationRequired']);
  assert.equal(first.reconciliationRequired, 2);
  assert.equal(first.reconciliationRequiredCapped, false);
  assert.equal(notifications[0].STATUS, 'ReconciliationRequired');
  assert.equal(notifications[1].STATUS, 'Pending');
  assert.equal(notifications[2].STATUS, 'DryRunRecorded');
  assert.equal(notifications[3].STATUS, 'Ambiguous');
  const second = await service.retryDueNotifications(3);
  assert.equal(second.examined, 1);
  assert.equal(notifications[1].STATUS, 'DryRunRecorded');
  assert.equal(fixture.mailAccesses, 0);
});

test('integration: CRM report-summary poison rotates fairly across every lane with a five-row cap', async () => {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  let dispatchCalls = 0;
  const service = createRuntimeService({
    store: fixture.store,
    mailAdapter: {},
    crmSummaryDispatcher: { async dispatch() { dispatchCalls += 1; } },
    config: fixture.config,
    now: () => fixture.clock.value,
  });
  await service.reconcileDueDeployments(25);
  const template = structuredClone(fixture.store.rows.get('CRMBillingOperations')[0]);
  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  Object.assign(deployment, {
    TEST_STATUS: 'Scheduled', STOP_REASON: null, STOPPED_AT: null,
    REPORT_RECONCILIATION_STATUS: 'NotRequired', REPORT_RECONCILIATION_VERSION: 0,
  });
  const statuses = ['processing', 'reconciliation_required', 'pending'];
  const poisonRows = [];
  let sequence = 1;
  for (const status of statuses) {
    for (let index = 0; index < 2; index += 1) {
      poisonRows.push({
        ...structuredClone(template),
        ROWID: String(fixture.store.nextRowId++),
        OPERATION_KEY: sequence.toString(16).padStart(64, '0'),
        OPERATION_PAYLOAD_JSON: '{',
        STATUS: status,
        LAST_OUTCOME: status === 'pending'
          ? 'report_summary_pending' : 'report_summary_readback_required',
        OPERATION_VERSION: 1,
        CREATED_AT: new Date(fixture.clock.value - 3000 + index * 1000).toISOString(),
        UPDATED_AT: new Date(fixture.clock.value - 2000 + index * 1000).toISOString(),
      });
      sequence += 1;
    }
  }
  fixture.store.rows.set('CRMBillingOperations', poisonRows);

  const capped = await service.runRetryJob(25);
  assert.equal(capped.reportSummaries.examined, 5,
    'the release contract permits at most five CRM calls per retry scan');
  assert.equal(dispatchCalls, 0);

  poisonRows.forEach((row, index) => Object.assign(row, {
    OPERATION_VERSION: 1,
    UPDATED_AT: new Date(fixture.clock.value - 2000 + (index % 2) * 1000).toISOString(),
  }));
  const first = await service.runRetryJob(3);
  assert.equal(first.reportSummaries.examined, 3);
  for (const status of statuses) {
    const lane = poisonRows.filter((row) => row.STATUS === status);
    assert.equal(Number(lane[0].OPERATION_VERSION), 2);
    assert.equal(Number(lane[1].OPERATION_VERSION), 1);
  }

  fixture.clock.value += 10;
  const second = await service.runRetryJob(3);
  assert.equal(second.reportSummaries.examined, 3);
  for (const status of statuses) {
    const lane = poisonRows.filter((row) => row.STATUS === status);
    assert.equal(Number(lane[1].OPERATION_VERSION), 2,
      `later ${status} backlog must progress after the first poison attempt`);
  }

  fixture.clock.value += 10;
  for (const status of statuses) {
    poisonRows.push({
      ...structuredClone(template),
      ROWID: String(fixture.store.nextRowId++),
      OPERATION_KEY: sequence.toString(16).padStart(64, '0'),
      OPERATION_PAYLOAD_JSON: '{', STATUS: status,
      LAST_OUTCOME: status === 'pending'
        ? 'report_summary_pending' : 'report_summary_readback_required',
      OPERATION_VERSION: 1,
      CREATED_AT: new Date(fixture.clock.value).toISOString(),
      UPDATED_AT: new Date(fixture.clock.value).toISOString(),
    });
    sequence += 1;
  }
  const third = await service.runRetryJob(3);
  assert.equal(third.reportSummaries.examined, 3);
  for (const status of statuses) {
    const lane = poisonRows.filter((row) => row.STATUS === status);
    assert.equal(Number(lane[0].OPERATION_VERSION), 3,
      `examined ${status} poison must retry despite continuous new version-one arrivals`);
    assert.equal(lane[0].OPERATION_PAYLOAD_JSON, '{');
    assert.equal(lane[0].STATUS, status);
  }
  assert.equal(dispatchCalls, 0);
});

test('integration: a completed CRM report-summary operation is never dispatched twice', async () => {
  const fixture = runtimeFixture();
  fixture.store.rows.set('RevenueDeskDeployments', fixture.store.rows.get('RevenueDeskDeployments')
    .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.store.rows.set('RevenueDeskConfigurationVersions',
    fixture.store.rows.get('RevenueDeskConfigurationVersions')
      .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
  fixture.clock.value = Date.parse('2026-08-27T12:00:00.000Z');
  const dispatched = [];
  const service = createRuntimeService({
    store: fixture.store,
    mailAdapter: {},
    crmSummaryDispatcher: { async dispatch(_dealId, operationKey) {
      dispatched.push(operationKey);
      await fixture.store.mutate(
        'CRMBillingOperations', 'OPERATION_KEY', operationKey, 'OPERATION_VERSION',
        (current) => ({ STATUS: 'completed',
          LAST_OUTCOME: 'report_summary_readback_confirmed',
          UPDATED_AT: new Date(Date.parse(current.UPDATED_AT) + 1).toISOString() }),
      );
    } },
    config: fixture.config,
    now: () => fixture.clock.value,
  });
  await service.runRetryJob(25);
  await service.runRetryJob(25);
  assert.equal(dispatched.length, 1);
  assert.equal(fixture.store.rows.get('CRMBillingOperations')[0].STATUS, 'completed');
});

test('integration: readiness is query-bounded and fails closed on capped or malformed state', async () => {
  const malformed = runtimeFixture();
  const malformedRows = malformed.store.rows.get('RevenueDeskDeployments');
  malformedRows[0].TEST_STATUS = 'Unknown';
  Object.assign(malformedRows[1], {
    TEST_STATUS: 'Completed', REPORT_RECONCILIATION_STATUS: 'Invalid',
    REPORT_RECONCILIATION_VERSION: 1,
  });
  const malformedService = createRuntimeService({
    store: malformed.store, mailAdapter: {}, config: malformed.config,
    now: () => malformed.clock.value,
  });
  const malformedReadiness = await malformedService.readiness();
  assert.equal(malformedReadiness.activeDeploymentCount, 0);
  assert.equal(malformedReadiness.terminalReconciliationPendingCount, 2);
  const malformedResponse = await invoke(malformed.listener, {
    method: 'GET', url: '/internal/readiness', env: malformed.env,
    headers: { 'x-revenue-desk-readiness-token': malformed.env.INTERNAL_READINESS_TOKEN },
  });
  assert.equal(malformedResponse.body.traffic_enabled, false);

  const fixture = runtimeFixture();
  const deployments = fixture.store.rows.get('RevenueDeskDeployments');
  const configurations = fixture.store.rows.get('RevenueDeskConfigurationVersions');
  const baseDeployment = structuredClone(deployments[0]);
  const baseConfiguration = structuredClone(configurations[0]);
  for (let index = 0; index < 148; index += 1) {
    const suffix = `readiness_${String(index).padStart(3, '0')}`;
    deployments.push({
      ...structuredClone(baseDeployment),
      ROWID: String(1000 + index),
      DEPLOYMENT_ID: `deployment_${suffix}`,
      DEPLOYMENT_KEY: `deployment_key_${suffix}`,
      CLIENT_ID: `client_${suffix}`,
      ACTIVE_CONFIGURATION_VERSION_ID: `configuration_${suffix}`,
      APPROVED_CONFIGURATION_VERSION_ID: `configuration_${suffix}`,
      UPDATED_AT: new Date(Date.parse(baseDeployment.UPDATED_AT) + index + 1).toISOString(),
    });
    configurations.push({
      ...structuredClone(baseConfiguration),
      ROWID: String(2000 + index),
      CONFIGURATION_VERSION_ID: `configuration_${suffix}`,
      DEPLOYMENT_ID: `deployment_${suffix}`,
      CREATED_AT: new Date(Date.parse(baseConfiguration.CREATED_AT) + index + 1).toISOString(),
    });
  }
  let boundedQueries = 0;
  let unboundedSourceQueries = 0;
  const queryBounded = fixture.store.queryBounded.bind(fixture.store);
  const query = fixture.store.query.bind(fixture.store);
  fixture.store.queryBounded = async (...args) => {
    boundedQueries += 1;
    return queryBounded(...args);
  };
  fixture.store.query = async (...args) => {
    if (args[1] === 'SOURCE_REVISION') unboundedSourceQueries += 1;
    return query(...args);
  };
  const service = createRuntimeService({
    store: fixture.store, mailAdapter: {}, config: fixture.config,
    now: () => fixture.clock.value,
  });
  const readiness = await service.readiness();
  assert.equal(boundedQueries, 4,
    'readiness uses one bounded store probe plus deployment, configuration, and rollback-claim evidence pages');
  assert.equal(unboundedSourceQueries, 0);
  assert.equal(readiness.readinessScanCapped, true);
  assert.equal(readiness.sourceDeploymentCount, 100);
  assert.equal(readiness.activeDeploymentCount, 2,
    'only deployments with exact version-specific authorization readback are active');
  assert.equal(readiness.terminalReconciliationPendingCount >= 99, true,
    'shallow cloned status rows and the capped evidence page remain explicitly unverified');
});

// These signed synthetic fixtures exercise source compatibility only. They do
// not assert the installed provider subscription or fetch retained artifacts.
const emptyPrivacyAnalysisCases = [
  ['analysis absent', (call) => { delete call.call_analysis; }],
  ['analysis null', (call) => { call.call_analysis = null; }],
  ['analysis empty object', (call) => { call.call_analysis = {}; }],
  ['custom data absent', (call) => { call.call_analysis = { call_summary: 'synthetic-discarded-summary' }; }],
  ['custom data null', (call) => { call.call_analysis = { custom_analysis_data: null }; }],
  ['custom data empty object', (call) => { call.call_analysis = { custom_analysis_data: {} }; }],
];

function assertUnknownPrivacyAnalysis(analysis) {
  assert.equal(analysis.outcome, 'unresolved');
  assert.equal(analysis.coverageTrigger, 'Unknown');
  for (const field of ['customerType', 'requestKind', 'urgency']) assert.equal(analysis[field], 'unknown', field);
  for (const field of [
    'callerName', 'callbackNumber', 'callbackNumberConfirmed', 'callerIntent', 'issueSummary',
    'cityOrZip', 'specificPersonRequested', 'bookableOpportunity', 'officeFollowUpRequired',
    'workflowFailureCode', 'workflowFailureText',
  ]) assert.equal(analysis[field], null, field);
  assert.equal(analysis.configuredAnalysisComplete, false);
  assert.equal(analysis.workflowFailureEvidenceComplete, false);
  assert.deepEqual(analysis.value, {
    evidenceClass: 'unknown', valueMinorUnits: null, currency: null,
    methodId: null, methodVersion: null, source: 'retell',
  });
}

for (const [name, omit] of emptyPrivacyAnalysisCases) {
  for (const order of [['call_ended', 'call_analyzed'], ['call_analyzed', 'call_ended']]) {
    test(`integration: privacy: ${name}, ${order[0]} first preserves incomplete facts`, async () => {
      const fixture = runtimeFixture();
      const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
        payload: payloadInbound('A'), env: fixture.env });
      const events = order.map((event) => {
        const payload = eventPayload(event, 'privacy_empty_A', inbound.body.call_inbound.metadata);
        if (event === 'call_analyzed') omit(payload.call);
        return payload;
      });
      for (const payload of [...events, ...events]) {
        const accepted = await invoke(fixture.listener, { url: '/retell/events', payload, env: fixture.env });
        assert.equal(accepted.status, 200);
      }
      assert.deepEqual(fixture.workerErrors, []);
      const receipts = fixture.store.rows.get('RevenueDeskEventReceipts')
        .filter((row) => row.RECEIPT_KIND === 'provider_event');
      assert.equal(receipts.length, 2);
      assert.ok(receipts.every((row) => row.STATUS === 'Completed'));
      assertUnknownPrivacyAnalysis(JSON.parse(receipts.find((row) => row.EVENT_TYPE === 'call_analyzed')
        .EVENT_DATA_JSON).analysis);
      const calls = fixture.store.rows.get('RevenueDeskCalls');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].PROCESSING_STATE, 'Completed');
      assertUnknownPrivacyAnalysis(JSON.parse(calls[0].CANONICAL_CALL_JSON));
      assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
      const notices = fixture.store.rows.get('RevenueDeskNotifications');
      assert.equal(notices.length, 1);
      assert.equal(notices[0].STATUS, 'DryRunRecorded');
      const notice = JSON.parse(notices[0].PAYLOAD_JSON);
      assert.equal(notice.callOutcome, 'unresolved');
      assert.equal(notice.customerType, 'unknown');
      assert.equal(notice.urgency, 'unknown');
      assert.equal(notice.callbackNumberConfirmed, false);
      for (const field of ['callerName', 'callbackNumber', 'cityOrZip', 'issueSummary', 'specificPersonRequested']) {
        assert.equal(notice[field], null, field);
      }
      assert.match(notice.nextAction, /No confirmed callback number is available/);
      assert.equal(fixture.mailAccesses, 0);
      const report = await queryClientReport(fixture.store, fixture.config,
        'client_A', 'deployment_A', fixture.clock.value);
      assert.equal(report.callsCaptured, 1);
      assert.equal(report.metrics.unresolvedCalls, 1);
      assert.equal(report.qualifiedOpportunities, 0);
      for (const field of ['bookableOpportunities', 'officeFollowUpCalls', 'observedWorkflowFailures',
        'recommendedPaidCoverage']) assert.equal(report[field], null, field);
      assert.equal(report.structuredAnalysisComplete, false);
      assert.equal(report.workflowFailureEvidenceComplete, false);
      assert.equal(report.calls[0].coverageTrigger, 'Unknown');
      assert.equal(report.calls[0].evidenceWithheldReason, 'structured_analysis_incomplete');
      assert.equal(report.calls[0].valueMinorUnits, null);
      assert.equal(JSON.stringify([...fixture.store.rows]).includes('synthetic-discarded-summary'), false);
    });
  }
}

for (const outcome of [null, '']) {
  test(`integration: privacy: present ${JSON.stringify(outcome)} outcome is rejected rather than inferred`, async () => {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const invalid = eventPayload('call_analyzed', 'privacy_invalid_A', inbound.body.call_inbound.metadata);
    invalid.call.call_analysis = { custom_analysis_data: { outcome } };
    const response = await invoke(fixture.listener, { url: '/retell/events', payload: invalid,
      env: fixture.env, processJobs: false });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'INVALID_SCHEMA');
    const receipts = fixture.store.rows.get('RevenueDeskEventReceipts')
      .filter((row) => row.RECEIPT_KIND === 'provider_event');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].EVENT_KEY, /^evtq_/);
    assert.equal(receipts[0].EVENT_DATA_JSON, '{}');
    assert.equal(receipts[0].STATUS, 'TerminalFailure');
    assert.equal(fixture.jobQueue.length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 0);
    assert.equal(fixture.mailAccesses, 0);
  });
}

for (const order of [['call_ended', 'call_analyzed'], ['call_analyzed', 'call_ended']]) {
  test(`integration: privacy: rejected call_started does not poison ${order[0]} first settlement`, async () => {
    const fixture = runtimeFixture();
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const metadata = inbound.body.call_inbound.metadata;
    const started = eventPayload('call_started', 'privacy_started_A', metadata);
    Object.assign(started.call, { call_status: 'ongoing', end_timestamp: null, duration_ms: 0 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rejected = await invoke(fixture.listener, { url: '/retell/events', payload: started,
        env: fixture.env, processJobs: false });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, 'INVALID_SCHEMA');
    }
    const quarantined = fixture.store.rows.get('RevenueDeskEventReceipts')
      .filter((row) => row.RECEIPT_KIND === 'provider_event');
    assert.equal(quarantined.length, 1);
    assert.match(quarantined[0].EVENT_KEY, /^evtq_/);
    assert.equal(quarantined[0].DEPLOYMENT_ID, null);
    assert.equal(quarantined[0].EVENT_DATA_JSON, '{}');
    assert.equal(quarantined[0].STATUS, 'TerminalFailure');
    const quarantineBefore = structuredClone(quarantined[0]);
    assert.equal(fixture.jobQueue.length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
    assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 0);
    for (const event of [...order, ...order]) {
      const accepted = await invoke(fixture.listener, { url: '/retell/events',
        payload: eventPayload(event, started.call.call_id, metadata), env: fixture.env });
      assert.equal(accepted.status, 200);
    }
    assert.deepEqual(fixture.workerErrors, []);
    assert.deepEqual(quarantined[0], quarantineBefore);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 1);
    assert.equal(fixture.store.rows.get('RevenueDeskCalls')[0].PROCESSING_STATE, 'Completed');
    assert.equal(fixture.store.rows.get('RevenueDeskDeployments')[0].HANDLED_COUNT, 1);
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 1);
    fixture.clock.value = Date.parse(fixture.store.rows.get('RevenueDeskDeployments')[0].EXPIRES_AT);
    const handler = createWorkerJobHandler({
      catalystSdk: fixture.catalystSdk, environment: fixture.env,
      now: () => fixture.clock.value, storeFactory: () => fixture.store,
    });
    await handler(retryJobRequest(fixture.env, {
      mode: 'rebuild_report', deployment_id: 'deployment_A',
    }), retryJobContext());
    assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
      .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 1,
    'the unbound started-event quarantine must not hold terminal reporting');
    assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 1);
    assert.equal(fixture.mailAccesses, 0);
  });
}

for (const delayed of [false, true]) {
  test(`integration: privacy: ${delayed ? 'delayed' : 'missing'} analyzed event holds terminal reporting`, async () => {
    const fixture = runtimeFixture();
    for (const table of ['RevenueDeskDeployments', 'RevenueDeskConfigurationVersions']) {
      fixture.store.rows.set(table, fixture.store.rows.get(table)
        .filter((row) => row.DEPLOYMENT_ID === 'deployment_A'));
    }
    const inbound = await invoke(fixture.listener, { url: '/retell/inbound',
      payload: payloadInbound('A'), env: fixture.env });
    const ended = eventPayload('call_ended', 'privacy_settlement_A', inbound.body.call_inbound.metadata);
    const accepted = await invoke(fixture.listener, { url: '/retell/events', payload: ended, env: fixture.env });
    assert.equal(accepted.status, 200);
    const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
    const call = fixture.store.rows.get('RevenueDeskCalls')[0];
    const countedKeys = deployment.COUNTED_CALL_KEYS_JSON;
    assert.equal(deployment.HANDLED_COUNT, 1);
    assert.equal(call.HANDLED_RECORDED, true);
    assert.equal(call.PROCESSING_STATE, 'AwaitingAnalysis');
    assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
    const handler = createWorkerJobHandler({
      catalystSdk: fixture.catalystSdk, environment: fixture.env,
      now: () => fixture.clock.value, storeFactory: () => fixture.store,
    });
    // Missing analysis has no timeout or partial-delivery policy. A finite pair
    // of clock advances proves retry/expiry cannot silently release the hold.
    for (const elapsed of [0, 24 * 60 * 60_000]) {
      fixture.clock.value = Date.parse(deployment.EXPIRES_AT) + elapsed;
      const replay = await invoke(fixture.listener, { url: '/retell/events', payload: ended,
        env: fixture.env, signatureTimestamp: fixture.clock.value });
      assert.equal(replay.body.duplicate, true);
      await handler(retryJobRequest(fixture.env), retryJobContext());
      assert.equal(deployment.TEST_STATUS, 'Completed');
      assert.equal(deployment.STOP_REASON, 'seven_day_limit_reached');
      assert.equal(deployment.STOPPED_AT, deployment.EXPIRES_AT);
      assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
      assert.equal(deployment.HANDLED_COUNT, 1);
      assert.equal(deployment.COUNTED_CALL_KEYS_JSON, countedKeys);
      assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 1);
      assert.equal(call.PROCESSING_STATE, 'AwaitingAnalysis');
      assert.equal(fixture.store.rows.get('RevenueDeskNotifications').length, 0);
      assert.equal(fixture.store.rows.get('CRMBillingOperations').length, 0);
      assert.equal(fixture.store.rows.get('AnalyticsSyncOutbox')
        .filter((row) => row.RECORD_TYPE === 'final_test_result').length, 0);
    }
    if (delayed) {
      const analyzed = eventPayload('call_analyzed', ended.call.call_id, inbound.body.call_inbound.metadata);
      // Late delivery can itself lack structured content; settling must not
      // manufacture business facts from the preserved handled-call count.
      delete analyzed.call.call_analysis;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await invoke(fixture.listener, { url: '/retell/events', payload: analyzed,
          env: fixture.env, signatureTimestamp: fixture.clock.value });
        assert.equal(response.status, 200);
        assert.equal(response.body.duplicate, attempt > 0);
        const replay = await invoke(fixture.listener, { url: '/retell/events', payload: ended,
          env: fixture.env, signatureTimestamp: fixture.clock.value });
        assert.equal(replay.body.duplicate, true);
        await handler(retryJobRequest(fixture.env), retryJobContext());
      }
      assert.equal(call.PROCESSING_STATE, 'Completed');
      assertUnknownPrivacyAnalysis(JSON.parse(call.CANONICAL_CALL_JSON));
      assert.equal(deployment.HANDLED_COUNT, 1);
      assert.equal(deployment.COUNTED_CALL_KEYS_JSON, countedKeys);
      assert.equal(deployment.REPORT_RECONCILIATION_STATUS, 'Completed');
      assert.equal(fixture.store.rows.get('RevenueDeskCalls').length, 1);
      const notices = fixture.store.rows.get('RevenueDeskNotifications');
      assert.equal(notices.length, 1);
      assert.equal(notices[0].STATUS, 'DryRunRecorded');
      const operations = fixture.store.rows.get('CRMBillingOperations');
      assert.equal(operations.length, 1);
      assert.equal(operations[0].STATUS, 'completed');
      const summary = JSON.parse(operations[0].OPERATION_PAYLOAD_JSON);
      assert.equal(summary.callsCaptured, 1);
      for (const field of ['bookableOpportunities', 'officeFollowUpCalls', 'observedWorkflowFailures',
        'recommendedPaidCoverage']) assert.equal(summary[field], null, field);
      const finalRows = fixture.store.rows.get('AnalyticsSyncOutbox')
        .filter((row) => row.RECORD_TYPE === 'final_test_result');
      assert.equal(finalRows.length, 1);
      const fact = parseOutboxRow(finalRows[0], 'development').fact;
      assert.equal(fact.CALLS_CAPTURED, 1);
      assert.equal(fact.QUALIFIED_OPPORTUNITIES, 0);
      assert.equal(fact.ANALYSIS_EVIDENCE_COMPLETE, false);
      assert.equal(fact.WORKFLOW_FAILURE_EVIDENCE_COMPLETE, false);
      for (const field of ['BOOKABLE_OPPORTUNITIES', 'OFFICE_FOLLOW_UP_CALLS',
        'OBSERVED_WORKFLOW_FAILURES', 'RECOMMENDED_COVERAGE_MODE']) {
        assert.equal(Object.hasOwn(fact, field), false, field);
      }
      assert.equal(fact.TEST_ENDED_AT, deployment.EXPIRES_AT);
    }
    assert.deepEqual(fixture.workerErrors, []);
    assert.equal(fixture.mailAccesses, 0);
  });
}
