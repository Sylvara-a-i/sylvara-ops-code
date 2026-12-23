'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hostKeys } = require('./wire-fixture');
const { bounded } = require('../launch-catch-handoff');
const { createDirectHost, createVisitReconciler } = require('./index');
const { fixture, unassignedVisit, disputed, finalNumber, NOW } = require('./test-fixture');
const { hangup, reject } = require('./twilio');
const { createWebhooks } = require('./webhooks');

function request({ url, headers, rawBody }, overrides = {}) {
  return new Request(url, { method: 'POST', headers, body: rawBody, ...overrides });
}

test('one signed HTTP call with a correction, cold reconciliation and a delayed arrival stays on the original visit', async () => {
  const { f, open, state, inserts } = unassignedVisit();
  assert.equal(await f.read(), null);
  assert.equal(await f.post('inbound'), reject);
  state.lost = true;
  assert.equal(await open().bind(), 'prepared');
  state.lost = false;
  assert.equal(await open().bind(), 'verified');
  assert.equal(inserts.length, 1);
  assert.equal((await f.read()).request, null);
  const base = f.options.source.route.inboundWebhookUrl;
  const child = 'CA' + '2'.repeat(32);
  const sip = 'leg@example.invalid';
  async function carrier(step, fields) {
    const answer = await f.voice().handle(request(f.twilio(step, fields)));
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    if (step === 'closed' || step === 'leg') {
      assert.equal(answer.status, 204);
      return;
    }
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type'), /^application\/xml/);
    return answer.text();
  }
  assert.match(await carrier('inbound'), /<Play>/);
  state.at += 5000;
  assert.match(await carrier('notice'), /<Gather /);
  state.at += 5000;
  const xml = await carrier('choice', { Digits: '1' });
  const hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
  await carrier('leg', { CallStatus: 'initiated' });
  state.at += 1000;
  const worker = f.voice();
  const event = { ...f.incoming(hint), url: base + '/live' };
  for (const host of [worker, f.voice()]) {
    assert.equal((await host.handle(request(event))).status, 204);
  }
  assert.equal(state.requests.length, 1);
  state.at += 1000;
  assert.equal(await f.send('session.started', { session: state.snapshot }), 'ready');
  await carrier('leg', { SequenceNumber: '1' });
  assert.equal(await carrier('screen', { SipCallId: sip }), '<Response></Response>');
  state.at += 3000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at += 7000;
  assert.equal(await f.tool(2, true), 'received');
  state.at += 10000;
  assert.equal(await f.close(), 'closed');
  const reconcile = () => createVisitReconciler(f.voice(), f.sender())();
  assert.deepEqual(await reconcile(), { request: 'held', delivery: 'held' });
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  state.child = { ...state.completed, duration: '20' };
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  await carrier('exit', { DialCallStatus: 'completed', DialCallSid: child, DialSipCallId: sip, DialBridged: 'true' });
  await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  f.db.state.lose = true;
  const observed = await Promise.all([reconcile(), reconcile()]);
  assert.equal(observed.filter(result => result.request === 'stored').length, 1);
  assert.equal(observed.filter(result => result.delivery === 'accepted').length, 1);
  assert.deepEqual(await reconcile(), { request: 'reconciled', delivery: 'replay' });
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
  assert.equal(state.messages.length, 1);
  const pending = await f.read();
  assert.equal(pending.request.callbackNumber, finalNumber);
  assert.equal(pending.delivery.sylvaraObservedAt, undefined);
  state.at += 12000;
  assert.equal(await f.receive(), state.at);
  assert.equal((await f.read()).delivery.sylvaraObservedAt, state.at);
  const other = fixture('b', f.db);
  assert.throws(() => createVisitReconciler(worker, other.sender()));
  assert.throws(() => createVisitReconciler(worker, { dispatch: f.dispatch }));
  assert.equal((await other.read()).request, null);
});

test('an authenticated incoming event can wait for the original leg without spending acceptance', async () => {
  const f = fixture();
  const hint = (await f.consent()).match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
  const url = f.options.source.route.inboundWebhookUrl + '/live';
  const host = f.voice({ timeoutMs: 700 });
  const deliver = (value = hint) => host.handle(request({ ...f.incoming(value), url }));
  const initialRows = f.db.rows.size;
  assert.equal((await deliver('wrong')).status, 204);
  assert.equal((await deliver()).status, 503);
  assert.equal(f.db.rows.size, initialRows);
  assert.equal(f.state.requests.length, 0);
  await f.post('leg', { CallStatus: 'initiated' });
  f.state.at += 1000;
  assert.equal((await deliver()).status, 204);
  assert.equal((await deliver()).status, 204);
  assert.equal(f.state.requests.length, 1);
  await f.screen();
  await host.stop();
});

test('a temporarily absent Call retries only readback and a late retry cannot outlive the ring window', async () => {
  const f = fixture();
  await f.dial();
  let reads = 0;
  const host = f.voice({ readCall: async () => { reads++; return null; } });
  const url = f.options.source.route.inboundWebhookUrl + '/live';
  const event = { ...f.incoming(), url };
  const before = f.db.rows.size;
  assert.equal((await host.handle(request(event))).status, 503);
  assert.equal(reads, 6);
  assert.equal(f.db.rows.size, before);
  f.state.at = NOW + 20000;
  assert.equal((await f.voice().handle(request(event))).status, 204);
  assert.equal(f.state.requests.length, 0);
  assert.equal(f.db.rows.size, before);
});

test('a private wake-up on either disconnect can wait for missing evidence without repeating an effect', async () => {
  for (const first of ['carrier', 'session']) {
    const f = fixture();
    await f.corrected();
    if (first === 'carrier') await f.hangup();
    else await f.close();
    const read = f.options.readConfirmation;
    let observations = 0;
    const voice = f.voice({ readConfirmation: target => (++observations === 1 ? [] : read(target)) });
    const reconcile = createVisitReconciler(voice, f.sender());
    const waiting = reconcile.afterDisconnect();
    if (first === 'carrier') await f.close();
    else await f.hangup();
    assert.deepEqual(await waiting, { request: 'stored', delivery: 'accepted' });
    assert.deepEqual(await reconcile.afterDisconnect(), { request: 'reconciled', delivery: 'replay' });
    assert.equal(f.count('request'), 1);
    assert.equal(f.count('notification'), 1);
    assert.equal(f.state.messages.length, 1);
    assert.ok(observations > 1);
  }
});

test('a private wake-up cannot wait on an open call, revive Stop or retry a read error', async () => {
  const f = fixture();
  await f.corrected();
  const held = { request: 'held', delivery: 'held' };
  const start = () => createVisitReconciler(f.voice(), f.sender()).afterDisconnect();
  assert.deepEqual(await start(), held);
  await f.close();
  await f.hangup();
  let attempts = 0;
  const unavailable = f.voice({ readConfirmation() { attempts++; throw new Error('unavailable'); } });
  assert.deepEqual(await createVisitReconciler(unavailable, f.sender()).afterDisconnect(), held);
  assert.equal(attempts, 1);
  let changed = false;
  const inconsistent = f.voice({ readConfirmation(target) {
    if (changed) return f.options.readConfirmation(target);
    changed = true;
    return [{ ...f.options.readConfirmation(target)[0], callbackNumber: disputed }];
  } });
  assert.deepEqual(await createVisitReconciler(inconsistent, f.sender()).afterDisconnect(), held);
  await f.voice().stop();
  assert.deepEqual(await start(), held);
  assert.equal(f.count('request') + f.count('notification') + f.state.messages.length, 0);
});

test('one privately armed worker completes the handoff without a public dispatch route or another send', async () => {
  const f = fixture();
  const host = f.voice();
  const reconcile = createVisitReconciler(host, f.sender());
  const held = { request: 'held', delivery: 'held' };
  assert.deepEqual(await reconcile.arm({}), held);
  const completion = reconcile.arm();
  assert.deepEqual(await createVisitReconciler(host, f.sender()).arm(), held);
  await f.corrected(host);
  await f.hangup();
  assert.equal(f.count('request') + f.state.messages.length, 0);
  await f.close();
  assert.deepEqual(await bounded(() => completion, 8000), { request: 'stored', delivery: 'accepted' });
  const pending = await f.read();
  assert.equal(pending.request.callbackNumber, finalNumber);
  assert.equal(pending.delivery.sylvaraObservedAt, undefined);
  f.state.at += 11000;
  assert.equal(await f.receive(), f.state.at);
  assert.equal((await f.read()).delivery.sylvaraObservedAt, f.state.at);
  assert.deepEqual(await reconcile.arm(), held);
  assert.deepEqual(await createVisitReconciler(f.voice(), f.sender())(), { request: 'reconciled', delivery: 'replay' });
  assert.equal(f.state.messages.length, 1);
});

test('armed delivery cannot outlive Stop, attach late, or infer a missing confirmation', async () => {
  const held = { request: 'held', delivery: 'held' };
  const f = fixture();
  const host = f.voice();
  const pending = createVisitReconciler(host, f.sender()).arm();
  await host.stop();
  assert.deepEqual(await pending, held);
  assert.equal(f.state.messages.length, 0);
  const next = fixture();
  const late = await next.corrected();
  assert.deepEqual(await createVisitReconciler(late, next.sender()).arm(), held);
  await late.stop();
  const missing = fixture();
  const worker = missing.voice({ readConfirmation: () => [] });
  const task = createVisitReconciler(worker, missing.sender()).arm();
  await missing.corrected(worker);
  await missing.close();
  await missing.hangup();
  assert.deepEqual(await bounded(() => task, 8000), held);
  assert.equal(missing.state.messages.length + missing.count('request'), 0);
});

test('an isolated Dial completion starts the deadline for missing end evidence', async () => {
  const f = fixture();
  const worker = f.voice({ timeoutMs: 700 });
  const task = createVisitReconciler(worker, f.sender()).arm();
  await f.corrected(worker);
  await f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
  assert.deepEqual(await bounded(() => task, 8000), { request: 'held', delivery: 'held' });
  await worker.stop();
  assert.equal(f.state.end.length, 1);
  assert.equal(f.state.messages.length + f.count('request'), 0);
});

test('a stop or failed worker rejects only the first webhook and never starts disclosure', async () => {
  const f = fixture();
  const base = f.options.source.route.inboundWebhookUrl;
  for (const stop of [false, true]) {
    const handle = createWebhooks({ base, stopped: () => stop, timeoutMs: 1000, twilio: async (_, packet) => {
      await packet;
      if (!stop) throw new Error();
      return '<Response><Play/></Response>';
    } });
    const response = await handle(request(f.twilio('inbound', { CallStatus: 'ringing' })));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(await response.text(), '<Response><Reject/></Response>');
    for (const step of ['notice', 'choice', 'screen', 'exit']) {
      assert.equal(await (await handle(request(f.twilio(step)))).text(), '<Response><Hangup/></Response>');
    }
    if (stop) for (const step of ['leg', 'closed']) {
      assert.equal((await handle(request(f.twilio(step)))).status, 204);
    }
  }
  assert.equal(f.count('admission'), 0);
  assert.equal(f.state.requests.length, 0);
});

test('unknown controls, query selectors, altered bytes, oversized and partial forms never admit a call', async () => {
  const f = fixture();
  const { handle } = f.voice();
  const signed = f.twilio('inbound');
  for (const suffix of ['/stop', '/dispatch', '/settle', '?company=B', '/live?visit=x', '/']) {
    assert.equal((await handle(request({ ...signed, url: signed.url + suffix }))).status, 404);
  }
  assert.equal((await handle(new Request(signed.url))).status, 405);
  for (const headers of [{ 'content-length': '1' }, { 'content-encoding': 'gzip' }, { 'x-twilio-signature': 'invalid' }]) {
    const modified = new Headers(signed.headers);
    for (const [key, value] of Object.entries(headers)) modified.set(key, value);
    assert.equal(await (await handle(request(signed, { headers: modified }))).text(), reject);
  }
  for (const body of [Buffer.alloc(0), Buffer.alloc(16385), Buffer.concat([signed.rawBody, Buffer.from('&More=1')])]) {
    assert.equal(await (await handle(request(signed, { body }))).text(), reject);
  }
  assert.equal(f.db.rows.size, 2);
  assert.equal(f.state.requests.length, 0);
});

test('a delayed body cannot turn early digits into timely consent', async () => {
  const f = fixture();
  await f.post('inbound');
  f.state.at += 5000;
  await f.post('notice');
  f.state.at += 4999;
  const signed = f.twilio('choice', { Digits: '1' });
  let release;
  const body = new ReadableStream({ start(controller) { release = () => {
    controller.enqueue(signed.rawBody);
    controller.close();
  }; } });
  const response = f.voice().handle(request(signed, { body, duplex: 'half' }));
  f.state.at = NOW + 10000;
  release();
  assert.equal(await (await response).text(), hangup);
  assert.equal(f.count('admission'), 0);
});

test('the private deployment entry is opt-in and pins transports instead of accepting a callable from settings', async () => {
  const f = fixture();
  assert.equal(createDirectHost(), undefined);
  const keys = hostKeys('synthetic-secret-value');
  for (const field of ['readCall', 'endCall', 'transport', 'submit', 'readInbox', 'authenticateArrival']) {
    assert.throws(() => createDirectHost({ ...f.privateOptions(), [field]: () => {} }, keys));
  }
  const host = createDirectHost(f.privateOptions(), keys);
  assert.deepEqual(Object.keys(host).sort(), ['handle', 'settle', 'stop']);
  const bad = f.twilio('inbound');
  bad.headers.delete('x-twilio-signature');
  assert.equal(await (await host.handle(request(bad))).text(), reject);
  assert.equal(f.db.rows.size, 2);
});
