'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const test = require('node:test');
const { createHostReceiver } = require('./host-link');
const { createNodeHandler } = require('./node-handler');
const { fixture, NOW } = require('./test-fixture');
const { hangup } = require('./twilio');

const origin = 'https://demo.example.invalid';
const maximum = 112 * 1024;

function incoming(chunks = [Buffer.from('abc')], fields = {}) {
  return Object.assign(chunks ? Readable.from(chunks) : new PassThrough(), {
    url: '/admit', method: 'POST', rawHeaders: ['Content-Length', '3'], complete: true, ...fields,
  });
}

function outgoing() {
  return Object.assign(new EventEmitter(), { headers: {}, writes: 0,
    setHeader(key, value) { this.headers[key] = value; },
    end(body) { this.writes++; this.body = body; this.emit('finish'); } });
}

async function send(handle, req = incoming(), options = {}) {
  const res = outgoing();
  await createNodeHandler({ enabled: true, origin, handle, ...options })(req, res);
  assert.equal(res.writes, 1);
  assert.equal(res.headers['cache-control'], 'no-store');
  return res;
}

test('creation is opt-in and requires one literal HTTPS origin, handler and bounded timeout', () => {
  for (const enabled of [false, undefined, 'true', 1]) assert.equal(createNodeHandler({ enabled }), undefined);
  const options = { enabled: true, handle: () => {}, origin };
  for (const value of ['http://demo.invalid', 'https://u@demo.invalid', 'https://demo.invalid:8080',
    origin + '/', origin + '/x', origin + '?', origin + '#', origin + '/..', 'https://demo..invalid']) {
    assert.throws(() => createNodeHandler({ ...options, origin: value }));
  }
  for (const timeoutMs of [0, 1.5, 60001]) assert.throws(() => createNodeHandler({ ...options, timeoutMs }));
  assert.throws(() => createNodeHandler({ enabled: true, origin }));
});

test('a signed request uses the pinned URL and a late body cannot change the time of consent', async () => {
  const f = fixture();
  const handle = f.voice().handle;
  function request({ headers, url, rawBody }, wait) {
    return incoming(wait ? null : [rawBody], { url: new URL(url).pathname,
      rawHeaders: [...headers].flat().concat(['Host', 'alternate.invalid', 'X-Forwarded-Host', 'another.invalid',
        'Forwarded', 'proto=http', 'Content-Length', String(rawBody.length)]) });
  }
  const start = await send(handle, request(f.twilio('inbound')));
  assert.equal(start.statusCode, 200);
  assert.equal(start.headers['content-type'], 'application/xml; charset=utf-8');
  assert.match(start.body.toString(), /<Play>/);
  f.state.at += 5000;
  assert.match((await send(handle, request(f.twilio('notice')))).body.toString(), /<Gather /);
  f.state.at += 4999;
  const choice = f.twilio('choice', { Digits: '1' });
  const req = request(choice, true);
  const pending = send(handle, req);
  f.state.at = NOW + 10000;
  req.end(choice.rawBody);
  assert.equal((await pending).body.toString(), hangup);
  assert.equal(f.count('admission'), 0);
});

test('chunked delivery preserves original bytes, one signature list and only approved headers', async () => {
  const chunks = [Buffer.from([0xef, 0xbb]), Buffer.from([0xbf, 0xff, 0x00]), Buffer.from(' \r\n')];
  const fields = ['Content-Type', 'application/json', 'Webhook-Signature', 'v1,first v1,second',
    'Webhook-Timestamp', '1800000000', 'Webhook-Id', 'synthetic'];
  const req = incoming(chunks, { url: '/admit/live', rawHeaders: fields.concat(['Transfer-Encoding', 'chunked',
    'Cookie', 'ignore', 'Forwarded', 'host=other.invalid', 'X-Original-URL', '/other']) });
  let received;
  const res = await send(async request => {
    received = [request.url, request.method, [...request.headers], Buffer.from(await request.arrayBuffer())];
    return new Response(null, { status: 204, headers: { 'set-cookie': 'ignore' } });
  }, req);
  assert.deepEqual(received, [origin + '/admit/live', 'POST', [...new Headers([
    ['content-type', fields[1]], ['webhook-signature', fields[3]], ['webhook-timestamp', fields[5]],
    ['webhook-id', fields[7]]])], Buffer.concat(chunks)]);
  assert.equal(res.statusCode, 204);
  assert.deepEqual(res.headers, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
});

test('the private receiver accepts a full-sized control envelope and rejects mismatched authorization', async () => {
  const hex = () => randomBytes(32).toString('hex');
  const release = hex(), credential = hex(), time = 1800000000000, requestId = randomUUID();
  const url = '/server/demo_link';
  let calls = 0;
  const handle = createHostReceiver({ url: origin + url, release, credential, now: () => time, timeoutMs: 1000 },
    () => { calls++; return 'ok'; });
  const body = JSON.stringify({ version: 1, target: release, time, requestId, action: 'observe', payload: {} });
  const request = key => incoming([Buffer.from(body.padEnd(maximum))], { url, rawHeaders: [
    'Content-type', 'application/json', 'Content-Length', String(maximum), 'Authorization', 'Bearer ' + key] });
  const res = await send(handle, request(credential));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(res.body), { version: 1, requestId, status: 'ok' });
  assert.equal((await send(handle, request(hex()))).statusCode, 403);
  const incomplete = request(credential);
  incomplete.complete = false;
  assert.equal((await send(handle, incomplete)).statusCode, 400);
  assert.equal(calls, 1);
});

test('nonliteral targets, parsed bodies, ambiguous framing and credentials never reach the worker', async () => {
  let calls = 0;
  const handle = () => { calls++; };
  assert.equal((await send(handle, incoming([], { method: 'GET' }))).statusCode, 405);
  const invalid = ['/', '//demo.invalid', origin + '/admit', '/x/../admit', '/admit/', '/admit?',
    '/admit#', '/a//b', '/%61dmit', '/a\\b', '/é', '/admit\n'].map(url => ({ url }));
  for (const rawHeaders of [null, ['odd'], ['Content-Type', 'a', 'content-TYPE', 'b'],
    ['X-Twilio-Signature', 'one', 'x-twilio-signature', 'two'], ['authorization', 'a,b'],
    ['X-Sylvara-Signature', 'one', 'Authorization', 'other'],
    ['X-Sylvara-Signature', 'one', 'x-sylvara-signature', 'two'],
    ['X-Sylvara-Signature', 'one', 'X-Twilio-Signature', 'other'],
    ['X-Twilio-Webhooks-Signature-Settings', 'key=a,algorithm=b'],
    ['X-Twilio-Signature', 'one', 'X-Twilio-Webhooks-Signature-Settings', 'a', 'x-twilio-webhooks-signature-settings', 'b'],
    ['X-Twilio-Signature', 'one', 'X-Twilio-Webhooks-Signature-Settings', 'a,b', 'Webhook-Id', 'other'],
    ['Webhook-Id', 'id', 'Authorization', 'other'], ['Webhook-Signature', 'a\r\nb'],
    ['Content-Length', '3', 'Transfer-Encoding', 'chunked'], ['Transfer-Encoding', 'deflate'],
    ['Content-Encoding', 'gzip'], ['Content-Transfer-Encoding', 'binary'], ['Trailer', 'authorization'],
    ['Content-Length', '03'], ['content-length', String(maximum + 1)]]) invalid.push({ rawHeaders });
  for (const fields of [...invalid, { body: {} }, { rawBody: Buffer.alloc(3) }, { originalUrl: '/other' }]) {
    assert.equal((await send(handle, incoming([], fields))).statusCode, 400);
  }
  assert.equal((await send(handle, incoming().setEncoding('utf8'))).statusCode, 400);
  assert.equal(calls, 0);
});

test('truncation, excess bytes, trailers and premature close cannot earn an acknowledgment', async () => {
  const handle = async request => {
    try { await request.arrayBuffer(); } catch { /* Simulate a worker that normally returns a safe fallback. */ }
    return new Response(null, { status: 204 });
  };
  for (const req of [incoming([]), incoming([Buffer.alloc(2)]), incoming([Buffer.alloc(4)]),
    incoming([Buffer.alloc(maximum + 1)], { rawHeaders: ['transfer-encoding', 'chunked'] }),
    incoming(undefined, { complete: false }), incoming(undefined, { rawTrailers: ['test', 'value'] })]) {
    assert.equal((await send(handle, req)).statusCode, 400);
  }
  const stalled = incoming(null, { complete: false });
  const pending = send(handle, stalled);
  stalled.destroy();
  assert.equal((await pending).statusCode, 400);
});

test('only expected status and bounded success bodies escape, never private errors or redirects', async () => {
  for (const response of [() => { throw new Error('private'); }, () => Response.redirect(origin),
    () => new Response('private'), () => Response.json('x'.repeat(65536)),
    () => new Response('private', { status: 503, headers: { 'set-cookie': 'private' } })]) {
    const res = await send(async request => { await request.arrayBuffer(); return response(); });
    assert.ok([400, 503].includes(res.statusCode));
    assert.equal(res.body, undefined);
    assert.deepEqual(res.headers, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  }
});

test('only the pinned initial POST returns Reject after a failed or timed out carrier worker', async () => {
  const options = { inboundPath: '/admit' };
  const failed = async () => { throw new Error('private'); };
  for (const inboundPath of [null, '', '/admit/', '/admit?alias', '//admit']) {
    assert.throws(() => createNodeHandler({ enabled: true, origin, handle: failed, inboundPath }));
  }
  for (const fields of [{ url: '/admit/live' }, { url: '/admit/notice' }, { url: '/admit?' },
    { originalUrl: '/admit/other' }, { method: 'GET' }]) {
    const res = await send(failed, incoming([], fields), options);
    assert.equal(res.statusCode, fields.method ? 405 : 400);
    assert.equal(res.body, undefined);
  }
  for (const res of [await send(failed, incoming(), options),
    await send(() => new Promise(() => {}), incoming(null), { ...options, timeoutMs: 10 })]) {
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
    assert.equal(res.body.toString(), '<Response><Reject/></Response>');
  }
});

test('timeout aborts the worker without retry or late writes', async () => {
  let calls = 0, active, finish;
  const res = await send(request => {
    calls++;
    active = request.signal;
    return new Promise(resolve => { finish = resolve; });
  }, incoming(null), { timeoutMs: 10 });
  assert.equal(res.statusCode, 400);
  assert.equal(active.aborted, true);
  finish(Response.json('late'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(res.writes, 1);
});

test('a lost response connection interrupts a stalled read and suppresses the reply', async () => {
  for (const event of ['close', 'error']) {
    const req = incoming(null, { complete: false });
    const res = outgoing();
    let active;
    const serve = createNodeHandler({ enabled: true, origin, handle: async request => {
      active = request.signal;
      await request.arrayBuffer();
      return Response.json('late');
    } });
    const pending = serve(req, res);
    res.emit(event);
    await pending;
    assert.equal(active.aborted, true);
    assert.equal(req.destroyed, true);
    assert.equal(res.writes, 0);
  }
});
