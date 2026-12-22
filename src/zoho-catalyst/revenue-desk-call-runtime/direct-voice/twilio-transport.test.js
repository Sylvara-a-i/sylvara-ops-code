'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createTwilioTransport, createTwilioReader } = require('./twilio-transport');

function setup() {
  const sid = 'CA' + '1'.repeat(32);
  const accountSid = 'AC' + '2'.repeat(32);
  const reader = { keySid: 'SK' + 'a'.repeat(32), secret: randomBytes(20).toString('hex') };
  const controller = { keySid: 'SK' + 'b'.repeat(32), secret: randomBytes(20).toString('hex') };
  const state = { requests: [], reply: {}, changes: {} };
  const resource = { sid, account_sid: accountSid, direction: 'inbound', parent_call_sid: null, status: 'completed',
    from: '+12025550101', to: '+12025550102', duration: '40', end_time: 'Sat, 22 Aug 2026 12:00:40 +0000',
    date_created: 'Sat, 22 Aug 2026 12:00:00 +0000', caller_name: 'Excluded', subresource_uris: { recordings: 'Excluded' } };
  const options = { accountSid, reader, controller, async fetchImpl(url, init) {
    state.requests.push({ url, ...init });
    if (state.lost) throw new Error('Excluded response for ' + sid);
    const raw = state.raw ?? JSON.stringify({ ...resource, ...state.changes });
    const response = new Response(raw, { headers: { 'content-type': 'application/json; charset=utf-8' } });
    return { url, status: 200, body: response.body, headers: response.headers, redirected: false, ...state.reply };
  } };
  return { sid, accountSid, options, resource, state, ...createTwilioTransport(options),
    signal: new AbortController().signal };
}

test('the independent Call reader projects only evidence, and containment has one fixed operation', async () => {
  const f = setup();
  const { subresource_uris, caller_name, ...expected } = f.resource;
  assert.deepEqual(await f.readCall(f.sid, f.signal), expected);
  assert.equal(await f.endCall(f.sid, f.signal), 'acknowledged');
  assert.equal(f.state.requests.length, 2);
  const [read, end] = f.state.requests;
  for (const [entry, credential] of [[read, f.options.reader], [end, f.options.controller]]) {
    assert.equal(entry.url, 'https://api.twilio.com/2010-04-01/Accounts/' + f.accountSid + '/Calls/' + f.sid + '.json');
    assert.equal(entry.redirect, 'error');
    assert.equal(entry.credentials, 'omit');
    assert.equal(entry.cache, 'no-store');
    assert.equal(entry.headers.Authorization, 'Basic ' + Buffer.from(credential.keySid + ':' + credential.secret).toString('base64'));
  }
  assert.equal(read.method, 'GET');
  assert.equal(read.body, undefined);
  assert.equal(end.method, 'POST');
  assert.equal(end.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(end.body, 'Status=completed');
});

test('the settlement reader exposes one bound GET and only the original call evidence', async () => {
  const f = setup();
  const { controller, ...options } = f.options;
  const worker = createTwilioReader(options);
  assert.ok(Object.isFrozen(worker));
  assert.deepEqual(Object.keys(worker), ['readCall']);
  const { subresource_uris, caller_name, ...expected } = f.resource;
  const result = await worker.readCall(f.sid, f.signal, true);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, expected);
  assert.equal(f.state.requests.length, 1);
  const [request] = f.state.requests;
  assert.equal(request.url, 'https://api.twilio.com/2010-04-01/Accounts/' + f.accountSid + '/Calls/' + f.sid + '.json');
  assert.equal(request.method, 'GET');
  assert.equal(request.body, undefined);
  assert.equal(request.redirect, 'error');
  assert.equal(request.cache, 'no-store');
  f.state.reply.status = 404;
  assert.equal(await worker.readCall(f.sid, f.signal), null);
});

test('the settlement role rejects a controller, extra authority and unscoped lookups', async () => {
  const f = setup();
  const { controller, ...options } = f.options;
  for (const change of [{ controller }, { controller: undefined }, { endCall: f.endCall },
    { reader: { ...options.reader, controller } }, { accountSid: f.accountSid + '/Calls' }, { reader: {} }]) {
    assert.throws(() => createTwilioReader({ ...options, ...change }));
  }
  const { readCall } = createTwilioReader(options);
  for (const sid of [undefined, '', f.sid + '/Recordings', f.sid + '?other']) {
    await assert.rejects(readCall(sid, f.signal), /^Error: Carrier evidence unavailable\.$/);
  }
  await assert.rejects(readCall(f.sid, AbortSignal.abort()), /^Error: Carrier evidence unavailable\.$/);
  assert.equal(f.state.requests.length, 0);
});

async function checkCancellation(f, operation) {
  const pending = Promise.withResolvers();
  let canceled = 0;
  f.state.reply.body = new ReadableStream({
    pull() { pending.resolve(); },
    cancel() { canceled++; },
  }, { highWaterMark: 0 });
  const abort = new AbortController();
  const result = operation(f.sid, abort.signal);
  await pending.promise;
  abort.abort();
  await assert.rejects(result, /^Error: Carrier evidence unavailable\.$/);
  assert.equal(canceled, 1);
  assert.equal(f.state.requests.length, 1);
  assert.ok(f.state.requests[0].signal.aborted);
}

test('canceling an active settlement read drops the stream, never retries and exposes no provider details', async () => {
  const f = setup();
  const { controller, ...options } = f.options;
  const { readCall } = createTwilioReader(options);
  await checkCancellation(f, readCall);
  f.state.lost = true;
  await assert.rejects(readCall(f.sid, f.signal), /^Error: Carrier evidence unavailable\.$/);
  assert.equal(f.state.requests.length, 2);
});

test('only an exact read-only 404 denotes a temporarily absent resource', async () => {
  const f = setup();
  f.state.reply.status = 404;
  assert.equal(await f.readCall(f.sid, f.signal), null);
  await assert.rejects(f.endCall(f.sid, f.signal));
  f.state.reply.redirected = true;
  await assert.rejects(f.readCall(f.sid, f.signal));
  assert.equal(f.state.requests.length, 3);
});

test('no unbound path, shared credential, expired request or arbitrary command reaches Twilio', async () => {
  const f = setup();
  assert.throws(() => createTwilioTransport({ ...f.options, controller: f.options.reader }));
  assert.throws(() => createTwilioTransport({ ...f.options, accountSid: f.accountSid + '/' }));
  for (const sid of ['', f.sid + '/..', f.sid + '?', [f.sid]]) {
    await assert.rejects(f.endCall(sid, f.signal), /^Error: Carrier evidence unavailable\.$/);
  }
  await assert.rejects(f.readCall(f.sid, AbortSignal.abort()));
  assert.equal(f.state.requests.length, 0);
});

test('mismatched, ambiguous or truncated responses and redirects disclose no body and never trigger retries', async () => {
  for (const fault of [
    { reply: { status: 429 } }, { reply: { status: 500 } }, { reply: { redirected: true } },
    { reply: { url: 'https://example.invalid/' } }, { changes: { account_sid: 'other' } }, { changes: { sid: 'other' } },
    { reply: { headers: new Headers({ 'content-type': 'text/plain' }) } },
    { reply: { headers: new Headers({ 'content-type': 'application/json', 'content-length': '15' }) } },
    { raw: '{' }, { raw: 'x'.repeat(32769) }, { lost: true },
  ]) {
    const f = setup();
    Object.assign(f.state, fault);
    await assert.rejects(f.readCall(f.sid, f.signal), /^Error: Carrier evidence unavailable\.$/);
    assert.equal(f.state.requests.length, 1);
  }
  const f = setup();
  f.state.raw = '{"sid":"other",' + JSON.stringify(f.resource).slice(1);
  await assert.rejects(f.readCall(f.sid, f.signal));
  f.state.raw = null;
  f.state.changes = { direction: 'outbound-dial' };
  await assert.rejects(f.endCall(f.sid, f.signal));
  f.state.lost = true;
  await assert.rejects(f.endCall(f.sid, f.signal), /^Error: Carrier evidence unavailable\.$/);
  assert.equal(f.state.requests.length, 3);
});

test('only a configured controller can request a fixed parent limit', () => {
  const f = setup();
  const { controller, ...options } = f.options;
  assert.deepEqual(Object.keys(createTwilioTransport(f.options)), ['readCall', 'endCall']);
  assert.throws(() => createTwilioReader({ ...options, parentLimitSeconds: 60 }));
  const inherited = Object.assign(Object.create({ parentLimitSeconds: 60 }), f.options);
  assert.equal(createTwilioTransport(inherited).limitParent, undefined);
  let reads = 0;
  assert.throws(() => createTwilioTransport({ ...f.options, get parentLimitSeconds() { reads++; return 60; } }));
  assert.equal(reads, 0);
  for (const parentLimitSeconds of [undefined, null, false, 59, 901, 60.1, NaN, Infinity, '60', [60]]) {
    assert.throws(() => createTwilioTransport({ ...f.options, parentLimitSeconds }));
  }
  assert.throws(() => createTwilioTransport({ ...f.options, parentLimitSeconds: 60,
    controller: { ...controller, keySid: options.reader.keySid.toUpperCase() } }));
  assert.equal(f.state.requests.length, 0);
});

test('the limit uses one controller POST and ignores later changes and extra arguments', async () => {
  for (const seconds of [60, 900]) {
    const f = setup();
    f.options.parentLimitSeconds = seconds;
    const calls = createTwilioTransport(f.options);
    assert.ok(Object.isFrozen(calls));
    f.options.parentLimitSeconds = 300;
    f.state.changes = { status: 'in-progress', duration: null, end_time: null };
    assert.equal(await calls.limitParent(f.sid, f.signal, 300), 'acknowledged');
    assert.equal(f.state.requests.length, 1);
    const [request] = f.state.requests;
    assert.equal(request.url, 'https://api.twilio.com/2010-04-01/Accounts/' + f.accountSid + '/Calls/' + f.sid + '.json');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(request.body, 'TimeLimit=' + seconds);
    const { keySid, secret } = f.options.controller;
    assert.equal(request.headers.Authorization, 'Basic ' + Buffer.from(keySid + ':' + secret).toString('base64'));
    assert.equal((await calls.readCall(f.sid, f.signal)).status, 'in-progress');
    f.state.changes = {};
    assert.equal(await calls.endCall(f.sid, f.signal), 'acknowledged');
    assert.deepEqual(f.state.requests.slice(1).map(r => [r.method, r.body]), [['GET', undefined], ['POST', 'Status=completed']]);
  }
});

test('a parent limit requires an exact active inbound parent and never retries ambiguous outcomes', async () => {
  const f = setup();
  const sid = 'CA' + 'c'.repeat(32), accountSid = 'AC' + 'd'.repeat(32);
  const { limitParent } = createTwilioTransport({ ...f.options, accountSid, parentLimitSeconds: 90 });
  const active = { sid, account_sid: accountSid, status: 'in-progress', duration: null, end_time: null };
  const error = /^Error: Carrier evidence unavailable\.$/;
  for (const invalid of [undefined, [sid], sid + '/Recordings', sid + '?TimeLimit=600']) {
    await assert.rejects(limitParent(invalid, f.signal), error);
  }
  await assert.rejects(limitParent(sid, AbortSignal.abort()), error);
  assert.equal(f.state.requests.length, 0);
  for (const fault of [
    { changes: { status: 'completed' } }, { changes: { status: 'ringing' } },
    { changes: { sid: sid.toUpperCase() } }, { changes: { account_sid: accountSid.toUpperCase() } },
    { changes: { direction: 'outbound-dial' } }, { changes: { parent_call_sid: f.sid } },
    { changes: { parent_call_sid: undefined } }, { reply: { status: 202 } }, { reply: { status: 404 } },
    { reply: { status: 429 } }, { reply: { status: 500 } }, { reply: { redirected: true } },
    { reply: { url: 'https://example.invalid/' } }, { raw: '{' }, { lost: true },
    { raw: '{"status":"completed",' + JSON.stringify({ ...f.resource, ...active }).slice(1) },
  ]) {
    Object.assign(f.state, { reply: {}, raw: null, lost: false }, fault, { changes: { ...active, ...fault.changes } });
    const before = f.state.requests.length;
    await assert.rejects(limitParent(sid, f.signal), error);
    assert.equal(f.state.requests.length, before + 1);
  }
});

test('canceling a pending limit drops the response and sends no follow-up command', async () => {
  const f = setup();
  const { limitParent } = createTwilioTransport({ ...f.options, parentLimitSeconds: 60 });
  await checkCancellation(f, limitParent);
});
