'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { createEffectRows, TABLE } = require('./catalyst-effect-records');

const gateway = path.resolve(__dirname, '../functions/revenue_desk_call_gateway');
const sdk = path.join(gateway, 'node_modules/zcatalyst-sdk-node');
const sdkTest = fs.existsSync(path.join(sdk, 'package.json')) ? test
  : name => test.skip(name + ' (gateway SDK is not installed)');
const source = path.resolve(__dirname, 'catalyst-effect-insert.js');
const success = { status: 'success', data: [{ ROWID: '456' }] };
const duplicate = { status: 'failure', data: { error_code: 'DUPLICATE_VALUE', message: 'private' } };

// Execute the installed SDK and the adapter together, with no network, host
// configuration, token files, telemetry or real credentials in the VM.
function fixture({ env = {}, version, environment = 'Development', freeze = true,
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
    return req;
  }
  const allowed = new Set(['package.json', 'lib/catalyst-app.js', 'lib/datastore/datastore.js',
    'lib/datastore/table.js', 'lib/datastore/bulk-job.js', 'lib/utils/api-request.js',
    'lib/utils/constants.js', 'lib/utils/credential.js', 'lib/utils/error.js', 'lib/utils/helper.js',
    'lib/utils/request-agent.js', 'lib/utils/validator.js'].map(name => path.join(sdk, name)));
  allowed.add(source);
  const cache = new Map([
    ['./catalyst-effect-records', { TABLE }],
    ['https', { Agent, request }], ['http', { Agent, request: forbidden }],
    ['fs', { readFileSync: forbidden }], ['path', path], ['url', require('node:url')],
    ['util', require('node:util')], ['node:util', require('node:util')],
    ['node:stream', require('node:stream')], ['querystring', require('node:querystring')],
    [path.join(sdk, 'lib/apminsight.js'), { startTracker: forbidden }],
    [path.join(sdk, 'lib/utils/logger.js'), { LOGGER: { debug() {}, fine: forbidden, warn() {} } }],
  ]);
  const context = vm.createContext({ Buffer, process: { env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development', ...env } } });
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
  const { CatalystApp } = load(path.join(sdk, 'lib/catalyst-app.js'));
  const { CatalystCredential } = load(path.join(sdk, 'lib/utils/credential.js'));
  const credential = new CatalystCredential({
    adminType: 'token', adminToken: 'synthetic-admin',
    'x-zc-user-cred-type': 'token', 'x-zc-user-cred-token': 'synthetic-user',
  });
  const projectId = '123';
  const app = new CatalystApp({ projectId, projectKey: 'synthetic-key', environment, credential });
  if (freeze) Object.freeze(app.config);
  const { insertEffectOnce } = load(source);
  const { effect } = createEffectRows('a'.repeat(64));
  const row = effect('request', 'b'.repeat(64), 'c'.repeat(64), JSON.stringify({ issue: 'Synthetic café' }));
  const writer = Object.freeze({ app, projectId });
  return { requests, writer, row, insert: () => insertEffectOnce(writer, row), insertEffectOnce };
}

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
  for (const options of [{ version: '3.4.1' }, { environment: 'Production' }, { freeze: false }, ...[
    { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' }, { X_ZOHO_CATALYST_IS_LOCAL: 'true' },
    { X_ZOHO_CATALYST_CONSOLE_URL: 'https://elsewhere.invalid' },
    { X_ZOHO_CATALYST_REQ_RETRY: '0' }, { ZC_SECURE: 'OVERRIDE' },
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
