'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const test = require('node:test');
const { createHostClient, createHostReceiver, createVisitSender, createVisitReceiver } = require('./host-link');

const hex = () => randomBytes(32).toString('hex');
const signal = () => new AbortController().signal;
const limit = 112 * 1024;

function fixture(timeoutMs = 1000) {
  const url = 'https://synthetic.example.invalid/server/demo_link';
  const settings = { url, release: hex(), credential: hex(), now: () => 1800000000000, timeoutMs };
  const packet = { version: 1, target: settings.release, time: settings.now(), requestId: randomUUID(),
    action: 'observe', payload: { stage: 'synthetic' } };
  const headers = { Authorization: 'Bearer ' + settings.credential, 'Content-Type': 'application/json' };
  const request = (body = JSON.stringify(packet), changes = {}) =>
    new Request(url, { method: 'POST', headers, body, ...changes });
  return { settings, packet, request, headers };
}

// Web Responses constructed by the in-process receiver have no network URL.
function delivered(url, response) {
  return Object.defineProperty(response, 'url', { value: url });
}

test('one fixed private link passes only named events and correlated status, never a dispatch result object', async () => {
  const { settings } = fixture();
  const payload = { stage: 'synthetic', data: { sequence: 3 } };
  const seen = [];
  const requests = [];
  const statuses = ['pending', 'ok', 'ok', 'active', 'ok', 'ended', 'done', 'stop', 'held'];
  const handle = createHostReceiver(settings, (action, value, active) => {
    seen.push({ action, value, active: !active.aborted });
    return statuses[seen.length - 1];
  });
  const send = createHostClient(settings, async (url, init) => {
    const response = await handle(new Request(url, init));
    requests.push({ url, init, reply: await response.clone().json(), cache: response.headers.get('cache-control') });
    return delivered(url, response);
  });
  const actions = ['admission', 'accept', 'attach', 'ready', 'tool', 'reply', 'terminal', 'observe', 'stop'];
  for (const [index, action] of actions.entries()) {
    assert.equal(await send(action, payload, signal()), statuses[index]);
    assert.deepEqual(seen[index], { action, value: payload, active: true });
    const { url, init, reply, cache } = requests[index];
    assert.equal(url, settings.url);
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.equal(cache, 'no-store');
    const { requestId } = JSON.parse(init.body);
    assert.deepEqual(reply, { requestId, version: 1, status: statuses[index] });
  }
  assert.equal(new Set(requests.map(r => r.reply.requestId)).size, actions.length);
});

test('bootstrap rejects a mutable target, ambiguous credentials or an invalid deadline', () => {
  const { settings } = fixture();
  for (const change of [{ extra: true }, { credential: settings.release }, { release: '' },
    { credential: hex().slice(1) }, { now: 0 }, { timeoutMs: 0 }, { timeoutMs: 5001 },
    ...['http://synthetic.example.invalid/demo', 'https://example.invalid/', settings.url + '?x=y',
      settings.url + '#selector', settings.url + '/..', settings.url + '//demo',
      settings.url + '/%2F'].map(url => ({ url }))]) {
    assert.throws(() => createHostClient({ ...settings, ...change }, assert.fail));
    assert.throws(() => createHostReceiver({ ...settings, ...change }, assert.fail));
  }
});

test('wrong path, authentication, type, method or freshness never reaches an operation', async () => {
  const { settings, packet, request, headers } = fixture();
  let calls = 0;
  const handle = createHostReceiver(settings, () => { calls++; return 'ok'; });
  for (const input of [new Request(settings.url), new Request(settings.url + '/extra', request()),
    request(undefined, { headers: { ...headers, Authorization: 'Bearer ' + hex() } }),
    request(undefined, { headers: { 'Content-Type': 'application/json' } }),
    request(undefined, { headers: { ...headers, 'Content-Type': 'text/plain' } })]) {
    const response = await handle(input);
    assert.equal(input.bodyUsed, false);
    assert.equal(response.status, 403);
    assert.equal(response.body, null);
  }
  for (const change of [{ action: 'dispatch' }, { target: hex() }, { version: 2 }, { payload: [] },
    { payload: null }, { requestId: '' }, { time: packet.time - 1001 }, { time: packet.time + 1001 },
    { destination: settings.url }]) {
    assert.equal((await handle(request(JSON.stringify({ ...packet, ...change })))).status, 403);
  }
  for (const body of ['{}', '{', JSON.stringify(packet).replace('"stage"', '"stage":"other","stage"'),
    JSON.stringify(packet).replace('"action"', '"action":"ready","act\\u0069on"'),
    JSON.stringify({ ...packet, payload: { text: 'é'.repeat(limit / 2) } })]) {
    assert.equal((await handle(request(body))).status, 403);
  }
  assert.equal(calls, 0);
});

test('invalid local requests and cancellation spend no attempt', async () => {
  const { settings } = fixture();
  let attempts = 0;
  const send = createHostClient(settings, () => { attempts++; });
  for (const body of [null, [], 'object', { extra: undefined }, { extra: NaN }, { text: 'é'.repeat(limit / 2) }]) {
    assert.equal(await send('tool', body, signal()), 'held');
  }
  assert.equal(await send('read', {}, signal()), 'held');
  assert.equal(await send('attach', {}), 'held');
  assert.equal(await send('stop', {}, AbortSignal.abort()), 'held');
  assert.equal(attempts, 0);
});

test('a previous reply, redirect, undecided status or lost response stays held without a retry', async () => {
  const { settings } = fixture();
  let calls = 0;
  let previous;
  for (const outcome of ['first', 'replay', 'url', 'redirect', 'status', 'extra', 'duplicate', 'lost']) {
    const send = createHostClient(settings, (url, init) => {
      calls++;
      const reply = { version: 1, requestId: JSON.parse(init.body).requestId, status: 'ok' };
      if (outcome === 'first') previous = reply;
      if (outcome === 'lost') throw new Error('Synthetic lost result');
      if (outcome === 'url') url += '/other';
      if (outcome === 'extra') reply.data = {};
      if (outcome === 'status') reply.status = 'unknown';
      let body = JSON.stringify(outcome === 'replay' ? previous : reply);
      if (outcome === 'duplicate') body = body.replace('"status"', '"status":"held","status"');
      const result = new Response(body, { headers: { 'content-type': 'application/json' } });
      if (outcome === 'redirect') Object.defineProperty(result, 'redirected', { value: true });
      return delivered(url, result);
    });
    assert.equal(await send('ready', {}, signal()), outcome === 'first' ? 'ok' : 'held');
  }
  assert.equal(calls, 8);
});

test('unknown outcomes and stalled handlers reveal no body, and both deadlines abort active work', async () => {
  const { settings, request } = fixture(100);
  for (const dispatch of [() => ({ status: 'ok', extra: true }), () => { throw new Error('Synthetic failure'); }]) {
    const response = await createHostReceiver(settings, dispatch)(request());
    assert.equal(response.status, 403);
    assert.equal(response.body, null);
  }
  const active = [];
  function stall(signal) { active.push(signal); return new Promise(() => {}); }
  const handle = createHostReceiver(settings, (_, __, s) => stall(s));
  const send = createHostClient(settings, (_, init) => stall(init.signal));
  const [response, status] = await Promise.all([handle(request()), send('tool', {}, signal())]);
  assert.equal(response.status, 403);
  assert.equal(status, 'held');
  assert.deepEqual(active.map(s => s.aborted), [true, true]);
});

test('Development links sign one exact destination and body without sending the service credential', async () => {
  const origin = 'https://demo.development.catalystserverless.com';
  const control = origin + '/server/demo_direct_control/call';
  const visit = origin + '/server/demo_direct_link/visit';
  for (const [url, sender, receiver, action, status] of [
    [control, createHostClient, createHostReceiver, 'observe', 'held'],
    [visit, createVisitSender, createVisitReceiver, 'inspectVisit', 'job_unconfirmed'],
  ]) {
    const settings = { ...fixture().settings, url };
    let deliveries = 0;
    const handle = receiver(settings, () => { deliveries++; return status; });
    let message;
    const send = sender(settings, async (address, init) => {
      message = { method: init.method, headers: init.headers, body: init.body };
      return delivered(address, await handle(new Request(address, init)));
    });
    assert.equal(await send(action, { example: true }, signal()), status);
    assert.equal(deliveries, 1);
    const { headers, body } = message;
    assert.match(headers['x-sylvara-signature'], /^v1=[a-f0-9]{64}$/);
    assert.equal(new Headers(headers).has('authorization'), false);
    assert.equal(JSON.stringify(message).includes(settings.credential), false);
    const authorization = 'Bearer ' + settings.credential;
    for (const change of [{ body: body + ' ' }, { headers: { ...headers, authorization } },
      { headers: { 'Content-Type': 'application/json', authorization } }]) {
      assert.equal((await handle(new Request(url, { ...message, ...change }))).status, 403);
    }
    const other = url === control ? visit : control;
    const moved = receiver({ ...settings, url: other }, () => { deliveries++; return status; });
    assert.equal((await moved(new Request(other, message))).status, 403);
    assert.equal(deliveries, 1);
  }
});
