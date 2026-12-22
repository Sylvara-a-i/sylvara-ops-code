'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { loadLiveServer, serveLive } = require('./live-server');
const { split } = require('./split-fixture');
const { disputed } = require('./test-fixture');

const env = { SYLVARA_DEMO_LIVE: 'enabled', PORT: '10000' };
const version = '24.24.0';

function command(apiKey) {
  return JSON.stringify({ apiKey });
}

function privateFiles() {
  const { enabled, now, ...config } = split().settings;
  config.expiresAt = Date.now() + 60000;
  const buffers = [];
  function read(path) {
    let value;
    if (path === '/etc/secrets/sylvara-demo-live.json') value = JSON.stringify(config);
    else if (path === '/etc/secrets/sylvara-demo-command.json') value = command(randomBytes(32).toString('hex'));
    else assert.fail('unrecognized test source');
    const buf = Buffer.from(value);
    buffers.push(buf);
    return buf;
  }
  return { config, buffers, read };
}

test('no private configuration, listener or signal registration before explicit enablement', async () => {
  for (const value of [undefined, '', 'true', '1', 'ENABLED']) {
    const options = loadLiveServer({ ...env, SYLVARA_DEMO_LIVE: value }, version, assert.fail);
    assert.equal(options, undefined);
    assert.equal(await serveLive(options, { serverFactory: assert.fail }), 'disabled');
  }
  for (const patch of [{ PORT: '0' }, { PORT: '65536' }, { PORT: '80.0' }, { PORT: '080' }, { PORT: 80 },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }]) {
    const files = privateFiles();
    assert.throws(() => loadLiveServer({ ...env, ...patch }, version, files.read), /configuration unavailable/);
    assert.equal(files.buffers.length, 0);
  }
  for (const v of ['24.19.0', '24.22.0', '25.0.0', '24.24.0-rc.1']) {
    assert.throws(() => loadLiveServer(env, v, privateFiles().read), /configuration unavailable/);
  }
});

test('one exact release is loaded privately, invalid or duplicate settings never reach a listener', async () => {
  const files = privateFiles();
  const options = loadLiveServer(env, '24.22.1', files.read);
  assert.deepEqual(Object.keys(options).sort(), ['origin', 'port', 'timeoutMs', 'worker']);
  assert.equal(options.port, 10000);
  assert.equal(options.origin, new URL(files.config.base).origin);
  assert.equal(await options.worker.shutdown(), 'no_local_session');
  assert.equal(files.buffers.length, 2);
  assert.ok(files.buffers.every(bytes => bytes.every(b => b === 0)));
  for (const patch of [{ expiresAt: Date.now() }, { base: 'https://authority.example.invalid/demo' },
    { policy: {} }, { extra: true }, { release: null }, { timeoutMs: 5001 }]) {
    const f = privateFiles();
    Object.assign(f.config, patch);
    assert.throws(() => loadLiveServer(env, version, f.read), /configuration unavailable/);
    assert.ok(f.buffers.every(bytes => bytes.every(b => b === 0)));
  }
  const valid = JSON.stringify(files.config);
  for (const text of ['unprintable-fixture', '{"project":"override",' + valid.slice(1), 'null']) {
    assert.throws(() => loadLiveServer(env, version, path => path.endsWith('live.json') ? Buffer.from(text) : files.read(path)),
      { message: 'Live worker configuration unavailable.' });
  }
  for (const extra of [Buffer.from([239, 187, 191]), Buffer.from([255])]) {
    const bad = privateFiles();
    assert.throws(() => loadLiveServer(env, version, path => path.endsWith('live.json') ? bad.read(path)
      : Buffer.concat([extra, bad.read(path)])), /configuration unavailable/);
  }
  for (const wrong of [command(files.config.webhookSecret), command(files.config.link.credential),
    command(randomBytes(32).toString('hex') + '\n'), JSON.stringify(files.config)]) {
    assert.throws(() => loadLiveServer(env, version, path => path.endsWith('live.json')
      ? Buffer.from(JSON.stringify(files.config)) : Buffer.from(wrong)), /configuration unavailable/);
  }
});

function mount(worker, overrides = {}) {
  const signals = new EventEmitter();
  const server = Object.assign(new EventEmitter(), {
    closes: 0, forced: 0,
    listen(options) { this.options = options; },
    close(done) { this.closes++; done(); },
    closeAllConnections() { this.forced++; },
    ...overrides,
  });
  let deadline;
  const result = serveLive({ port: 10000, origin: 'https://live.example.invalid', timeoutMs: 4000, worker },
    { signals, serverFactory(options, handle) {
      assert.equal(options.headersTimeout, 4000);
      server.on('request', handle);
      return server;
    }, timer(callback, ms) {
      assert.equal(ms, 25000);
      deadline = callback;
    } });
  function post(event, url = '/admit/live', type = 'request') {
    const { rawBody, headers } = event;
    const req = Object.assign(Readable.from([rawBody]), { method: 'POST', url, complete: true,
      rawHeaders: [...headers].flat().concat('Content-Length', String(rawBody.length)) });
    return new Promise((resolve, reject) => {
      const res = Object.assign(new EventEmitter(), { headers: {},
        setHeader(key, value) { this.headers[key] = value; },
        writeHead(statusCode, values) { Object.assign(this.headers, values); this.statusCode = statusCode; },
        destroy: () => reject(new Error('unexpected disconnect')),
        end(body) { this.emit('finish'); resolve({ status: this.statusCode, headers: this.headers, body }); },
      });
      server.emit(type, req, res);
    });
  }
  return { post, signals, server, result, expire: () => deadline() };
}

test('a pending admission on termination drains once and further keep-alive requests are refused', async () => {
  const { f, state, dial, render, actions } = split();
  const { result, server, signals, post } = mount(render());
  assert.deepEqual(server.options, { port: 10000, host: '0.0.0.0' });
  await dial();
  const event = f.incoming();
  for (const path of ['/admit', '/admit/stop', '/admit/advance', '/admit/retire', '/admit/live/accept']) {
    assert.equal((await post(event, path)).status, 404);
  }
  assert.equal((await post(event, undefined, 'checkContinue')).status, 503);
  assert.equal(actions.length, 0);
  const admitted = Promise.withResolvers(), release = Promise.withResolvers();
  state.afterControl = async action => {
    if (action === 'admission') {
      admitted.resolve();
      await release.promise;
    }
  };
  const first = post(event);
  await Promise.race([admitted.promise, first.then(() => assert.fail('missing admission'))]);
  signals.emit('SIGTERM');
  signals.emit('SIGINT');
  const late = await post(event);
  assert.equal(late.status, 503);
  assert.equal(late.headers.connection, 'close');
  release.resolve();
  assert.equal((await first).status, 204);
  assert.equal(await result, 'restoration_pending');
  assert.deepEqual(actions.map(row => row.action), ['admission', 'stop']);
  assert.equal(server.closes, 1);
  assert.equal(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT'), 0);
  assert.equal(state.requests.length, 0);
  assert.equal(state.messages.length, 0);
});

test('a queued Live close survives a termination signal, including a lost reply', async () => {
  const { f, state, dial, screen, render, actions, authority } = split();
  const { result, signals, post } = mount(render());
  await dial();
  const first = await post(f.incoming());
  assert.equal(first.status, 204);
  assert.equal(first.body, undefined);
  assert.equal(first.headers['cache-control'], 'no-store');
  await screen();
  state.at += 3000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at += 7000;
  assert.equal(await f.tool(2, true), 'received');
  state.at += 10000;
  await f.hangup();
  state.lostAction = 'terminal';
  const terminal = f.close();
  signals.emit('SIGTERM');
  assert.equal(await terminal, 'hold');
  assert.equal(await result, 'reconciliation_pending');
  assert.equal(actions.some(row => row.action === 'stop'), false);
  assert.equal(await authority().settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  assert.equal(await f.dispatch(), 'replay');
  assert.equal(state.messages.length, 1);
});

test('listener and worker must both drain, with bounded handling for errors and a stalled connection', async () => {
  let calls = 0;
  const worker = { handle: assert.fail, shutdown() { calls++; return 'no_local_session'; } };
  for (const listen of [function () { throw new Error('in use'); }, function () { this.emit('error'); }]) {
    const { result, server } = mount(worker, { listen });
    assert.equal(await result, 'stop_unconfirmed');
    assert.equal(server.closes, 1);
  }
  assert.equal(calls, 2);
  for (const shutdown of [async () => { throw new Error('private'); }, () => 'not-a-result']) {
    const { result, signals } = mount({ handle: assert.fail, shutdown });
    signals.emit('SIGINT');
    assert.equal(await result, 'stop_unconfirmed');
  }
  for (const stalled of [false, true]) {
    let release;
    const { result, signals, expire, server } = mount(worker, { close(done) { release = done; } });
    signals.emit('SIGTERM');
    let done = false;
    result.then(() => { done = true; });
    await tick();
    assert.equal(done, false);
    if (stalled) expire();
    else release();
    assert.equal(await result, stalled ? 'stop_unconfirmed' : 'no_local_session');
    assert.equal(server.forced, Number(stalled));
    if (stalled) release();
  }
});
