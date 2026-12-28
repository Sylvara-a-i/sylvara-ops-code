'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join, relative, sep } = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { loadLiveServer, serveLive } = require('./live-server');
const { createJournal } = require('./journal');
const { verifyLiveStart } = require('./live-host');
const { split } = require('./split-fixture');
const { disputed } = require('./test-fixture');

const env = { SYLVARA_DEMO_LIVE: 'enabled', PORT: '10000' };
const version = '24.24.0';

test('the standalone archive contains exactly the public Live dependencies', () => {
  const root = join(__dirname, '..');
  const list = readFileSync(join(__dirname, 'live-sources.txt'), 'utf8').trim().split(/\r?\n/);
  // Follow only this entry's children. The same test process can load
  // Catalyst and Mail for other roles without shipping them to this host.
  const visited = new Set();
  function collect(mod) {
    if (visited.has(mod)) return;
    visited.add(mod);
    mod.children.forEach(collect);
  }
  collect(require.cache[require.resolve('./live-server')]);
  const files = [...visited].map(mod => relative(root, mod.filename).split(sep).join('/')).sort();
  assert.deepEqual(list, files);
  for (const file of list) {
    assert.match(file, /^(?:[a-z0-9_-]+\/)*[a-z0-9-]+\.(?:js|json)$/);
    assert.doesNotMatch(file, /node_modules|fixture|private-|\.test\.|mail-|twilio-transport|development-operator/);
  }
});

function command(apiKey) {
  return JSON.stringify({ apiKey });
}

function privateFiles() {
  const { enabled, now, ...config } = split().settings;
  config.expiresAt = Date.now() + 60000;
  config.previousRelease = null;
  const buffers = [];
  function readSettings(path) {
    assert.equal(path, '/etc/secrets/sylvara-demo-live.json');
    assert.equal(buffers.length, 0);
    const settings = Buffer.from(JSON.stringify(config));
    buffers.push(settings);
    return settings;
  }
  function readCommand(path) {
    assert.equal(path, '/etc/secrets/sylvara-demo-command.json');
    assert.equal(buffers.length, 1);
    const key = Buffer.from(command(randomBytes(32).toString('hex')));
    buffers.push(key);
    return key;
  }
  return { config, buffers, readSettings, readCommand };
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
    assert.throws(() => loadLiveServer({ ...env, ...patch }, version, files.readSettings, files.readCommand),
      /configuration unavailable/);
    assert.equal(files.buffers.length, 0);
  }
  for (const v of ['24.19.0', '24.22.0', '25.0.0', '24.24.0-rc.1']) {
    const invalid = privateFiles();
    assert.throws(() => loadLiveServer(env, v, invalid.readSettings, invalid.readCommand), /configuration unavailable/);
    assert.equal(invalid.buffers.length, 0);
  }
});

test('one exact release is loaded privately, invalid or duplicate settings never reach a listener', async () => {
  const files = privateFiles();
  const options = loadLiveServer(env, '24.22.1', files.readSettings, files.readCommand);
  assert.deepEqual(Object.keys(options).sort(), ['origin', 'port', 'previousRelease', 'timeoutMs', 'worker']);
  assert.equal(options.previousRelease, null);
  assert.equal(options.port, 10000);
  assert.equal(options.origin, new URL(files.config.base).origin);
  assert.equal(await options.worker.shutdown(), 'no_local_session');
  assert.equal(files.buffers.length, 2);
  assert.ok(files.buffers.every(bytes => bytes.every(b => b === 0)));
  const later = privateFiles();
  later.config.previousRelease = randomBytes(32).toString('hex');
  assert.equal(loadLiveServer(env, version, later.readSettings, later.readCommand).previousRelease,
    later.config.previousRelease);
  for (const patch of [{ previousRelease: undefined }, { previousRelease: 'invalid' }, { previousRelease: 0 },
    { expiresAt: Date.now() }, { base: 'https://authority.example.invalid/demo' },
    { policy: {} }, { extra: true }, { release: null }, { timeoutMs: 5001 }]) {
    const f = privateFiles();
    Object.assign(f.config, patch);
    assert.throws(() => loadLiveServer(env, version, f.readSettings, f.readCommand), /configuration unavailable/);
    assert.ok(f.buffers.every(bytes => bytes.every(b => b === 0)));
  }
  const same = privateFiles();
  same.config.previousRelease = same.config.release;
  assert.throws(() => loadLiveServer(env, version, same.readSettings, same.readCommand), /configuration unavailable/);
  const valid = JSON.stringify(files.config);
  for (const text of ['unprintable-fixture', '{"project":"override",' + valid.slice(1),
    '{"previousRelease":null,' + valid.slice(1), 'null']) {
    let opened = false;
    assert.throws(() => loadLiveServer(env, version, () => Buffer.from(text), () => { opened = true; }),
      { message: 'Live worker configuration unavailable.' });
    assert.equal(opened, false);
  }
  for (const extra of [Buffer.from([239, 187, 191]), Buffer.from([255])]) {
    const bad = privateFiles();
    assert.throws(() => loadLiveServer(env, version, bad.readSettings,
      path => Buffer.concat([extra, bad.readCommand(path)])), /configuration unavailable/);
  }
  for (const wrong of [command(files.config.webhookSecret), command(files.config.link.credential),
    command(randomBytes(32).toString('hex') + '\n'), JSON.stringify(files.config)]) {
    assert.throws(() => loadLiveServer(env, version, () => Buffer.from(JSON.stringify(files.config)),
      () => Buffer.from(wrong)), /configuration unavailable/);
  }
});

function mount(worker, overrides = {}, selection = {}) {
  const signals = new EventEmitter();
  const server = Object.assign(new EventEmitter(), {
    closes: 0, forced: 0,
    listen(options) { this.options = options; },
    close(done) { this.closes++; done(); },
    closeAllConnections() { this.forced++; },
    ...overrides,
  });
  let deadline;
  const result = serveLive({ port: 10000, origin: 'https://live.example.invalid', timeoutMs: 4000, worker, ...selection },
    { signals, serverFactory(options, handle) {
      assert.equal(options.headersTimeout, selection.timeoutMs ?? 4000);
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

// Model independently stored operator decisions. The process under test
// is given only the Live role, which has no assignment or journal writer.
async function linked(previousRelease, changes = {}) {
  const fixture = split();
  const { f, settings: { release, link } } = fixture;
  const journal = createJournal({ effects: f.db.open(), keySecret: f.options.keySecret, release });
  const credential = journal.seal('line-channel', link.credential);
  const proof = { release, credential, liveChannel: journal.seal('line-live', link.url, credential),
    operatorChannel: journal.seal('line-operator', 'fixture'), ...changes };
  assert.equal(await journal.claim(previousRelease ? 'line_successor' : 'line_initial', previousRelease ?? release,
    proof, AbortSignal.timeout(4000)), true);
  return fixture;
}

for (const previousRelease of [null, 'b'.repeat(64)]) {
  const position = previousRelease === null ? 'first' : 'successor';
  test('a ' + position + ' standalone worker confirms its own Link before opening the port', async () => {
    const { render, actions, state } = await linked(previousRelease);
    const opened = Promise.withResolvers();
    const { signals, result, server } = mount(render(), {
      listen(options) { this.options = options; opened.resolve(); },
    }, { previousRelease });
    assert.equal(server.options, undefined);
    await Promise.race([opened.promise, result.then(() => assert.fail('listener refused'))]);
    assert.deepEqual(server.options, { port: 10000, host: '0.0.0.0' });
    assert.deepEqual(actions.map(a => a.action), ['handoff']);
    assert.deepEqual(actions.map(a => a.payload.previous), [previousRelease]);
    assert.equal(actions[0].payload.startup, true);
    signals.emit('SIGTERM');
    assert.equal(await result, 'no_local_session');
    assert.equal(state.requests.length + state.messages.length, 0);
  });

  test('an uncertain or spent ' + position + ' Link leaves no listener, send or automatic retry', async () => {
    for (const fault of ['missing', 'release', 'credential', 'liveChannel', 'operatorChannel',
      'predecessor', 'policy', 'lost', 'spent']) {
      const patch = ['release', 'credential', 'liveChannel'].includes(fault) ? { [fault]: '1'.repeat(64) }
        : fault === 'operatorChannel' ? { operatorChannel: null } : {};
      const { render, state, dial, actions, settings } = fault === 'missing' ? split() : await linked(previousRelease, patch);
      if (fault === 'lost') state.lostAction = 'handoff';
      if (fault === 'spent') await dial();
      const current = fault === 'predecessor' ? 'd'.repeat(64) : previousRelease;
      const worker = render(fault === 'policy' ? { maxCallSeconds: settings.maxCallSeconds - 1 } : {});
      const { result, server, signals } = mount(worker, {}, { previousRelease: current });
      assert.equal(await result, 'start_unconfirmed', fault);
      assert.equal(server.options, undefined, fault);
      assert.equal(server.closes, 0);
      assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0);
      assert.deepEqual(actions.map(a => a.action), ['handoff']);
      assert.equal(state.requests.length + state.messages.length, 0);
    }
  });
}

test('termination or timeout during a cold read prevents a late successful reply from listening', async () => {
  for (const closed of [true, false]) {
    const { render, actions, state } = await linked(null);
    const seen = Promise.withResolvers(), returned = Promise.withResolvers();
    state.afterControl = () => { seen.resolve(); return returned.promise; };
    const { result, signals, server } = mount(render(), {}, { previousRelease: null, timeoutMs: closed ? 4000 : 150 });
    await Promise.race([seen.promise, result.then(() => assert.fail('no read'))]);
    if (closed) signals.emit('SIGINT');
    else await new Promise(resolve => setTimeout(resolve, 175));
    returned.resolve();
    assert.equal(await result, closed ? 'no_local_session' : 'start_unconfirmed');
    assert.equal(server.options, undefined);
    assert.equal(server.closes, 0);
    assert.deepEqual(actions.map(a => a.action), ['handoff']);
  }
  const { render, actions, settings } = split();
  const signal = AbortSignal.timeout(2000);
  await assert.rejects(verifyLiveStart({}, null, signal));
  await assert.rejects(verifyLiveStart(render(), settings.release, signal));
  await assert.rejects(verifyLiveStart(render(), null, AbortSignal.abort()));
  assert.deepEqual(actions, []);
});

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
