'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const test = require('node:test');
const { createDirectVoice, createDirectHost, createVisitReconciler, createDirectTerminalJob } = require('./index');
const { createLiveHost } = require('./live-host');
const { terminalFixture } = require('../sales-demo/terminal-fixture');
const { createHostClient } = require('./host-link');
const { directVisit } = require('./visit');
const { fixture, NOW, parent, disputed, finalNumber } = require('./test-fixture');
const { hostKeys, signingMaterial } = require('./wire-fixture');

function split() {
  const f = fixture();
  const { state } = f;
  const { policy, release, maxCallSeconds, plan } = directVisit(f.options);
  const { transport, webhookSecret, now, timeoutMs } = f.voiceOptions();
  const link = { url: 'https://authority.example.invalid/call', credential: randomBytes(32).toString('hex') };
  const base = 'https://live.example.invalid/admit';
  const settings = { enabled: true, base, project: f.options.carrier.project, policy, release,
    expiresAt: plan.route.expiresAt, maxCallSeconds, webhookSecret, link, now, timeoutMs };
  const actions = [];
  function authority(overrides) {
    const { transport, ...options } = f.voiceOptions();
    return createDirectVoice({ ...options, ...overrides }, link);
  }
  async function fetchImpl(url, options) {
    const { action, payload } = JSON.parse(options.body);
    actions.push({ action, payload });
    await state.beforeControl?.(action);
    // New server per request. Only the independently read effect rows
    // and the reviewed visit grant survive the previous process.
    const result = await authority().controlHandle(new Request(url, options));
    await state.afterControl?.(action);
    if (state.lostAction === action) throw new Error('lost reply');
    Object.defineProperty(result, 'url', { value: url });
    return result;
  }
  const client = (changes = {}) => createHostClient({ ...link, release, now, timeoutMs, ...changes }, fetchImpl);
  const run = (action, payload, changes) => client(changes)(action, payload, AbortSignal.timeout(timeoutMs));
  const render = changes => createLiveHost({ ...settings, ...changes }, { apiKey: 'synthetic-secret-value' },
    { offline: true, fetchImpl, transport });
  const incoming = (live, event = f.incoming(), signal) => live.handle(new Request(base + '/live', {
    method: 'POST', headers: event.headers, body: event.rawBody, signal }));
  async function carrier(step, changes) {
    const { url, headers, rawBody } = f.twilio(step, changes);
    const result = await authority().handle(new Request(url, { method: 'POST', headers, body: rawBody }));
    assert.equal(result.status, ['leg', 'closed'].includes(step) ? 204 : 200);
    return result.text();
  }
  async function dial() {
    assert.match(await carrier('inbound'), /<Play>/);
    state.at += 5000;
    assert.match(await carrier('notice'), /<Gather /);
    state.at += 5000;
    const xml = await carrier('choice', { Digits: '1' });
    state.hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
    await carrier('leg', { CallStatus: 'initiated' });
    state.at += 1000;
  }
  async function screen() {
    state.at = NOW + 12000;
    assert.equal(await f.send('session.started', { session: state.snapshot }), 'ready');
    await carrier('leg', { SequenceNumber: '1' });
    assert.equal(await carrier('screen', { SipCallId: 'leg@example.invalid' }), '<Response></Response>');
  }
  return { f, state, actions, settings, run, render, authority, incoming, carrier, dial, screen };
}

function privateJob(f) {
  const worker = terminalFixture(NOW, f.delivery.selector.projectId);
  const { options: { job, context, initialize, env, ready, version }, binding } = worker;
  context.closeWithFailure = () => 'held';
  context.closeWithSuccess = () => 'accepted';
  const { reader } = hostKeys();
  const { release, accountSid } = directVisit(f.options);
  const { mailFrom, qaMailbox, enabled, ...assignment } = f.delivery;
  const settings = { enabled, accountSid, release, assignment: { ...assignment, effects: f.db.open() },
    binding, notification: f.sender() };
  const reads = [];
  const fetchImpl = (url, init) => {
    reads.push(init.method);
    assert.equal(init.method, 'GET');
    const child = 'CA' + '2'.repeat(32);
    const sid = url.endsWith('/Calls/' + child + '.json') ? child : parent;
    assert.ok(url.endsWith('/Calls/' + sid + '.json'));
    const call = f.voiceOptions().readCall(sid);
    assert.equal(call.account_sid, accountSid);
    return Object.defineProperty(Response.json(call), 'url', { value: url });
  };
  const build = (change = {}, credentials = {}) => createDirectTerminalJob({ ...settings, ...change },
    { initialize, reader, ...credentials }, { offline: true, env, ready, version, fetchImpl });
  const call = build();
  return { invoke: () => call(job, context), worker, reads, settings, build };
}

test('one Live owner survives a cold Catalyst process on every event and cannot access a Mail action', async () => {
  const { f, state, actions, render, authority, incoming, dial, screen, carrier, run } = split();
  await dial();
  const live = render();
  const duplicate = render();
  for (const worker of [live, duplicate]) assert.equal((await incoming(worker)).status, 204);
  assert.equal(state.requests.length, 1);
  await screen();
  assert.deepEqual(actions.map(event => event.action), ['admission', 'accept', 'attach', 'admission', 'ready']);
  const identity = actions[2].payload;
  assert.equal(await run('accept', actions[1].payload), 'held');
  assert.equal(await run('ready', identity), 'held');
  assert.equal(await run('attach', identity), 'held');
  assert.equal(await run('stop', { ...identity, instance: actions[3].payload.instance }), 'held');
  assert.equal(await run('reply', { ...identity, sessionId: 'live_other' }), 'held');
  assert.equal(await run('stop', { ...identity, destination: 'other' }), 'held');
  assert.equal(await run('dispatch', identity), 'held');
  assert.equal(await run('tool', { ...identity, args: {}, eventId: 'e', callId: 'c', name: 'forward' }), 'held');
  assert.equal(await run('observe', { ...identity, overdue: false }), 'active');
  assert.deepEqual(state.end, []);
  state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at = NOW + 22000;
  assert.equal(await f.tool(2, true), 'received');
  const final = actions.filter(row => row.action === 'tool').at(-1);
  assert.equal(await run('tool', final.payload), 'held');
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  assert.equal(await run('observe', { ...identity, overdue: false }), 'ended');
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  await carrier('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
  await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await run('observe', { ...identity, overdue: false }), 'done');
  assert.equal(state.messages.length + f.count('request'), 0);
  const reconcile = createVisitReconciler(authority(), f.sender());
  assert.equal(reconcile.arm, undefined);
  assert.deepEqual(await reconcile.afterDisconnect(), { request: 'stored', delivery: 'accepted' });
  assert.deepEqual(await createVisitReconciler(authority(), f.sender())(), { request: 'reconciled', delivery: 'replay' });
  assert.equal(state.messages.length, 1);
  state.at += 9000;
  assert.equal(await f.receive(), state.at);
  const original = await f.read();
  assert.equal(original.request.callbackNumber, finalNumber);
  assert.equal(original.delivery.sylvaraObservedAt, state.at);
  assert.equal(f.count('notification'), 1);
});

test('split hosts reject mismatched policy, project, secret, expiry, release and channel before acceptance', async () => {
  const { f, state, render, incoming, dial, settings, authority } = split();
  assert.equal(createLiveHost(), undefined);
  await dial();
  const { openai: webhookSecret } = signingMaterial();
  for (const changes of [{ webhookSecret }, { project: 'proj_other' }, { release: 'e'.repeat(64) },
    { policy: { ...settings.policy, instructions: 'synthetic-variant' } }, { maxCallSeconds: 10 },
    { expiresAt: settings.expiresAt - 1 }, { link: { ...settings.link, credential: 'd'.repeat(64) } }]) {
    assert.equal((await incoming(render(changes))).status, 204);
  }
  assert.equal(state.requests.length, 0);
  const event = f.incoming();
  const req = new Request(f.options.source.route.inboundWebhookUrl + '/live',
    { method: 'POST', headers: event.headers, body: event.rawBody });
  assert.equal((await authority().handle(req)).status, 404);
  assert.equal((await render().handle(new Request(settings.base, { method: 'POST' }))).status, 404);
  for (const extra of ['effects', 'submit', 'carrier', 'readCall', 'reader']) assert.throws(() => render({ [extra]: {} }));
  const keys = hostKeys('synthetic-secret-value');
  assert.throws(() => createDirectHost(f.privateOptions(), keys, settings.link));
  const { reader, controller } = keys;
  const managed = createDirectHost(f.privateOptions(), { reader, controller }, settings.link);
  assert.deepEqual(Object.keys(managed).sort(), ['controlHandle', 'handle', 'settle', 'stop']);
  assert.equal((await incoming(render())).status, 204);
  assert.equal(state.requests.length, 1);
});

test('lost admission response cannot retry acceptance or grant a different worker a command', async () => {
  const { state, incoming, render, dial, actions } = split();
  await dial();
  state.lostAction = 'admission';
  await incoming(render());
  delete state.lostAction;
  const other = render();
  await incoming(other);
  assert.deepEqual(actions.map(row => row.action), ['admission', 'admission']);
  assert.equal(await other.stop(), 'stop_unconfirmed');
  assert.equal(state.requests.length + state.end.length, 0);
});

test('a cold operator Stop contains the original carrier and the separate Live worker stops on observation', async () => {
  const { f, state, render, authority, incoming, dial, screen } = split();
  await dial();
  const live = render();
  await incoming(live);
  await screen();
  assert.equal(await authority().stop(), 'restoration_pending');
  assert.deepEqual(state.end, [parent]);
  for (let i = 0; i < 100 && state.requests.length < 2; i++) await pause(50);
  assert.equal(state.requests.length, 2);
  assert.ok(state.requests[1].path.endsWith('/hangup'));
  await live.stop();
  assert.equal(state.requests.length, 2);
  assert.deepEqual(state.end, [parent]);
  assert.equal(await authority().settle(), 'held');
  assert.equal(await f.read(), null);
  assert.equal(state.messages.length, 0);
});

test('a cancelled or stale startup never spends a late accept and a cold Stop wins over admission', async () => {
  for (const cause of ['cancel', 'expire', 'suspend', 'stop', 'ring']) {
    const { state, render, incoming, authority, dial } = split();
    await dial();
    const controller = new AbortController();
    if (cause === 'ring') state.at = NOW + 19000;
    state.afterControl = async action => {
      if (action === 'accept' && cause === 'expire') state.at += 12000;
      if (action === 'admission') {
        if (cause === 'cancel') controller.abort();
        if (cause === 'suspend') state.suspended = true;
        if (cause === 'stop') await authority().stop();
      }
    };
    await incoming(render(), undefined, controller.signal);
    assert.equal(state.requests.length, 0, cause);
    assert.equal(state.messages.length, 0);
    assert.equal(await authority().settle(), 'held');
  }
});

test('a cancelled attachment is contained once and normal webhook teardown leaves the socket alive', async () => {
  for (const cancel of [true, false]) {
    const { state, render, incoming, dial, screen, actions } = split();
    await dial();
    const controller = new AbortController();
    state.afterControl = action => { if (cancel && action === 'attach') controller.abort(); };
    const live = render();
    await incoming(live, undefined, controller.signal);
    controller.abort();
    if (!cancel) {
      await screen();
      const before = actions.length;
      assert.equal((await incoming(live)).status, 204);
      assert.equal(actions.length, before);
      assert.equal(state.requests.length, 1);
    } else {
      assert.equal(state.socket, undefined);
      assert.equal(state.requests.length, 2);
    }
    await live.stop();
    assert.equal(state.requests.length, 2);
    assert.ok(state.requests[1].path.endsWith('/hangup'));
    assert.deepEqual(state.end, [parent]);
  }
});

test('a signed carrier hangup and closed readback cannot excuse missing final Live evidence', async () => {
  const { render, dial, incoming, screen, state, actions, run, carrier, authority } = split();
  await dial();
  const live = render();
  await incoming(live);
  await screen();
  state.at = NOW + 32000;
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  const identity = actions.find(event => event.action === 'attach').payload;
  assert.equal(await run('observe', { ...identity, overdue: false }), 'ended');
  assert.equal(await run('observe', { ...identity, overdue: true }), 'stop');
  await live.stop();
  assert.equal(await authority().settle(), 'held');
  assert.equal(state.requests.length, 2);
  assert.equal(state.end.length, 0);
  assert.equal(state.messages.length, 0);
});

test('a single pre-armed private Job settles the split visit without polling the tablet or granting a command key', async () => {
  const { f, state, render, incoming, dial, screen } = split();
  const { invoke, reads, worker } = privateJob(f);
  const pending = invoke();
  await pause(100);
  assert.equal(await invoke(), 'held');
  assert.deepEqual(worker.state.reads, ['77']);
  assert.equal(state.messages.length, 0);
  await dial();
  await incoming(render());
  await screen();
  state.at = NOW + 15000;
  await f.tool(1, false, { callback_number: disputed, callback_confirmed: false });
  state.at = NOW + 22000;
  await f.tool(2, true);
  state.at = NOW + 32000;
  await f.hangup();
  assert.equal(await f.close(), 'closed');
  assert.equal(await pending, 'accepted');
  assert.deepEqual(reads, ['GET']);
  assert.deepEqual(worker.state.reads, ['77', '77', '77']);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
  assert.equal(state.messages.length, 1);
  await f.receive();
  const result = await f.read();
  assert.equal(result.request.callbackNumber, finalNumber);
  assert.equal(result.delivery.sylvaraObservedAt, state.at);
});

async function callerFirst(change = {}) {
  const f = fixture();
  await f.corrected();
  const final = new Date(f.state.at).toUTCString();
  f.state.completed = { status: 'completed', end_time: final, duration: '32' };
  await f.post('closed', { CallStatus: 'completed', CallDuration: '32' });
  await f.close();
  f.state.at += 1000;
  f.state.child = { status: 'completed', end_time: new Date(f.state.at).toUTCString(), duration: '21', ...change };
  await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '21' });
  return f;
}

test('a caller-first close without a Dial action uses both independent Call reads and one delivery claim', async () => {
  const f = await callerFirst();
  const { invoke, reads } = privateJob(f);
  assert.equal(await invoke(), 'accepted');
  assert.deepEqual(reads, ['GET', 'GET']);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
  assert.equal(await f.dispatch(), 'replay');
  assert.equal(f.state.messages.length, 1);
  await f.receive();
  assert.equal((await f.read()).delivery.sylvaraObservedAt, f.state.at);
});

test('a bridge denial during caller-first verification blocks storage and a later denial blocks a cold send', async () => {
  const deny = f => f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'false' });
  const f = await callerFirst();
  const read = f.voiceOptions().readCall;
  const result = await f.voice({ async readCall(sid) {
    if (sid !== parent) await deny(f);
    return read(sid);
  } }).settle();
  assert.equal(result, 'held');
  assert.equal(f.count('request'), 0);
  const g = await callerFirst();
  assert.equal(await g.voice().settle(), 'stored');
  await deny(g);
  assert.equal(await g.dispatch(), 'held');
  assert.equal(g.count('notification'), 0);
  assert.equal(await g.read(), null);
});

test('a missing Dial action cannot mask a different leg, missing media, an earlier child end or a bridge denial', async () => {
  const f = await callerFirst();
  const { state } = f;
  const child = state.child;
  for (const change of [{ status: 'in-progress' }, { direction: 'inbound' }, { duration: '20' },
    { sid: parent }, { account_sid: 'AC' + 'b'.repeat(32) }, { parent_call_sid: null },
    { end_time: state.completed.end_time }]) {
    state.child = { ...child, ...change };
    assert.equal(await f.voice().settle(), 'held');
  }
  state.child = child;
  assert.equal(await f.voice({ readConfirmation: () => [] }).settle(), 'held');
  state.confirmed.connectedAtMs = NOW + 9000;
  assert.equal(await f.voice().settle(), 'held');
  state.confirmed = {};
  await f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'false' });
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(f.count('request'), 0);
  assert.equal(state.messages.length, 0);

  const early = await callerFirst();
  early.state.at += 1000;
  early.state.completed.end_time = new Date(early.state.at).toUTCString();
  early.state.confirmed.closedAtMs = NOW + 32500;
  assert.equal(await early.voice().settle(), 'held');
  assert.equal(early.count('request'), 0);
});

test('the Job cannot select a different account, project, destination, caller or unbound sender', () => {
  const f = fixture();
  const { build, settings } = privateJob(f);
  assert.equal(createDirectTerminalJob(), undefined);
  for (const change of [{ release: '1'.repeat(64) }, { notification: fixture('b').sender() },
    { notification: { dispatch: assert.fail } }, { accountSid: 'AC' + 'b'.repeat(32) },
    { binding: Object.freeze({ ...settings.binding, projectId: '202' }) },
    { assignment: { ...settings.assignment, carrier: {} } }, { visit: 'other' }, { mailFrom: 'other' }]) {
    assert.throws(() => build(change));
  }
  assert.throws(() => build({}, { controller: {} }));
});

test('scheduler drift or lost submission cannot repeat a claim or imply a receipt', async () => {
  for (const phase of ['before', 'store', 'mail', 'lost']) {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    const { worker, invoke } = privateJob(f);
    const index = ['before', 'store', 'mail'].indexOf(phase) + 1;
    worker.state.read = () => {
      if (index === worker.state.reads.length) worker.record.job_status = 'CANCELLED';
      return structuredClone(worker.record);
    };
    f.state.lost = phase === 'lost';
    assert.equal(await invoke(), 'held', phase);
    assert.equal(await invoke(), 'held');
    assert.equal(f.count('request'), ['mail', 'lost'].includes(phase) ? 1 : 0);
    assert.equal(f.state.messages.length, phase === 'lost' ? 1 : 0);
    if (phase === 'lost') {
      assert.equal(await privateJob(f).invoke(), 'held');
      assert.equal(f.state.messages.length, 1);
      assert.equal(f.count('notification'), 1);
    }
  }
});

test('private settlement observes a withdrawal after the call and before any new effect', async () => {
  const f = fixture();
  await f.corrected();
  await f.close();
  await f.hangup();
  const { worker, invoke } = privateJob(f);
  worker.state.read = () => {
    if (worker.state.reads.length === 2) f.state.suspended = true;
    return structuredClone(worker.record);
  };
  assert.equal(await invoke(), 'held');
  assert.equal(f.count('request') + f.state.messages.length, 0);
});

test('warm HTTP replays drain the signed bytes and never reopen an attached session', async () => {
  const { PassThrough } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const { createNodeHandler } = require('./node-handler');
  const { f, render, dial, screen, actions, state, settings } = split();
  const host = render();
  const { origin, pathname } = new URL(settings.base);
  const serve = createNodeHandler({ enabled: true, handle: host.handle, origin });
  await dial();
  const { rawBody, headers } = f.incoming();
  for (let i = 0; i < 2; i++) {
    const req = Object.assign(new PassThrough(), { method: 'POST', url: pathname + '/live', complete: true,
      rawHeaders: [...headers].flat().concat('Content-Length', String(rawBody.length)) });
    const res = Object.assign(new EventEmitter(), { setHeader() {}, end() { this.emit('finish'); } });
    const operation = serve(req, res);
    req.write(rawBody.subarray(0, 12));
    await pause(5);
    req.end(rawBody.subarray(12));
    await operation;
    assert.equal(res.statusCode, 204);
    assert.equal(req.readableEnded, true);
    assert.equal(state.requests.length, 1);
    assert.equal(actions.filter(row => row.action === 'accept').length, 1);
  }
  await screen();
  await host.stop();
});

test('only the winning split worker can attach and a withdrawn call cannot be delivered', async () => {
  const { f, render, dial, screen, actions, state, incoming, authority } = split();
  const pair = [render(), render()];
  await dial();
  const results = await Promise.all(pair.map(host => incoming(host)));
  assert.ok(results.every(r => r.status === 204));
  assert.equal(state.requests.length, 1);
  assert.equal(actions.filter(row => row.action === 'accept').length, 1);
  await screen();
  assert.equal(await f.tool(1, false, {}, 'withdraw_consent'), 'hold');
  await Promise.all(pair.map(host => host.stop()));
  assert.equal(state.requests.length, 2);
  assert.deepEqual(state.end, [parent]);
  assert.equal(await authority().settle(), 'held');
  assert.equal(f.count('request') + state.messages.length, 0);
});
