'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { installOfflineGuard } = require('../../revenue-desk-release/test/helpers/offline-guard');
const { createOpenAITransport } = require('./openai-transport');

// The canonical verifier runs the real SDK contract in this same process.
// Keep the extra package and network veto inside each transport exercise.
function offlineTest(name, run) {
  test(name, async t => {
    const guard = installOfflineGuard();
    t.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
    await run();
  });
}

const base = '/v1/live/sessions/live_synthetic/';
const apiKey = 'synthetic-secret-value';
const unavailable = { message: 'Live transport unavailable.' };
const success = (url, body = '', status = 200) => Object.defineProperty(
  new Response(body, { status }), 'url', { value: url });

function fixture(fetch = success) {
  const posts = [];
  const frames = [];
  const sockets = [];
  const controller = new AbortController();
  const { signal } = controller;
  let disconnected = 0;
  class Socket extends EventTarget {
    constructor(url, options) {
      super();
      Object.assign(this, { url, options, bufferedAmount: 0, readyState: 0, sent: [], closes: 0 });
      sockets.push(this);
    }
    fire(type) { this.dispatchEvent(new Event(type)); }
    open() { this.readyState = 1; this.fire('open'); }
    message(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
    send(raw) { this.sent.push(raw); }
    close() { this.closes++; this.readyState = 3; this.fire('close'); }
  }
  const transport = createOpenAITransport({ apiKey, WebSocketImpl: Socket,
    fetchImpl(url, options) { posts.push({ url, options }); return fetch(url); } });
  const request = (action, body, overrides = {}) =>
    transport.request({ path: base + action, signal, method: 'POST', body, ...overrides });
  const attach = overrides => transport.attach({ path: base + 'attach', signal, receive: raw => frames.push(raw),
    disconnect: () => { disconnected++; }, ...overrides });
  return { posts, frames, sockets, request, attach, controller, signal, disconnected: () => disconnected };
}

offlineTest('fixed HTTPS accepts only the three SIP controls and strips unrelated arguments', async () => {
  const f = fixture();
  const session = { type: 'live', model: 'gpt-live-1.2', store: false };
  assert.deepEqual(await f.request('accept', { session, ignored: 'discard' }), { status: 200 });
  await f.request('reject', { status_code: 486 });
  await f.request('hangup');
  assert.deepEqual(f.posts.map(({ url }) => url),
    ['accept', 'reject', 'hangup'].map(action => 'https://api.openai.com' + base + action));
  assert.deepEqual(f.posts.map(p => p.options.body),
    [JSON.stringify({ session }), '{"status_code":486}', undefined]);
  for (const { options: o } of f.posts) {
    assert.equal(o.method, 'POST');
    assert.equal(o.redirect, 'error');
    assert.equal(o.credentials, 'omit');
    assert.equal(o.cache, 'no-store');
    assert.equal(o.signal, f.signal);
    assert.ok(o.headers.Authorization === 'Bearer ' + apiKey);
  }
});

offlineTest('invalid session targets, unexpected operations, bad credentials and cancellation cannot dispatch', async () => {
  const f = fixture();
  for (const path of [base + 'hangup?next=1', base + 'attach', base + 'transfer',
    base + '../other/hangup', '//example.invalid/hangup', base + 'hangup#suffix']) {
    await assert.rejects(f.request('hangup', undefined, { path }), unavailable);
    if (path !== base + 'attach') await assert.rejects(f.attach({ path }));
  }
  await assert.rejects(f.request('hangup', {}, { method: 'GET' }));
  await assert.rejects(f.request('accept', { session: { type: 'live', model: 'other', store: false } }));
  await assert.rejects(f.request('reject', { status_code: 200 }));
  await assert.rejects(f.request('hangup', {}));
  for (const apiKey of ['invalid\r\nheader-value', null, Buffer.alloc(32)]) {
    assert.throws(() => createOpenAITransport({ apiKey }));
  }
  f.controller.abort();
  await assert.rejects(f.request('hangup'));
  await assert.rejects(f.attach());
  assert.deepEqual([f.posts, f.sockets], [[], []]);
});

offlineTest('ambiguous or nonempty responses fail once without exposing provider data or retrying', async () => {
  for (const fetch of [url => success(url, 'discard'), url => success(url, 'discard', 429),
    url => success(url, '', 307), () => success('https://example.invalid/'),
    () => { throw new Error('discard'); }]) {
    const f = fixture(fetch);
    await assert.rejects(f.request('hangup'), unavailable);
    assert.equal(f.posts.length, 1);
  }
});

offlineTest('WSS arms listeners before replay and does not reuse the attach deadline during the call', async () => {
  const f = fixture();
  const attached = f.attach();
  const [socket] = f.sockets;
  assert.equal(socket.url, 'wss://api.openai.com' + base + 'attach');
  assert.ok(socket.options.headers.Authorization === 'Bearer ' + apiKey);
  socket.open();
  socket.message('{"type":"session.started"}');
  const connection = await attached;
  f.controller.abort();
  assert.deepEqual(f.frames, ['{"type":"session.started"}']);
  assert.deepEqual(socket.sent, []);
  connection.send('{"type":"response.create"}');
  assert.deepEqual(socket.sent, ['{"type":"response.create"}']);
  socket.bufferedAmount = 32768;
  assert.throws(() => connection.send('{}'), unavailable);
  connection.close();
  connection.close();
  socket.message('late');
  await Promise.resolve();
  assert.deepEqual([socket.closes, f.disconnected(), f.frames.length], [1, 0, 1]);
});

offlineTest('cancellation during WSS upgrade or early loss cannot reconnect or leak a late socket', async () => {
  for (const event of ['abort', 'error', 'close']) {
    const f = fixture();
    const opening = f.attach();
    const [socket] = f.sockets;
    if (event === 'abort') f.controller.abort();
    else socket.fire(event);
    socket.open();
    await assert.rejects(opening, unavailable);
    assert.deepEqual([f.sockets.length, socket.closes, f.disconnected()], [1, 1, 0]);
  }
});

offlineTest('an established connection reports one disconnect on malformed input or transport failure', async () => {
  for (const event of ['binary', 'error', 'close', 'reader']) {
    const f = fixture();
    const opening = f.attach(event === 'reader' ? { receive: async () => { throw new Error('discard'); } } : {});
    const [socket] = f.sockets;
    socket.open();
    const connection = await opening;
    if (event === 'binary') socket.message(new ArrayBuffer(1));
    else if (event === 'reader') socket.message('{}');
    else socket.fire(event);
    await new Promise(resolve => setImmediate(resolve));
    socket.fire('error');
    assert.deepEqual([f.sockets.length, socket.closes, f.disconnected()], [1, 1, 1]);
    assert.throws(() => connection.send('{}'), unavailable);
  }
});
