'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { bounded } = require('../launch-catch-handoff');
const { createCatalystEffects } = require('./catalyst-effects');
const { createEffectRows, EffectMissing, TABLE } = require('./catalyst-effect-records');

const gateway = path.resolve(__dirname, '../functions/revenue_desk_call_gateway');
const sdk = path.join(gateway, 'node_modules/zcatalyst-sdk-node');
const sdkTest = fs.existsSync(path.join(sdk, 'package.json')) ? test
  : name => test.skip(name + ' (gateway SDK is not installed)');
const source = path.resolve(__dirname, 'catalyst-effect-insert.js');
const transport = path.resolve(__dirname, 'catalyst-insert.js');
const success = { status: 'success', data: [{ ROWID: '456' }] };
const duplicate = { status: 'failure', data: { error_code: 'DUPLICATE_VALUE', message: 'private' } };

// Execute the installed SDK and the adapter together, with no network, host
// configuration, token files, telemetry or real credentials in the VM.
function fixture({ env = {}, version, nodeVersion = '24.22.1', environment = 'Development', freeze = true, scope, debug = false, onPipe,
  reply = wire => wire.respond(200, success) } = {}) {
  const requests = [];
  const forbidden = () => { throw new Error('Forbidden offline operation.'); };
  class Agent {}
  function request(options, callback) {
    const chunks = [];
    const headers = options.headers;
    const wire = {
      host: options.hostname, method: options.method, path: options.path,
      project: headers.PROJECT_ID, environment: headers['X-Catalyst-Environment'],
      type: headers['Content-Type'], length: headers['Content-Length'],
      scoped: headers.Authorization === 'Zoho-oauthtoken synthetic-user',
      admin: headers.Authorization === 'Zoho-oauthtoken synthetic-admin',
      get closed() { return req.destroyed; },
      get bytes() { return chunks.reduce((total, chunk) => total + chunk.length, 0); },
      fail() { req.emit('error', transportError()); },
      respond(statusCode, body, interrupted = false) {
        const response = Object.assign(new EventEmitter(), { statusCode, headers: {}, destroyed: false });
        callback(response);
        response.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
        if (interrupted) response.emit('error', transportError());
        else response.emit('end');
      },
    };
    requests.push(wire);
    const req = new Writable({
      write(chunk, encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        wire.body = Buffer.concat(chunks).toString();
        done();
        queueMicrotask(() => reply(wire));
      },
    });
    if (onPipe) req.once('pipe', onPipe);
    return req;
  }
  const allowed = new Set(['package.json', 'lib/catalyst-namespace.js', 'lib/catalyst-app.js', 'lib/datastore/datastore.js',
    'lib/datastore/table.js', 'lib/datastore/bulk-job.js', 'lib/utils/api-request.js',
    'lib/utils/constants.js', 'lib/utils/credential.js', 'lib/utils/error.js', 'lib/utils/helper.js',
    'lib/utils/request-agent.js', 'lib/utils/validator.js'].map(name => path.join(sdk, name)));
  allowed.add(source);
  allowed.add(transport);
  const entry = path.resolve(__dirname, 'development-operator-entry.js');
  allowed.add(entry);
  const cache = new Map([
    ['./catalyst-effect-records', { TABLE }],
    ['https', { Agent, request }], ['http', { Agent, request: forbidden }],
    ['fs', { readFileSync: forbidden }], ['path', path], ['url', require('node:url')],
    ['util', require('node:util')], ['node:util', require('node:util')],
    ['node:stream', require('node:stream')], ['node:crypto', require('node:crypto')], ['querystring', require('node:querystring')],
    [path.join(sdk, 'lib/apminsight.js'), { startTracker: forbidden }],
    [path.join(sdk, 'lib/utils/logger.js'), { LOGGER: { debug() {}, fine: forbidden, warn() {},
      logOptions: { enable_debug: debug, enable_fine: false } } }],
  ]);
  const context = vm.createContext({ Buffer, process: {
    versions: { node: nodeVersion }, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development', ...env },
  } });
  // A real transport failure shares the SDK's realm for its instanceof check.
  const transportError = new vm.Script("() => new Error('Synthetic transport loss.')").runInContext(context);
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename);
    assert.ok(allowed.has(filename), 'Only reviewed local source is permitted.');
    const code = fs.readFileSync(filename, 'utf8');
    if (filename.endsWith('.json')) return version ? { version } : JSON.parse(code);
    const module = { exports: {} };
    cache.set(filename, module.exports);
    function localRequire(name) {
      if (cache.has(name)) return cache.get(name);
      if (!name.startsWith('.') && !name.startsWith('zcatalyst-sdk-node/')) return forbidden();
      let target = name.startsWith('.') ? path.resolve(path.dirname(filename), name)
        : path.join(sdk, name.slice('zcatalyst-sdk-node/'.length));
      if (!path.extname(target)) target += '.js';
      return load(target);
    }
    const execute = new vm.Script('(function(require, module, exports) {\n' + code + '\n})',
      { filename }).runInContext(context);
    execute(localRequire, module, module.exports);
    cache.set(filename, module.exports);
    return module.exports;
  }
  const Namespace = load(path.join(sdk, 'lib/catalyst-namespace.js')).default;
  const projectId = '123';
  const app = new Namespace().initialize({ headers: {
    'x-zc-projectid': projectId, 'x-zc-project-key': 'synthetic-key', 'x-zc-environment': environment,
    adminType: 'token', adminToken: 'synthetic-admin',
    'x-zc-user-cred-type': 'token', 'x-zc-user-cred-token': 'synthetic-user',
  } }, { scope });
  if (freeze) Object.freeze(app.config);
  const { insertEffectOnce } = load(source);
  const { effect } = createEffectRows('a'.repeat(64));
  const row = effect('request', 'b'.repeat(64), 'c'.repeat(64), JSON.stringify({ issue: 'Synthetic café' }));
  const writer = Object.freeze({ app, projectId });
  const { insertOperatorOnce, insertDirectVisitOnce } = load(transport);
  let entered = false;
  cache.set('./development-operator', { handle() { entered = true; } });
  cache.set('./operator-binding.json', {});
  cache.set('zcatalyst-sdk-node', Namespace);
  return { requests, writer, row, insert: () => insertEffectOnce(writer, row), insertEffectOnce, insertOperatorOnce,
    insertDirectVisitOnce, operator: load(entry), entered: () => entered };
}

sdkTest('the operator checks SDK destination and diagnostics before authenticating a GET', async () => {
  for (const options of [{ debug: true }, { env: { X_ZOHO_CATALYST_IS_LOCAL: 'true' } },
    { env: { X_ZOHO_CATALYST_CONSOLE_URL: 'https://unreviewed.invalid' } },
    { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }, { version: '3.4.1' }, {}]) {
    const f = fixture(options);
    const res = { setHeader() {}, end(body) { this.body = body; } };
    await f.operator({ method: 'GET', url: '/prepare' }, res);
    assert.equal(f.entered(), !Object.keys(options).length);
    if (!f.entered()) assert.equal(res.statusCode, 503);
    assert.equal(f.requests.length, 0);
  }
});

sdkTest('the installed Node patch gates both operator entry and shared writes before any request', async () => {
  for (const nodeVersion of [null, ['24.22.1'], '24.019.0', '24.022.1', '24.22.01', '24.22.1-rc.1',
    '24.19.0', '24.21.99', '24.22.0', '22.23.4', '25.0.0', '24.22.1', '24.22.2', '24.24.0']) {
    const allowed = ['24.22.1', '24.22.2', '24.24.0'].includes(nodeVersion);
    const f = fixture({ nodeVersion });
    const res = { setHeader() {}, end() {} };
    await f.operator({ method: 'GET', url: '/prepare' }, res);
    assert.equal(f.entered(), allowed);
    if (!allowed) assert.equal(res.statusCode, 503);
    assert.equal(await f.insert(), allowed ? 'success' : 'unknown');
    assert.equal(f.requests.length, allowed ? 1 : 0);
  }
});

sdkTest('the pinned SDK signs one Development table POST with an exact UTF-8 row snapshot', async () => {
  assert.equal(require(path.join(gateway, 'package-lock.json')).packages['node_modules/zcatalyst-sdk-node'].version, '3.4.0');
  assert.equal(require(path.join(sdk, 'package.json')).version, '3.4.0');
  const f = fixture();
  const config = f.writer.app.config;
  const expected = { ...f.row };
  const pending = f.insert();
  f.row.CONTENT = 'late mutation';
  assert.equal(await pending, 'success');
  assert.equal(f.writer.app.config, config);
  assert.ok(Object.isFrozen(config));
  assert.equal(f.requests.length, 1);
  const [wire] = f.requests;
  assert.equal(wire.host, 'api.catalyst.zoho.com');
  assert.equal(wire.method, 'POST');
  assert.equal(wire.path, '/baas/v1/project/123/table/DemoVoiceEffectsV1/row');
  assert.equal(wire.environment, 'Development');
  assert.equal(wire.project, 'synthetic-key');
  assert.equal(wire.scoped, true);
  assert.equal(wire.type, 'application/json');
  assert.equal(wire.length, String(Buffer.byteLength(wire.body)));
  assert.deepEqual(JSON.parse(wire.body), [expected]);
});

function requestAttempt(f, timeoutMs, signal) {
  let pending;
  let reads = 0;
  const auditor = { config: f.writer.app.config, zcql: () => ({ async executeZCQLQuery() {
    reads++;
    const body = f.requests[0]?.body;
    return body ? [{ [TABLE]: { ...JSON.parse(body)[0], ROWID: '456' } }] : [];
  } }) };
  const effects = createCatalystEffects({ environment: 'development', table: TABLE,
    writer: f.writer, auditor, keySecret: 'a'.repeat(64), timeoutMs }, (...args) => {
    pending = f.insertEffectOnce(...args);
    return pending;
  });
  const result = effects.commit('request', 'b'.repeat(64), 'c'.repeat(64), f.row.CONTENT, null, false, signal);
  return { result, reads: () => reads, transport: () => bounded(() => pending, 1000) };
}

sdkTest('a deadline during SDK authentication or cancellation at first pull sends no row and closes the request', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const f = fixture({ scope: 'user', onPipe: cancel ? () => controller.abort() : undefined });
    const login = Promise.withResolvers();
    const credential = f.writer.app.credential;
    const token = credential.getToken.bind(credential);
    credential.getToken = async (...args) => {
      if (!cancel) await login.promise;
      return token(...args);
    };
    const attempt = requestAttempt(f, cancel ? 1000 : 75, controller.signal);
    await assert.rejects(attempt.result, EffectMissing);
    assert.equal(attempt.reads(), 1);
    if (!cancel) assert.equal(f.requests.length, 0);
    login.resolve();
    assert.equal(await attempt.transport(), 'unknown');
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].bytes, 0);
    assert.equal(f.requests[0].body, undefined);
    assert.equal(f.requests[0].closed, true);
  }
});

sdkTest('a deadline after dispatch still reconciles the exact row without a second write', async () => {
  const f = fixture({ scope: 'user', reply() {} });
  const attempt = requestAttempt(f, 75);
  assert.equal(await attempt.result, true);
  assert.equal(attempt.reads(), 1);
  f.requests[0].respond(200, success);
  assert.equal(await attempt.transport(), 'success');
  assert.equal(f.requests.length, 1);
});

sdkTest('the alias observation transport accepts only an epoch millisecond string as content', async () => {
  const { writer, row, insertEffectOnce, requests } = fixture();
  const alias = { ...row, KIND: 'alias_arrival', CONTENT: String(Date.UTC(2026, 0, 1)) };
  for (const CONTENT of [row.CONTENT, Number(alias.CONTENT), '0' + alias.CONTENT, alias.CONTENT + '.0',
    alias.CONTENT.slice(0, 10), '0'.repeat(13), alias.CONTENT + '\n']) {
    assert.equal(await insertEffectOnce(writer, { ...alias, CONTENT }), 'unknown');
  }
  assert.equal(requests.length, 0);
  assert.equal(await insertEffectOnce(writer, alias), 'success');
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].body), [alias]);
});

sdkTest('direct alias bytes wait for the original proof and a final synchronous guard after SDK login', async () => {
  for (const outcome of ['active', 'stopped', 'unavailable', 'cancelled']) {
    const { writer, row, requests, insertEffectOnce } = fixture({ scope: 'admin' });
    const alias = { ...row, KIND: 'alias_arrival', CONTENT: String(Date.UTC(2026, 0, 1)) };
    const checking = Promise.withResolvers();
    const proof = Promise.withResolvers();
    let current = true;
    const confirmAlias = () => { checking.resolve(); return proof.promise; };
    assert.equal(await insertEffectOnce(writer, row, () => current, confirmAlias), 'unknown');
    assert.equal(requests.length, 0);
    const attempt = insertEffectOnce(writer, alias, () => current, confirmAlias);
    await bounded(() => checking.promise, 1000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].bytes, 0);
    if (outcome === 'cancelled') current = false;
    if (outcome === 'unavailable') proof.reject(new Error('Unavailable'));
    else proof.resolve(outcome !== 'stopped');
    assert.equal(await bounded(() => attempt, 1000), outcome === 'active' ? 'success' : 'unknown');
    assert.equal(requests.length, 1);
    if (outcome === 'active') assert.deepEqual(JSON.parse(requests[0].body), [alias]);
    else {
      assert.equal(requests[0].bytes, 0);
      assert.equal(requests[0].closed, true);
    }
  }
});

sdkTest('only an explicit Catalyst conflict is a duplicate and only one coherent row is success', async () => {
  for (const [status, body, expected = 'unknown'] of [
    [409, duplicate, 'duplicate'], [400, duplicate], [409, { data: { error_code: 'INVALID_DATA' } }],
    [409, 'DUPLICATE_VALUE'], [401, duplicate], [429, duplicate], [500, duplicate], [302, success],
    [200, duplicate], [200, 'invalid JSON'], [201, success, 'success'], [202, success],
    [200, { ...success, data: [] }], [200, { ...success, data: [...success.data, ...success.data] }],
    [200, { ...success, data: [{ ROWID: 456 }] }],
    [200, { ...success, data: [{ ROWID: '456', OPERATION_KEY: 'wrong' }] }],
  ]) {
    const f = fixture({ reply: wire => wire.respond(status, body) });
    assert.equal(await f.insert(), expected);
    assert.equal(f.requests.length, 1);
  }
});

sdkTest('socket loss, interrupted conflict and late completion never initiate another POST', async () => {
  for (const reply of [wire => wire.fail(), wire => wire.respond(409, duplicate, true)]) {
    const f = fixture({ reply });
    assert.equal(await f.insert(), 'unknown');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.requests.length, 1);
  }
  const f = fixture({ reply() {} });
  const pending = f.insert();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 1);
  // A host deadline can expire here. A late reply never changes the attempt budget.
  f.requests[0].respond(200, success);
  assert.equal(await pending, 'success');
  assert.equal(f.requests.length, 1);
});

sdkTest('reject drift, forged bindings and non-effect inputs without issuing a request', async () => {
  for (const options of [{ version: '3.4.1' }, { environment: 'Production' }, { freeze: false }, { debug: true }, ...[
    { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' }, { X_ZOHO_CATALYST_IS_LOCAL: 'true' },
    { X_ZOHO_CATALYST_CONSOLE_URL: 'https://elsewhere.invalid' },
    { X_ZOHO_CATALYST_REQ_RETRY: '0' }, { ZC_SECURE: 'OVERRIDE' },
    { NODE_DEBUG: 'http' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  ].map(env => ({ env }))]) {
    const f = fixture(options);
    assert.equal(await f.insert(), 'unknown');
    assert.equal(f.requests.length, 0);
  }
  const { writer, row, insertEffectOnce, requests } = fixture();
  for (const unsafe of [{ ...row, ROWID: '123' }, { ...row, OWNER: null }, { ...row, KIND: 'other' },
    { ...row, SEAL: 'invalid' }, { ...row, CONTENT: 'é'.repeat(4001) },
    { ...row, get CONTENT() { throw new Error('private'); } }]) {
    assert.equal(await insertEffectOnce(writer, unsafe), 'unknown');
  }
  assert.equal(await insertEffectOnce({ ...writer, projectId: '456' }, row), 'unknown');
  assert.equal(await insertEffectOnce({ ...writer, app: { ...writer.app } }, row), 'unknown');
  writer.app.credential.getToken = async () => { throw { statusCode: 409, code: 'DUPLICATE_VALUE' }; };
  assert.equal(await insertEffectOnce(writer, row), 'unknown');
  assert.equal(requests.length, 0);
});

sdkTest('wrong table, substituted transport and rebound client have no fallback', async () => {
  const f = fixture();
  const { app } = f.writer;
  const store = app.datastore();
  const other = store.table('OtherTable');
  const table = store.table(TABLE);
  let attempts = 0;
  other.insertRow = table.insertRow = () => { attempts++; };
  store.table = () => other;
  assert.equal(await f.insert(), 'unknown');
  store.table = () => table;
  table.requester = { app, send() { attempts++; } };
  assert.equal(await f.insert(), 'unknown');
  table.requester = store.requester;
  table.requester.app = { ...app };
  assert.equal(await f.insert(), 'unknown');
  assert.equal(attempts, 0);
  assert.equal(f.requests.length, 0);
});

function operatorRows() {
  const key = '5'.repeat(64);
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const at = 1700000000000;
  function event(visit) {
    const content = JSON.stringify({ operator: 'a'.repeat(64), at,
      id: '11111111-2222-4333-8444-000000000000', visit, setupMs: visit ? 6000 : undefined });
    return { OPERATION_KEY: key, REVISION_KEY: hash(['visit', key, content]),
      EVENT_KIND: 'visit', CONTENT: content };
  }
  const visitKey = '6'.repeat(64);
  const link = { OPERATION_KEY: key, REVISION_KEY: hash(['telephone-visit-v1', visitKey]),
    EVENT_KIND: 'telephone_visit', CONTENT: JSON.stringify({ visitKey, seal: '7'.repeat(64) }) };
  const content = JSON.stringify({ id: '11111111-2222-4333-8444-000000000000', at, seal: '8'.repeat(64) });
  const review = { OPERATION_KEY: key, REVISION_KEY: hash(['failure-review-v1', key, content]),
    EVENT_KIND: 'failure_review', CONTENT: content };
  return [event({ companyName: 'Café Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain',
    services: ['Drains'], serviceArea: ['00010'], expiresAt: at + 900000 }), event(null), link, review];
}

sdkTest('Start, Stop, assignments and manual review use one immutable strict admin insert', async () => {
  for (const row of operatorRows()) {
    const expected = { ...row };
    const f = fixture({ scope: 'admin' });
    const pending = f.insertOperatorOnce(f.writer, row);
    row.CONTENT = 'late mutation';
    assert.equal(await pending, 'success');
    assert.equal(f.requests.length, 1);
    const [wire] = f.requests;
    assert.equal(wire.admin, true);
    assert.equal(wire.scoped, false);
    assert.equal(wire.method, 'POST');
    assert.equal(wire.host, 'api.catalyst.zoho.com');
    assert.equal(wire.path, '/baas/v1/project/123/table/DemoOperatorEventsV1/row');
    assert.equal(wire.environment, 'Development');
    assert.equal(wire.length, String(Buffer.byteLength(wire.body)));
    assert.deepEqual(JSON.parse(wire.body), [expected]);
  }
});

sdkTest('the direct writer owns a separate table for Start, Stop, assignment and review', async () => {
  for (const row of operatorRows()) {
    const f = fixture({ scope: 'admin' });
    assert.equal(await f.insertDirectVisitOnce(f.writer, row), 'success');
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].path, '/baas/v1/project/123/table/DemoDirectVisitsV1/row');
    assert.deepEqual(JSON.parse(f.requests[0].body), [row]);
    const denied = fixture({ scope: 'user' });
    assert.equal(await denied.insertDirectVisitOnce(denied.writer, row), 'unknown');
    assert.equal(denied.requests.length, 0);
  }
});

sdkTest('operator insert cannot switch scope, table, kind, content, revision or project', async () => {
  const [start, stop, link, review] = operatorRows();
  for (const options of [{ scope: undefined }, { scope: 'user' }, { freeze: false }, { environment: 'Production' }]) {
    const f = fixture({ scope: 'admin', ...options });
    assert.equal(await f.insertOperatorOnce(f.writer, start), 'unknown');
    assert.equal(f.requests.length, 0);
  }
  const f = fixture({ scope: 'admin' });
  for (const row of [f.row, { ...start, CONTENT: stop.CONTENT }, { ...stop, EVENT_KIND: 'mail_self_check' },
    { ...start, OPERATION_KEY: 'a'.repeat(64) }, { ...start, ROWID: '1' },
    { ...review, OPERATION_KEY: '9'.repeat(64) }, { ...review, CONTENT: link.CONTENT },
    { ...review, CONTENT: JSON.stringify({ ...JSON.parse(review.CONTENT), seal: '' }) },
    { ...review, REVISION_KEY: stop.REVISION_KEY },
    { ...link, CONTENT: link.CONTENT + ' ' }, { ...link, REVISION_KEY: start.REVISION_KEY },
    { ...link, CONTENT: JSON.stringify({ ...JSON.parse(link.CONTENT), seal: '' }) }]) {
    assert.equal(await f.insertOperatorOnce(f.writer, row), 'unknown');
  }
  assert.equal(await f.insertEffectOnce(f.writer, link), 'unknown');
  assert.equal(await f.insertOperatorOnce({ ...f.writer, projectId: '234' }, start), 'unknown');
  assert.equal(f.requests.length, 0);
});

sdkTest('a lost or rejected journal write never repeats the POST', async () => {
  for (const row of operatorRows()) {
    for (const [reply, expected] of [[w => w.fail(), 'unknown'], [w => w.respond(409, duplicate), 'duplicate'],
      [w => w.respond(409, duplicate, true), 'unknown']]) {
      const f = fixture({ scope: 'admin', reply });
      assert.equal(await f.insertOperatorOnce(f.writer, row), expected);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.requests.length, 1);
    }
  }
});
