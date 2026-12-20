'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createAnalyticsClient, normalizeReadback, parseJobCode, quoteSqlIdentifier, quoteSqlValue, validateTargetBinding,
} = require('../lib/analytics-client');
const { createConnectionAuthorizationProvider } = require('../lib/connection-boundary');
const { AnalyticsSyncError } = require('../lib/errors');
const { TARGET_TABLE_NAMES } = require('../lib/config');
const { callFact, viewColumns } = require('./helpers');
const { createOutboxRow, parseOutboxRow, targetRow, readbackColumns } = require('../lib/facts');
const model = require('../../../config/analytics-model-contract.json');

function storedCall(overrides = {}) {
  const row = targetRow(parseOutboxRow(createOutboxRow('call', callFact(overrides),
    '2026-08-24T12:06:00.000Z'), 'development'));
  return { row, stored: Object.fromEntries(readbackColumns('call').map((key) => [key, row[key] ?? null])) };
}

test('the readback projection matches the complete approved schema for each target', () => {
  for (const [type, fields] of Object.entries(model.record_type_columns)) {
    assert.deepEqual(readbackColumns(type), [...model.common_columns, ...fields].map((c) => c.COLUMNNAME));
  }
});

function response(payload, status = 200) {
  const bytes = Buffer.from(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes,
  };
}

function config() {
  const targets = Object.fromEntries([
    'deployment', 'call', 'daily_metric', 'final_test_result', 'conversion_status',
  ].map((recordType, index) => [recordType,
    { table: TARGET_TABLE_NAMES[recordType], viewId: String(1000 + index) }]));
  return {
    environment: 'development', maxBatchSize: 25, analyticsTimeoutMs: 20000,
    responseMaxBytes: 1048576,
    provider: {
      apiBaseUrl: 'https://analyticsapi.zoho.com', organizationId: '123456789',
      workspaceId: '987654321', targets,
    },
  };
}

function viewDetails(runtimeConfig, recordType, overrides = {}) {
  const target = runtimeConfig.provider.targets[recordType];
  return {
    status: 'success',
    data: {
      views: {
        viewId: target.viewId,
        viewName: target.table,
        viewType: 'Table',
        workspaceId: runtimeConfig.provider.workspaceId,
        orgId: runtimeConfig.provider.organizationId,
        columns: viewColumns(recordType),
        ...overrides,
      },
    },
  };
}

const authorization = async () => `Zoho-oauthtoken ${'a'.repeat(32)}`;

test('async updateadd submission uses bounded JSON, exact matching columns, and the write Connection', async () => {
  const calls = [];
  const runtimeConfig = config();
  const client = createAnalyticsClient({
    config: runtimeConfig,
    readAuthorizationProvider: async () => `Zoho-oauthtoken ${'r'.repeat(32)}`,
    writeAuthorizationProvider: async () => `Zoho-oauthtoken ${'w'.repeat(32)}`,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'GET') return response(viewDetails(runtimeConfig, 'call'));
      return response({ status: 'success', data: { jobId: '1234567890' } });
    },
  });
  const parsed = parseOutboxRow(createOutboxRow('call', callFact(),
    '2026-08-24T12:06:00.000Z'), 'development');
  assert.deepEqual(await client.submitBatch('call', [targetRow(parsed)], () => true),
    { jobId: '1234567890' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].url,
    'https://analyticsapi.zoho.com/restapi/v2/views/1001?CONFIG=%7B%22withInvolvedMetaInfo%22%3Atrue%7D');
  assert.equal(calls[0].init.headers.Authorization,
    `Zoho-oauthtoken ${'r'.repeat(32)}`);
  assert.equal(calls[0].init.headers['ZANALYTICS-ORGID'], '123456789');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.body instanceof FormData, true);
  assert.equal(calls[1].init.headers.Authorization,
    `Zoho-oauthtoken ${'w'.repeat(32)}`);
  assert.equal(calls[1].init.headers['ZANALYTICS-ORGID'], '123456789');
  const importConfig = JSON.parse(decodeURIComponent(new URL(calls[1].url).searchParams.get('CONFIG')));
  assert.equal(importConfig.importType, 'updateadd');
  assert.equal(importConfig.fileType, 'json');
  assert.equal(importConfig.onError, 'abort');
  assert.deepEqual(importConfig.matchingColumns,
    ['RECORD_KEY', 'CLIENT_KEY', 'DEPLOYMENT_KEY', 'ENVIRONMENT']);
});

test('a swapped private view ID fails authoritative table binding before any write', async () => {
  const requests = [];
  const runtimeConfig = config();
  const deploymentViewId = runtimeConfig.provider.targets.deployment.viewId;
  const callViewId = runtimeConfig.provider.targets.call.viewId;
  runtimeConfig.provider.targets.deployment.viewId = callViewId;
  runtimeConfig.provider.targets.call.viewId = deploymentViewId;
  const client = createAnalyticsClient({
    config: runtimeConfig,
    readAuthorizationProvider: authorization,
    writeAuthorizationProvider: async () => {
      assert.fail('write authorization must not be requested for a mismatched target');
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return response(viewDetails(runtimeConfig, 'call', {
        viewName: TARGET_TABLE_NAMES.deployment,
      }));
    },
  });
  const parsed = parseOutboxRow(createOutboxRow('call', callFact(),
    '2026-08-24T12:06:00.000Z'), 'development');
  await assert.rejects(client.submitBatch('call', [targetRow(parsed)]),
    /does not match the fixed import binding/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests.some(({ init }) => init.method === 'POST'), false);
});

test('target metadata binds exact view, type, workspace, and organization before write', async (t) => {
  const cases = [
    ['view ID', { viewId: '9999' }],
    ['view type', { viewType: 'QueryTable' }],
    ['workspace', { workspaceId: '9999' }],
    ['organization', { orgId: '9999' }],
    ['complete identity', { orgId: undefined }],
  ];
  for (const [label, overrides] of cases) {
    await t.test(label, async () => {
      const requests = [];
      const runtimeConfig = config();
      const client = createAnalyticsClient({
        config: runtimeConfig,
        readAuthorizationProvider: authorization,
        writeAuthorizationProvider: async () => {
          assert.fail('write authorization must not be requested for invalid metadata');
        },
        fetchImpl: async (url, init) => {
          requests.push({ url, init });
          return response(viewDetails(runtimeConfig, 'call', overrides));
        },
      });
      const parsed = parseOutboxRow(createOutboxRow('call', callFact(),
        '2026-08-24T12:06:00.000Z'), 'development');
      await assert.rejects(client.submitBatch('call', [targetRow(parsed)]),
        /target metadata/);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].init.method, 'GET');
    });
  }
});

test('each target accepts the complete named Development layout regardless of display order', () => {
  const runtime = config();
  for (const [type, target] of Object.entries(runtime.provider.targets)) {
    const columns = viewColumns(type).reverse();
    columns[0].defaultValue = null;
    const details = viewDetails(runtime, type, { columns });
    assert.equal(validateTargetBinding(details, runtime.provider, target, type).viewName, target.table);
  }
});

test('the same view ID with changed columns blocks both submission and reporting before data access', async () => {
  for (const change of [
    () => undefined,
    columns => columns.slice(1),
    columns => [...columns, { ...columns[0], columnName: 'EXTRA' }],
    columns => columns.map((c, i) => i ? c : columns[1]),
    columns => columns.map(c => c.columnName === 'STARTED_AT' ? { ...c, dataType: 'PLAIN' } : c),
    ...[{ columnName: 'client_key' }, { isHidden: true }, { isNullable: false },
      { isPIIColumn: true }, { defaultValue: 'unspecified' }, { dataType: undefined }]
      .map(patch => columns => columns.map(c => c.columnName === 'CLIENT_KEY' ? { ...c, ...patch } : c)),
  ]) {
    const f = completeScopeFixture();
    const metadata = viewDetails(f.runtimeConfig, 'call', { columns: change(viewColumns('call')) });
    const client = f.clientFor([], { metadata });
    const expected = { code: 'ANALYTICS_TARGET_SCHEMA_MISMATCH' };
    await assert.rejects(client.submitBatch('call', [f.fact]), expected);
    await assert.rejects(client.readCompleteScope(f.scope, 'call'), expected);
    await assert.rejects(client.startReadback('call', [f.fact], () => true),
      { code: 'ANALYTICS_EXPORT_TARGET_UNVERIFIED', ambiguous: false, retryable: false });
    assert.equal(f.requests.length, 3);
    for (const request of f.requests) {
      assert.equal(request.init.method, 'GET');
      assert.equal(new URL(request.url).pathname, '/restapi/v2/views/1001');
    }
  }
});

test('official import Job codes and summaries are parsed conservatively', async () => {
  assert.deepEqual(parseJobCode({ status: 'success', data: { jobCode: '1002' } }).code, '1002');
  assert.throws(() => parseJobCode({ status: 'success', data: { jobCode: '1999' } }),
    /unknown Job code/);
  const queue = [
    response({ status: 'success', data: { jobId: '1234', jobCode: '1001' } }),
    response({ status: 'success', data: { jobId: '1234', jobCode: '1004', jobInfo: {
      importSummary: { totalRowCount: '2', successRowCount: '2' },
    } } }),
    response({ status: 'success', data: { jobId: '1234', jobCode: '1005' } }),
  ];
  const client = createAnalyticsClient({
    config: config(), readAuthorizationProvider: authorization,
    writeAuthorizationProvider: authorization, fetchImpl: async () => queue.shift(),
  });
  assert.deepEqual(await client.pollImport('1234'), { state: 'pending' });
  assert.deepEqual(await client.pollImport('1234'),
    { state: 'complete', totalRows: 2, acceptedRows: 2, rejectedRows: 0 });
  assert.deepEqual(await client.pollImport('1234'), { state: 'missing' });
});

test('both polls require the exact original job ID before accepting a summary or downloading', async () => {
  for (const jobId of [undefined, '2345', 1234, ['1234']]) {
    let calls = 0;
    const client = createAnalyticsClient({ config: config(), readAuthorizationProvider: authorization,
      writeAuthorizationProvider: authorization, fetchImpl: async () => {
        calls++;
        return response({ status: 'success', data: { jobId, jobCode: '1004', jobInfo: {
          importSummary: { totalRowCount: 1, successRowCount: 1 },
        } } });
      } });
    await assert.rejects(client.pollImport('1234'), { code: 'ANALYTICS_RESPONSE_INVALID', ambiguous: true });
    await assert.rejects(client.pollReadback('1234', 'call'), { code: 'ANALYTICS_RESPONSE_INVALID', ambiguous: true });
    assert.equal(calls, 2);
  }
});

test('a delayed authorization cannot dispatch an import or export with an expired claim', async () => {
  for (const action of ['submitBatch', 'startReadback']) {
    let current = true;
    let access = 0;
    const calls = [];
    const authorize = async () => {
      if (++access === 2) current = false;
      return authorization();
    };
    const client = createAnalyticsClient({ config: config(), readAuthorizationProvider: authorize,
      writeAuthorizationProvider: authorize, fetchImpl: async url => {
        calls.push(new URL(url).pathname);
        return response(viewDetails(config(), 'call'));
      } });
    await assert.rejects(client[action]('call', [storedCall().row], () => current),
      { code: 'ANALYTICS_DISPATCH_EXPIRED', ambiguous: false });
    assert.equal(access, 2);
    assert.deepEqual(calls, ['/restapi/v2/views/1001']);
  }
});

test('export creation distinguishes authorization failure from a lost job acknowledgment', async () => {
  const { row } = storedCall();
  let calls = 0;
  let signal;
  function client(readAuthorizationProvider, reply) {
    return createAnalyticsClient({ config: { ...config(), analyticsTimeoutMs: 50 }, readAuthorizationProvider,
      writeAuthorizationProvider: authorization, fetchImpl: async (url, init) => {
        if (new URL(url).pathname === '/restapi/v2/views/1001') return response(viewDetails(config(), 'call'));
        calls++;
        signal = init.signal;
        assert.equal(init.redirect, 'error');
        return reply;
      } });
  }
  const unavailable = async () => { throw new AnalyticsSyncError('CONNECTION_TIMEOUT', 'Before fetch.', { retryable: true }); };
  await assert.rejects(client(unavailable).startReadback('call', [row]),
    { code: 'ANALYTICS_EXPORT_NOT_DISPATCHED', retryable: true, ambiguous: false });
  assert.equal(calls, 0);
  const stalled = { ok: true, status: 200, arrayBuffer: () => new Promise(() => {}) };
  await assert.rejects(client(authorization, stalled).startReadback('call', [row], () => true),
    { code: 'ANALYTICS_TIMEOUT', ambiguous: true, retryable: false });
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
  for (const reply of [
    response({ status: 'success', data: { jobId: 1234 } }),
    new Response('{"status":"success","data":{"jobId":"1234","jobId":"5678"}}'),
    response({ status: 'success', data: { jobId: '1234' } }, 206),
  ]) {
    await assert.rejects(client(authorization, reply).startReadback('call', [row], () => true),
      { code: 'ANALYTICS_RESPONSE_INVALID', ambiguous: true });
  }
});

test('readback export selects the minimized stored values and the exact opaque partition', async () => {
  const requests = [];
  const { row, stored } = storedCall();
  const queue = [
    response(viewDetails(config(), 'call')),
    response({ status: 'success', data: { jobId: '2001' } }),
    response({ status: 'success', data: { jobId: '2001', jobCode: '1004' } }),
    response([stored]),
  ];
  const client = createAnalyticsClient({
    config: config(), readAuthorizationProvider: authorization,
    writeAuthorizationProvider: authorization,
    fetchImpl: async (url, init) => { requests.push({ url, init }); return queue.shift(); },
  });
  assert.deepEqual(await client.startReadback('call', [row], () => true), { jobId: '2001' });
  assert.equal(new URL(requests[0].url).pathname, '/restapi/v2/views/1001');
  const exportConfig = JSON.parse(new URL(requests[1].url).searchParams.get('CONFIG'));
  assert.match(exportConfig.sqlQuery, /"CLIENT_KEY" = '[a-f0-9]{64}'/);
  assert.match(exportConfig.sqlQuery, /"DEPLOYMENT_KEY" = '[a-f0-9]{64}'/);
  assert.equal(exportConfig.showPersonalCols, false);
  assert.equal(exportConfig.keyValueFormat, true);
  assert.equal(exportConfig.sqlQuery.split(' FROM ')[0],
    'SELECT ' + readbackColumns('call').map(quoteSqlIdentifier).join(','));
  assert.deepEqual(await client.pollReadback('2001', 'call'), { state: 'complete', rows: [row] });
  assert.throws(() => normalizeReadback([{ ...stored, TRANSCRIPT: 'synthetic' }], 'call'),
    /unapproved columns/);
  assert.equal(quoteSqlIdentifier('Safe_Table'), '"Safe_Table"');
  assert.equal(quoteSqlValue('safe-value'), "'safe-value'");
  assert.throws(() => quoteSqlIdentifier('unsafe table'), /identifier/);
});

test('Connection boundary accepts exactly one OAuth Authorization header and no query credentials', async () => {
  const validApp = {
    connections: () => ({ getConnectionCredentials: async () => ({
      headers: { Authorization: `Zoho-oauthtoken ${'a'.repeat(32)}` }, parameters: {},
    }) }),
  };
  assert.equal((await createConnectionAuthorizationProvider(validApp, 'safe_link', 1000)())
    .startsWith('Zoho-oauthtoken '), true);
  const invalidApp = {
    connections: () => ({ getConnectionCredentials: async () => ({
      headers: { Authorization: `Zoho-oauthtoken ${'a'.repeat(32)}`, 'X-Extra': 'no' },
      parameters: { token: 'no' },
    }) }),
  };
  await assert.rejects(createConnectionAuthorizationProvider(invalidApp, 'safe_link', 1000),
    /Query-parameter credentials are prohibited/);
});

function completeScopeFixture(overrides = {}) {
  const runtimeConfig = { ...config(), sourceRevision: 'a'.repeat(40), ...overrides };
  const { row: fact, stored: row } = storedCall({ SOURCE_REVISION: runtimeConfig.sourceRevision });
  const scope = { CLIENT_KEY: fact.CLIENT_KEY, DEPLOYMENT_KEY: fact.DEPLOYMENT_KEY,
    CONFIGURATION_VERSION: fact.CONFIGURATION_VERSION, ENGAGEMENT_TYPE: 'free_test',
    ENVIRONMENT: 'development', SOURCE_REVISION: runtimeConfig.sourceRevision };
  const requests = [];
  function clientFor(payload, { metadata = viewDetails(runtimeConfig, 'call'),
    exportResponse, readAuthorizationProvider = authorization } = {}) {
    return createAnalyticsClient({ config: runtimeConfig, readAuthorizationProvider,
      writeAuthorizationProvider: async () => assert.fail('read must never request write authorization'),
      now: () => Date.parse('2026-08-24T12:07:00.000Z'),
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        const body = url.includes('/data?') ? payload : metadata;
        return url.includes('/data?') && exportResponse ? exportResponse
          : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      },
    });
  }
  return { runtimeConfig, scope, row, fact, requests, clientFor };
}

test('complete partition export reads unknown keys with no key filter and freezes its scope', async () => {
  const f = completeScopeFixture();
  const scope = { ...f.scope };
  const other = storedCall({ RECORD_KEY: 'f'.repeat(64), CALL_KEY: 'f'.repeat(64),
    SOURCE_REVISION: scope.SOURCE_REVISION });
  const pending = f.clientFor([f.row, other.stored]).readCompleteScope(scope, 'call');
  scope.CLIENT_KEY = 'e'.repeat(64);
  const result = await pending;
  assert.deepEqual(result, { scope: f.scope, recordType: 'call', rows: [f.fact, other.row],
    complete: true, bindingVerified: true, observedAt: '2026-08-24T12:07:00.000Z' });
  assert.equal(Object.isFrozen(result.rows[0]), true);
  assert.equal(Object.isFrozen(result.scope), true);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].url,
    'https://analyticsapi.zoho.com/restapi/v2/views/1001?CONFIG=%7B%22withInvolvedMetaInfo%22%3Atrue%7D');
  assert.equal(new URL(f.requests[1].url).pathname, '/restapi/v2/workspaces/987654321/views/1001/data');
  const query = JSON.parse(new URL(f.requests[1].url).searchParams.get('CONFIG'));
  assert.equal(query.criteria, ['ENVIRONMENT', 'CLIENT_KEY', 'DEPLOYMENT_KEY'].map((key) =>
    `"${TARGET_TABLE_NAMES.call}"."${key}" = '${f.scope[key]}'`).join(' AND '));
  assert.deepEqual(query.selectedColumns, Object.keys(f.row));
  assert.equal(query.keyValueFormat, true);
  assert.equal(query.showHiddenCols, false);
  assert.equal(query.showPersonalCols, false);
  assert.equal(Object.hasOwn(query, 'validateSystemTags'), false);
  for (const { init } of f.requests) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, await authorization());
    assert.equal(init.headers['ZANALYTICS-ORGID'], '123456789');
  }
});

test('complete partition proves explicit empty rows and accepts only established exact envelopes', async () => {
  for (const payload of [[], { data: [] }, { data: { rows: [] } }]) {
    const f = completeScopeFixture();
    assert.deepEqual((await f.clientFor(payload).readCompleteScope(f.scope, 'call')).rows, []);
  }
});

test('both readback paths reject stored drift, partial projections and ambiguous representations', async () => {
  const f = completeScopeFixture();
  const { stored, row } = storedCall({ SOURCE_REVISION: f.scope.SOURCE_REVISION,
    SOURCE_MODIFIED_AT: '2026-08-24T12:05:00.237Z', OFFICE_FOLLOW_UP_REQUIRED: false,
    DURATION_SECONDS: 0, DURATION_MILLISECONDS: 0 });
  function poll(body) {
    const replies = [response({ status: 'success', data: { jobId: '2001', jobCode: '1004' } }),
      new Response(body, { headers: { 'content-type': 'application/json' } })];
    return createAnalyticsClient({ config: f.runtimeConfig, readAuthorizationProvider: authorization,
      writeAuthorizationProvider: authorization, fetchImpl: async () => replies.shift() }).pollReadback('2001', 'call');
  }
  const text = { ...stored, DURATION_MILLISECONDS: '0', OFFICE_FOLLOW_UP_REQUIRED: 'false' };
  assert.deepEqual((await poll(JSON.stringify([text]))).rows, [row]);
  assert.deepEqual((await f.clientFor([text]).readCompleteScope(f.scope, 'call')).rows, [row]);
  for (const raw of [
    ...[{ OUTCOME: 'spam' }, { DURATION_SECONDS: 50 }, { OFFICE_FOLLOW_UP_REQUIRED: true },
      { DURATION_MILLISECONDS: '0.0' }, { VALUE_MINOR_UNITS: 0 }, { VALUE_CURRENCY: undefined },
      { STARTED_AT: '2026-08-24T12:00:00Z' }, { SOURCE_MODIFIED_AT: '2026-08-24T12:05:00.237' },
      { SOURCE_MODIFIED_AT: '2026-08-24T12:05:00.000Z' }, { STARTED_AT: '2026-08-24T12:00:00.000+00:00' },
    ].map((change) => JSON.stringify([{ ...stored, ...change }])),
    JSON.stringify([stored]).replace('"SCHEMA_VERSION":1', '"SCHEMA_VERSION":1.' + '0'.repeat(15) + '1'),
    JSON.stringify([stored]).replace('"OUTCOME":', '"OUTCOME":"spam","OUTCOME":'),
    JSON.stringify([stored]).replace('"OUTCOME":', '"\\u004fUTCOME":"spam","OUTCOME":'),
    '{"data":[],"data":' + JSON.stringify([stored]) + '}',
    JSON.stringify({ data: [stored], more: true }),
  ]) {
    const expectedError = { code: 'ANALYTICS_RESPONSE_INVALID' };
    await assert.rejects(poll(raw), expectedError);
    const exportResponse = new Response(raw, { headers: { 'content-type': 'application/json' } });
    await assert.rejects(f.clientFor([], { exportResponse }).readCompleteScope(f.scope, 'call'), expectedError);
  }
});

test('complete partition refuses pagination, duplicates, cross-scope, malformed and oversized cohorts', async (t) => {
  const base = completeScopeFixture();
  const cases = [
    ['pagination', { data: [base.row], next: 'synthetic-next' }],
    ['nested pagination', { data: { rows: [base.row], more: true } }],
    ['missing rows', {}],
    ['extra column', [{ ...base.row, TRANSCRIPT: 'synthetic' }]],
    ['missing column', [{ ...base.row, PAYLOAD_HASH: undefined }]],
    ['duplicate', [base.row, base.row]],
    ['cross-client', [{ ...base.row, CLIENT_KEY: 'f'.repeat(64) }]],
    ['cross-deployment', [{ ...base.row, DEPLOYMENT_KEY: 'f'.repeat(64) }]],
    ['cross-environment', [{ ...base.row, ENVIRONMENT: 'production' }]],
    ['invalid hash', [{ ...base.row, PAYLOAD_HASH: 'invalid' }]],
    ['invalid watermark', [{ ...base.row, SOURCE_MODIFIED_AT: '2026-08-24' }]],
    ['full source page', Array.from({ length: 100 }, (_, i) =>
      ({ ...base.row, RECORD_KEY: i.toString(16).padStart(64, '0') }))],
  ];
  for (const [label, payload] of cases) await t.test(label, async () => {
    const f = completeScopeFixture();
    await assert.rejects(f.clientFor(payload).readCompleteScope(f.scope, 'call'),
      { code: 'ANALYTICS_RESPONSE_INVALID' });
  });
});

test('complete partition refuses invalid scope before authorization or requests and wrong binding before export', async () => {
  const f = completeScopeFixture();
  for (const scope of [null, { ...f.scope, EXTRA: true },
    { ...f.scope, SOURCE_REVISION: 'b'.repeat(40) }, { ...f.scope, ENVIRONMENT: 'production' },
    { ...f.scope, ENGAGEMENT_TYPE: 'paid' }, { ...f.scope, CLIENT_KEY: 'invalid' }]) {
    await assert.rejects(f.clientFor([]).readCompleteScope(scope, 'call'), { code: 'ANALYTICS_SCOPE_INVALID' });
  }
  await assert.rejects(f.clientFor([]).readCompleteScope(f.scope, 'daily_metric'), { code: 'ANALYTICS_SCOPE_INVALID' });
  assert.equal(f.requests.length, 0);
  await assert.rejects(f.clientFor([], { metadata: viewDetails(f.runtimeConfig, 'call',
    { workspaceId: '9999' }) }).readCompleteScope(f.scope, 'call'),
  { code: 'ANALYTICS_TARGET_BINDING_MISMATCH' });
  assert.equal(f.requests.length, 1);
});

test('duplicate metadata fields cannot change a report binding before data retrieval', async () => {
  const f = completeScopeFixture();
  const valid = JSON.stringify(viewDetails(f.runtimeConfig, 'call'));
  const duplicate = valid.replace('"isHidden":false', '"isHidden":true,"isHidden":false');
  let reads = 0;
  const client = createAnalyticsClient({ config: f.runtimeConfig, readAuthorizationProvider: authorization,
    writeAuthorizationProvider: authorization, fetchImpl: async () => {
      reads++;
      return new Response(duplicate, { headers: { 'content-type': 'application/json' } });
    } });
  await assert.rejects(client.readCompleteScope(f.scope, 'call'), { code: 'ANALYTICS_RESPONSE_INVALID' });
  assert.equal(reads, 1);
});

test('complete partition rejects incomplete HTTP responses and streams within the byte bound', async (t) => {
  const small = completeScopeFixture({ responseMaxBytes: 1024 });
  await assert.rejects(small.clientFor([]).readCompleteScope(small.scope, 'call'),
    { code: 'ANALYTICS_RESPONSE_TOO_LARGE' });
  assert.equal(small.requests.length, 1, 'an incomplete metadata response must stop before export');
  const responseMaxBytes = Buffer.byteLength(JSON.stringify(viewDetails(config(), 'call')));
  const cases = [
    ['partial content', () => new Response('[]', { status: 206 })],
    ['wrong content type', () => new Response('[]', { headers: { 'content-type': 'text/html' } })],
    ['content range', () => new Response('[]', { headers: {
      'content-type': 'application/json', 'content-range': 'bytes 0-1/100' } })],
    ['oversized declared length', () => new Response('[]', { headers: {
      'content-type': 'application/json', 'content-length': '99999' } })],
    ['malformed JSON', () => new Response('[', { headers: { 'content-type': 'application/json' } })],
  ];
  for (const [label, exportResponse] of cases) await t.test(label, async () => {
    const f = completeScopeFixture({ responseMaxBytes });
    await assert.rejects(f.clientFor([], { exportResponse: exportResponse() }).readCompleteScope(f.scope, 'call'));
    assert.equal(f.requests.length, 2, 'reach the malformed export');
  });
  let cancelled = false;
  const body = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(600)); },
    cancel() { cancelled = true; } });
  const f = completeScopeFixture({ responseMaxBytes });
  await assert.rejects(f.clientFor([], { exportResponse: new Response(body,
    { headers: { 'content-type': 'application/json' } }) }).readCompleteScope(f.scope, 'call'),
  { code: 'ANALYTICS_RESPONSE_TOO_LARGE' });
  assert.equal(cancelled, true);
});

test('complete partition timeout covers authorization and forbids late requests', async () => {
  const f = completeScopeFixture({ analyticsTimeoutMs: 20 });
  let resolveAuthorization;
  const pendingAuthorization = new Promise((resolve) => { resolveAuthorization = resolve; });
  const client = f.clientFor([], { readAuthorizationProvider: () => pendingAuthorization });
  await assert.rejects(client.readCompleteScope(f.scope, 'call'), { code: 'ANALYTICS_TIMEOUT' });
  resolveAuthorization(await authorization());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.requests.length, 0);
});

test('complete partition timeout cancels a stalled streamed body', async () => {
  let cancelled = false;
  const f = completeScopeFixture({ analyticsTimeoutMs: 20 });
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  await assert.rejects(f.clientFor([], { exportResponse: new Response(body,
    { headers: { 'content-type': 'application/json' } }) }).readCompleteScope(f.scope, 'call'),
  { code: 'ANALYTICS_TIMEOUT' });
  assert.equal(cancelled, true);
});

test('parent cancellation before or during authorization prevents any later request', async () => {
  for (const abortBeforeStart of [true, false]) {
    const f = completeScopeFixture();
    const controller = new AbortController();
    let authorize;
    let authorizationCalls = 0;
    const pendingAuthorization = new Promise((resolve) => { authorize = resolve; });
    if (abortBeforeStart) controller.abort();
    const pending = f.clientFor([], { readAuthorizationProvider: () => {
      authorizationCalls += 1;
      return pendingAuthorization;
    } }).readCompleteScope(f.scope, 'call', { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { code: 'ANALYTICS_ABORTED' });
    authorize(await authorization());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(authorizationCalls, abortBeforeStart ? 0 : 1);
    assert.equal(f.requests.length, 0);
  }
});

test('parent cancellation promptly releases an active body before the longer adapter timeout', async () => {
  let cancelled = false;
  const f = completeScopeFixture();
  const controller = new AbortController();
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const pending = f.clientFor([], { exportResponse: new Response(body,
    { headers: { 'content-type': 'application/json' } }) })
    .readCompleteScope(f.scope, 'call', { signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'ANALYTICS_ABORTED' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.requests.length, 2);
  controller.abort();
  await rejected;
  assert.equal(cancelled, true);
});


test('complete partition shares the whole-attempt ceiling and deadline across authorization and later requests', async () => {
  const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require('../lib/report-attempt-budget');
  const f = completeScopeFixture({ analyticsTimeoutMs: 1000 });
  let authorize;
  const budget = createReportAttemptBudget({ timeoutMs: 15, limits: REPORT_ATTEMPT_MAXIMUMS });
  try {
    const client = f.clientFor([], { readAuthorizationProvider: () => new Promise((resolve) => { authorize = resolve; }) });
    await assert.rejects(client.readCompleteScope(f.scope, 'call', { budget }), { code: 'ANALYTICS_ABORTED' });
    authorize(await authorization());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.requests.length, 0);
    assert.equal(budget.snapshot().analytics_read, 1, 'Failed authorization reserves its request slot.');
  } finally { budget.close(); }
  const capped = createReportAttemptBudget({ timeoutMs: 1000,
    limits: { ...REPORT_ATTEMPT_MAXIMUMS, analytics_read: 1 } });
  try {
    await assert.rejects(f.clientFor([]).readCompleteScope(f.scope, 'call', { budget: capped }));
    assert.equal(f.requests.length, 1, 'Export cannot start after the metadata request exhausts the shared ceiling.');
    assert.equal(capped.snapshot().analytics_read, 1);
    assert.equal(capped.signal.aborted, true);
  } finally { capped.close(); }
});


test('complete partition preserves the existing Form2 version identity syntax', async () => {
  const f = completeScopeFixture();
  const scope = { ...f.scope, CONFIGURATION_VERSION: 'form2cfgv1:101:' + 'd'.repeat(40) };
  assert.deepEqual((await f.clientFor([]).readCompleteScope(scope, 'call')).scope, scope);
  for (const value of [true, 101, "invalid' OR 1=1", 'invalid whitespace', 'invalid/config']) {
    await assert.rejects(f.clientFor([]).readCompleteScope({ ...scope, CONFIGURATION_VERSION: value }, 'call'),
      { code: 'ANALYTICS_SCOPE_INVALID' });
  }
});
