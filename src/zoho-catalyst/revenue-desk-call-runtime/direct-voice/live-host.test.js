'use strict';

const assert = require('node:assert/strict');
const { setTimeout: pause } = require('node:timers/promises');
const { createHash, createHmac } = require('node:crypto');
const test = require('node:test');
const { createDirectHost, createVisitReconciler, createDirectTerminalJob, createVisitDelivery } = require('./index');
const { createLiveHost } = require('./live-host');
const { terminalFixture } = require('../sales-demo/terminal-fixture');
const { takeAliasDispatch } = require('../sales-demo/notifications');
const { directVisit } = require('./visit');
const { createJournal } = require('./journal');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');
const { configuration, policyDigest } = require('./openai-protocol');
const { fixture, NOW, parent, disputed, finalNumber } = require('./test-fixture');
const { hostKeys, signingMaterial } = require('./wire-fixture');
const { split } = require('./split-fixture');

function privateJob(f, { id = '77', afterCredential, onFirstRead } = {}) {
  const worker = terminalFixture(NOW, f.delivery.selector.projectId);
  for (const row of [worker.details, worker.record]) Object.assign(row, { job_id: id, parent_job_id: id });
  const { options: { job, context, initialize, env, ready, version }, binding } = worker;
  context.closeWithFailure = () => 'held';
  context.closeWithSuccess = () => 'accepted';
  const { reader } = hostKeys();
  const { release, accountSid, plan } = directVisit(f.options);
  const { mailFrom, qaMailbox, enabled, ...assignment } = f.delivery;
  const notification = !afterCredential ? f.sender() : createVisitDelivery({ ...f.delivery, effects: f.db.open(),
    async submit(packet, options) {
      // The managed sender takes this one-shot guard before awaiting the
      // connection lookup, then invokes it immediately before the send.
      const recheck = takeAliasDispatch(packet, options, plan.route.visitKey);
      await Promise.resolve();
      afterCredential(worker);
      await recheck(options.signal);
      f.state.messages.push(packet);
      return { status: 'accepted', operationKey: packet.operationKey,
        messageKey: packet.messageKey, receiptRef: 'synthetic-acceptance' };
    } }, { offline: true });
  const settings = { enabled, accountSid, release, assignment: { ...assignment, effects: f.db.open() },
    binding, notification };
  const reads = [];
  const fetchImpl = async (url, init) => {
    reads.push(init.method);
    assert.equal(init.method, 'GET');
    if (reads.length === 1) await onFirstRead?.();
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
  assert.equal(await run('retire', { ...identity, instance: actions[3].payload.instance }), 'held');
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
  state.child = { ...state.completed, duration: '20' };
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  await carrier('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
  await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await run('observe', { ...identity, overdue: false }), 'done');
  assert.equal(state.messages.length + f.count('request'), 0);
  // A deployment can stop the socket process between bilateral closure
  // and settlement. It cannot revoke an independently closed request.
  const beforeShutdown = actions.length;
  assert.equal(await live.shutdown(), 'reconciliation_pending');
  assert.equal(actions.slice(beforeShutdown).some(row => row.action === 'stop'), false);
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

test('each cold Live check reads the original parent and worker together before current vetoes', async () => {
  const { f, state, actions, render, incoming, dial, screen, run } = split();
  await dial();
  const live = render();
  try {
    assert.equal((await incoming(live)).status, 204);
    await screen();
    const identity = actions.find(row => row.action === 'attach').payload;
    const { state: audit } = f.db;
    const before = audit.reads, begin = audit.batches.length;
    assert.equal(await run('observe', { ...identity, overdue: false }), 'active');
    assert.equal(audit.reads - before, 3);
    assert.deepEqual(audit.batches.slice(begin), [7, 5]);
    const next = audit.batches.length;
    assert.equal(await run('reply', identity), 'ok');
    assert.equal(audit.batches[next], 4);
    const writes = audit.attempts.length;
    state.approval = false;
    assert.equal(await run('reply', identity), 'held');
    assert.equal(await run('observe', { ...identity, overdue: false }), 'held');
    assert.equal(audit.attempts.length, writes);
  } finally { await live.shutdown(); }
});

test('split hosts reject mismatched policy, project, secret, expiry, release and channel before acceptance', async () => {
  const { f, state, render, incoming, dial, settings, authority } = split();
  assert.equal(createLiveHost(), undefined);
  assert.throws(() => createLiveHost(settings, {}));
  assert.throws(() => createLiveHost(settings, { apiKey: null }, { offline: true,
    fetchImpl: assert.fail, transport: f.voiceOptions().transport }));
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

test('a signed unencrypted offer reaches neither worker admission nor a Live command', async () => {
  const { f, state, dial, actions, render, incoming } = split();
  await dial();
  const event = f.incoming(state.hint, [], 'rtp');
  assert.equal((await incoming(render(), event)).status, 204);
  assert.equal(actions.length, 0);
  assert.equal(state.requests.length, 0);
  assert.equal(f.count('request'), 0);
  assert.equal(f.count('notification'), 0);
});

test('the independent authority requires SRTP on the original event and the matching worker policy', async () => {
  const { f, state, run, dial, settings } = split();
  await dial();
  const { policy, project, expiresAt, maxCallSeconds } = settings;
  const legacy = createHash('sha256').update(JSON.stringify(
    [project, expiresAt, maxCallSeconds, configuration(policy)])).digest('hex');
  const submit = (event, digest) => run('admission', { instance: 'a'.repeat(64),
    headers: Object.fromEntries(event.headers), body: event.rawBody.toString('base64'), policyDigest: digest });
  const before = f.db.rows.size;
  assert.equal(await submit(f.incoming(), legacy), 'held');
  const unbound = createHash('sha256').update(JSON.stringify(
    ['srtp', project, expiresAt, maxCallSeconds, configuration(policy)])).digest('hex');
  assert.equal(await submit(f.incoming(), unbound), 'held');
  // The prior worker could close while a delegation had no usage yet.
  const previous = createHmac('sha256', Buffer.from(settings.link.credential, 'hex'))
    .update('direct-voice/live-policy/2\0')
    .update(JSON.stringify([settings.release, settings.link.url, 'srtp', project, expiresAt,
      maxCallSeconds, configuration(policy)])).digest('hex');
  assert.equal(await submit(f.incoming(), previous), 'held');
  for (const changed of [{ release: 'f'.repeat(64) }, { link: { ...settings.link, credential: '6'.repeat(64) } },
    { link: { ...settings.link, url: 'https://authority.example.invalid/replacement' } }]) {
    assert.equal(await submit(f.incoming(), policyDigest({ ...settings, ...changed })), 'held');
  }
  assert.equal(await submit(f.incoming(state.hint, [], 'rtp'), policyDigest(settings)), 'held');
  assert.equal(f.db.rows.size, before);
  assert.equal(await submit(f.incoming(), policyDigest(settings)), 'ok');
  assert.equal(state.requests.length, 0);
});

function workerRecord(f, instance) {
  const { release, review } = directVisit(f.options);
  const journal = createJournal({ effects: f.db.open(), keySecret: f.options.keySecret, release });
  const callKey = 'call_' + journal.seal('carrier', review.account, parent);
  const session = journal.seal('session', 'live_test');
  const owner = journal.seal('live-worker', release, session, instance);
  return { journal, callKey, owner };
}

test('a close with an unanswered delegation holds settlement and delivery across restarts', async t => {
  for (const corrected of [false, true]) {
    const { f, state, actions, render, authority, incoming, dial, screen, finishCarrier } = split();
    await dial();
    const live = render();
    t.after(() => live.shutdown());
    assert.equal((await incoming(live)).status, 204);
    await screen();
    if (corrected) {
      state.at = NOW + 15000;
      assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
      state.at = NOW + 22000;
      assert.equal(await f.tool(2, true), 'received');
    }
    assert.equal(await f.send('session.delegation.created', { delegation: {
      type: 'delegation', id: 'unfinished', target: 'responses', response_id: 'pending',
    } }), 'pending');
    state.at = NOW + 32000;
    assert.equal(await f.close(), 'hold');
    await finishCarrier();
    const { journal, callKey } = workerRecord(f, actions[0].payload.instance);
    const receipt = await journal.read('terminal', callKey);
    assert.equal(receipt.verified, false);
    assert.equal(receipt.supplierSeconds, 20);
    assert.deepEqual(receipt.backendTokens, corrected ? { inputTokens: 28, outputTokens: 12 } : null);
    assert.equal(await authority().settle(), 'held');
    await createVisitReconciler(authority(), f.sender())();
    assert.equal(f.count('request') + state.messages.length, 0);
  }
});

test('a worker observation checks withdrawal after its read and cannot close on another session', async () => {
  const { f, dial, run, settings, state } = split();
  await dial();
  const identity = { instance: 'a'.repeat(64), sessionId: 'live_test' };
  const { journal, callKey } = workerRecord(f, identity.instance);
  const event = f.incoming();
  assert.equal(await run('admission', { instance: identity.instance, policyDigest: policyDigest(settings),
    headers: Object.fromEntries(event.headers), body: event.rawBody.toString('base64') }), 'ok');
  const observe = { ...identity, overdue: false };
  f.db.state.onProgressBatch = () => { state.approval = false; };
  assert.equal(await run('observe', observe), 'held');
  f.db.state.onProgressBatch = undefined;
  state.approval = true;
  assert.equal(await run('observe', observe), 'active');

  const session = journal.seal('session', 'earlier');
  assert.ok(await journal.record('terminal', callKey, { session, event: journal.seal('terminal', session, 'prior'),
    verified: true, reason: 'remote_hangup', supplierSeconds: 20, backendTokens: { inputTokens: 1, outputTokens: 1 } }));
  assert.ok(await journal.record('hangup', callKey, { sid: parent, seconds: 20 }));
  const writes = f.db.state.attempts.length;
  assert.equal(await run('observe', observe), 'stop');
  assert.equal(f.db.state.attempts.length, writes);
  assert.equal(state.requests.length, 0);
});

test('the original offer and worker win one publication even if its acknowledgment is lost', async () => {
  const { f, dial, run, settings, state } = split();
  await dial();
  const identity = { instance: 'a'.repeat(64), sessionId: 'live_test' };
  const { journal, callKey, owner } = workerRecord(f, identity.instance);
  const event = f.incoming();
  const offer = { instance: identity.instance, policyDigest: policyDigest(settings),
    headers: Object.fromEntries(event.headers), body: event.rawBody.toString('base64') };
  const before = f.db.state.attempts.length;
  f.db.state.lose = true;
  assert.equal(await run('admission', offer), 'ok');
  assert.equal(f.db.state.attempts.length - before, 4);
  assert.ok((await journal.read('accept', callKey)).worker === owner);
  assert.equal(await journal.read('live_worker', callKey), null);
  assert.equal(await run('admission', { ...offer, instance: 'b'.repeat(64) }), 'held');
  const observe = { ...identity, overdue: false };
  assert.equal(await run('observe', observe), 'active');
  assert.equal(await run('observe', { ...observe, instance: 'b'.repeat(64) }), 'held');
  // Never arbitrate two different storage formats, even for the same worker.
  assert.ok(await journal.claim('live_worker', callKey, owner));
  assert.equal(await run('observe', observe), 'held');
  assert.equal(state.requests.length, 0);
});

test('old separate ownership requires its original receipt and never permits a new admission', async () => {
  const { f, dial, run, settings } = split();
  await dial();
  const identity = { instance: 'c'.repeat(64), sessionId: 'live_test', overdue: false };
  const { journal, callKey, owner } = workerRecord(f, identity.instance);
  assert.ok(await journal.claim('live_worker', callKey, owner));
  const event = f.incoming();
  const before = f.db.rows.size;
  assert.equal(await run('admission', { instance: identity.instance, policyDigest: policyDigest(settings),
    headers: Object.fromEntries(event.headers), body: event.rawBody.toString('base64') }), 'held');
  assert.equal(f.db.rows.size, before);
  assert.equal(await run('observe', identity), 'held');

  const original = split();
  await original.dial();
  // The co-located fixture uses the original binding with no worker field.
  assert.equal(await original.f.voice().incoming(original.f.incoming()), 'attached');
  const prior = workerRecord(original.f, identity.instance);
  assert.equal(await original.run('observe', identity), 'held');
  assert.ok(await prior.journal.claim('live_worker', prior.callKey, prior.owner));
  assert.equal(await original.run('observe', identity), 'active');
  assert.equal(await original.run('observe', { ...identity, instance: 'd'.repeat(64) }), 'held');
});

test('an already answered child cannot authorize a new Live acceptance even with a stale ringing read', async () => {
  for (const scenario of ['rest', 'callback']) {
    const { f, state, dial, carrier, render, incoming } = split();
    await dial();
    if (scenario === 'rest') state.child = { status: 'in-progress' };
    else {
      state.child = { status: 'ringing' };
      await carrier('leg', { SequenceNumber: '1' });
    }
    assert.equal((await incoming(render())).status, 204);
    assert.equal(state.requests.length, 0, scenario);
    assert.equal(f.count('request'), 0);
  }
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

for (const [action, phase] of [['accept', 'live_accept'], ['attach', 'live_accept'], ['attach', 'live_attached']]) {
  test('the final ' + action + ' check requires the original ' + phase + ' receipt', async () => {
    const { f, state, actions, dial, incoming, render } = split();
    await dial();
    let removed = false;
    state.beforeControl = step => {
      if (action !== step) return;
      const { instance } = actions.at(-1).payload;
      const { journal, callKey } = workerRecord(f, instance);
      const { callOperation } = createEffectRows(f.options.keySecret);
      const operation = callOperation(f.db.open().projectId, 'progress/direct_event',
        'call_' + journal.seal('journal', phase, callKey));
      const approval = f.options.readApproval;
      f.options.readApproval = () => {
        // Lose the receipt after the original command check, during
        // the last visit read. No network command may rely on the past.
        if (f.db.rows.has(operation)) {
          f.options.readApproval = approval;
          removed = f.db.rows.delete(operation);
        }
        return approval();
      };
    };
    await incoming(render());
    assert.ok(removed);
    assert.ok(!state.socket);
    assert.deepEqual(state.requests.map(row => row.path.split('/').at(-1)),
      action === 'accept' ? [] : ['accept', 'hangup']);
  });
}

test('a signed answer during the final authority read vetoes acceptance', async () => {
  const { f, state, dial, carrier, incoming, render, actions } = split();
  await dial();
  let answered = false;
  state.beforeControl = action => {
    if (action !== 'accept') return;
    const read = f.options.readApproval;
    f.options.readApproval = async () => {
      f.options.readApproval = read;
      await carrier('leg', { SequenceNumber: '1' });
      answered = true;
      return read();
    };
  };
  await incoming(render());
  assert.ok(answered && actions.some(row => row.action === 'accept'));
  assert.equal(state.requests.length, 0);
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

test('shutdown of an idle replica cannot end another worker or reopen its own ingress', async () => {
  const { state, render, dial, incoming, screen, actions } = split();
  const active = render();
  const idle = render();
  await dial();
  await incoming(active);
  assert.equal(await idle.shutdown(), 'no_local_session');
  const before = actions.length;
  assert.equal((await incoming(idle)).status, 204);
  assert.equal(actions.length, before);
  await screen();
  assert.deepEqual(state.end, []);
  assert.equal(await active.shutdown(), 'restoration_pending');
});

test('shutdown waits for the admission winner and halts the exact startup or active call only once', async () => {
  for (const step of ['admission', 'accept', 'attach', 'active', 'lost_stop']) {
    const { state, render, incoming, dial, screen, actions, authority } = split();
    const live = render();
    await dial();
    let shutdown;
    state.afterControl = action => {
      if (action === step) shutdown = live.shutdown();
    };
    if (step === 'lost_stop') state.lostAction = 'stop';
    await incoming(live);
    if (step === 'active' || step === 'lost_stop') {
      await screen();
      shutdown = live.shutdown();
    }
    assert.ok(shutdown, step);
    assert.equal(live.shutdown(), shutdown);
    assert.equal(await shutdown, step === 'lost_stop' ? 'stop_unconfirmed' : 'restoration_pending');
    assert.equal(actions.filter(row => row.action === 'stop').length, 1);
    assert.deepEqual(state.end, [parent]);
    const commands = state.requests.map(row => row.path.split('/').at(-1));
    assert.deepEqual(commands, ['admission', 'accept'].includes(step) ? [] : ['accept', 'hangup'], step);
    assert.equal(await authority().settle(), 'held');
    assert.equal(state.messages.length, 0);
  }
});

test('shutdown preserves an already queued close and a closed visit with a lost control reply', async () => {
  for (const loss of ['none', 'terminal', 'retire']) {
    const { f, state, render, incoming, dial, screen, actions, authority } = split();
    const live = render();
    await dial();
    await incoming(live);
    await screen();
    state.at += 3000;
    assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
    state.at += 7000;
    assert.equal(await f.tool(2, true), 'received');
    state.at += 10000;
    await f.hangup();
    state.lostAction = loss;
    const queued = f.close();
    const shutdown = live.shutdown();
    assert.equal(await queued, loss === 'terminal' ? 'hold' : 'closed');
    assert.equal(await shutdown, loss === 'retire' ? 'stop_unconfirmed' : 'reconciliation_pending');
    assert.deepEqual(actions.filter(row => ['stop', 'retire'].includes(row.action))
      .map(row => row.action), ['retire']);
    assert.equal(state.requests.length, 1);
    assert.deepEqual(state.end, []);
    assert.equal(await authority().settle(), 'stored');
    assert.equal(await f.dispatch(), 'accepted');
    assert.equal(await f.dispatch(), 'replay');
    assert.equal(state.messages.length, 1);
  }
});

test('shutdown cannot infer carrier closure from a final Live event alone', async () => {
  const { f, state, render, incoming, dial, screen, actions, authority } = split();
  const live = render();
  await dial();
  await incoming(live);
  await screen();
  state.at += 20000;
  assert.equal(await f.close(), 'closed');
  assert.equal(await live.shutdown(), 'restoration_pending');
  assert.deepEqual(state.end, [parent]);
  assert.equal(state.requests.length, 1);
  assert.equal(actions.filter(row => row.action === 'retire').length, 1);
  assert.equal(await authority().settle(), 'held');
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

async function finishSplit({ f, state, render, incoming, dial, screen }) {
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
}

test('conflicting ownership arriving after the last command holds both the request and any later send', async () => {
  for (const stored of [false, true]) {
    const visit = split();
    await finishSplit(visit);
    const { f, actions } = visit;
    const { instance } = actions.find(row => row.action === 'attach').payload;
    const { journal, callKey, owner } = workerRecord(f, instance);
    if (stored) assert.equal(await f.voice().settle(), 'stored');
    assert.ok(await journal.claim('live_worker', callKey, owner));
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(await f.dispatch(), 'held');
    assert.equal(f.count('request'), stored ? 1 : 0);
    assert.equal(f.count('notification'), 0);
    assert.equal(f.state.messages.length, 0);
  }
});

test('neither missing split command can be replaced by the session or carrier result', async () => {
  for (const phase of ['live_accept', 'live_attached']) {
    const visit = split();
    await finishSplit(visit);
    const { f, actions } = visit;
    const { journal, callKey } = workerRecord(f, actions.find(row => row.action === 'attach').payload.instance);
    const { callOperation } = createEffectRows(f.options.keySecret);
    const key = 'call_' + journal.seal('journal', phase, callKey);
    assert.ok(f.db.rows.delete(callOperation(f.db.open().projectId, 'progress/direct_event', key)));
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(f.count('request') + f.count('notification'), 0);
  }
});

test('a single pre-armed private Job settles the split visit without polling the tablet or granting a command key', async () => {
  const visit = split();
  const { f, state } = visit;
  const { invoke, reads, worker } = privateJob(f);
  const pending = invoke();
  await pause(100);
  assert.equal(await invoke(), 'held');
  assert.deepEqual(worker.state.reads, ['77']);
  assert.equal(state.messages.length, 0);
  await finishSplit(visit);
  assert.equal(await pending, 'accepted');
  assert.deepEqual(reads, ['GET', 'GET']);
  assert.deepEqual(worker.state.reads, Array(5).fill('77'));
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

test('inbound admission latency counts toward the independently verified parent duration', async () => {
  for (const [duration, expected] of [['35', 'stored'], ['38', 'held']]) {
    const { f, state, dial, incoming, render, screen, carrier, authority } = split();
    const approve = f.options.readApproval;
    f.options.readApproval = (...args) => {
      if (state.at === NOW) state.at += 3000;
      return approve(...args);
    };
    state.child = { date_created: new Date(NOW + 13000).toUTCString() };
    await dial();
    assert.equal(state.at, NOW + 14000);
    assert.equal((await incoming(render())).status, 204);
    await screen();
    state.at += 3000;
    assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
    state.at += 7000;
    assert.equal(await f.tool(2, true), 'received');
    state.confirmed = { connectedAtMs: NOW + 15500, confirmedAt: NOW + 24000, closedAtMs: NOW + 34500 };
    state.at += 10000;
    assert.equal(await f.close(), 'closed');
    state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration };
    state.child = { ...state.child, ...state.completed, duration: '20' };
    await carrier('closed', { CallStatus: 'completed', CallDuration: duration });
    await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
    assert.equal(await authority().settle(), expected);
    assert.equal(f.count('request'), Number(expected === 'stored'));
  }
});

test('a delayed progress timestamp cannot determine which Call ended first', async () => {
  for (const [second, expected] of [[32, 'stored'], [31, 'held'], [34, 'held']]) {
    const f = await callerFirst({ end_time: new Date(NOW + second * 1000).toUTCString() });
    f.state.at += 2000;
    assert.equal(await f.voice().settle(), expected, String(second));
    if (expected === 'stored') {
      assert.equal(await f.dispatch(), 'accepted');
      assert.equal((await f.read()).request.callbackNumber, finalNumber);
    } else assert.equal(f.count('request'), 0);
  }
});

function otherProjectTarget() {
  const other = fixture('b', undefined, { secondLine: true });
  const sid = new URLSearchParams(other.twilio('leg').rawBody.toString()).get('CallSid');
  return other.voiceOptions().readCall(sid).to;
}

test('signed Dial action can briefly retain the parent without extending caller media or confirmation', async () => {
  for (const scenario of ['within', 'late', 'wrong_project', 'long_tail', 'stale_child', 'late_exit', 'short_budget']) {
    const f = fixture();
    await f.corrected();
    await f.close();
    const { state } = f;
    const end = new Date(state.at).toUTCString();
    state.child = { status: 'completed', end_time: end, duration: '20' };
    if (scenario === 'wrong_project') state.child.to = otherProjectTarget();
    if (scenario === 'stale_child') state.child.status = 'in-progress';
    if (scenario === 'late') state.confirmed.closedAtMs = NOW + 34500;
    await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
    if (scenario === 'late_exit') state.at += 3000;
    const dial = { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
      DialSipCallId: 'leg@example.invalid', DialBridged: 'true' };
    await f.post('exit', dial, scenario === 'short_budget' ? f.voice({ timeoutMs: 1000 }) : f.voice());
    const seconds = scenario === 'long_tail' ? 39 : 35;
    state.at = NOW + seconds * 1000;
    state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: String(seconds) };
    await f.post('closed', { CallStatus: 'completed', CallDuration: String(seconds) });
    await f.post('exit', dial);
    const expected = scenario === 'within' ? 'stored' : 'held';
    assert.equal(await f.voice().settle(), expected, scenario);
    assert.equal(f.count('request'), Number(scenario === 'within'));
    if (expected === 'stored') assert.equal((await f.read()).hangupAt, state.at);
  }
});

test('the private Job cannot substitute a different project on a completed child Call', async () => {
  const f = await callerFirst({ to: otherProjectTarget() });
  const { invoke, reads } = privateJob(f);
  assert.equal(await invoke(), 'held');
  assert.deepEqual(reads, ['GET', 'GET']);
  assert.equal(f.count('request'), 0);
  assert.equal(f.count('notification'), 0);
});

test('overlapping Dial actions cannot replace the first ingress with a longer wait', async () => {
  for (const lag of [0, 200]) {
    const f = fixture();
    await f.corrected();
    await f.close();
    const { state } = f;
    state.child = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '20' };
    await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
    const dial = { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
      DialSipCallId: 'leg@example.invalid', DialBridged: 'true' };
    const { promise, resolve } = Promise.withResolvers();
    const first = f.voice({ timeoutMs: 1000 }).twilio('exit', promise);
    state.at += lag;
    await f.post('exit', dial);
    resolve(f.twilio('exit', dial));
    await first;
    state.at = NOW + 35000;
    state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '35' };
    await f.post('closed', { CallStatus: 'completed', CallDuration: '35' });
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(f.count('request'), 0);
  }
});

test('one private Job can await a delayed parent within the signed Dial response window', async () => {
  const f = fixture();
  await f.corrected();
  await f.close();
  const { state } = f;
  state.child = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '20' };
  await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  await f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
    DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
  const { invoke, reads } = privateJob(f);
  const pending = invoke();
  await pause(3150);
  assert.equal(f.count('request') + state.messages.length, 0);
  state.at += 3000;
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '35' };
  await f.post('closed', { CallStatus: 'completed', CallDuration: '35' });
  assert.equal(await pending, 'accepted');
  assert.deepEqual(reads, ['GET', 'GET']);
  assert.equal(f.count('request'), 1);
  assert.equal(state.messages.length, 1);
});

test('the original signed answer can trail both completions without spending a premature Call read', async () => {
  const f = fixture('a', undefined, { deferAnswer: true });
  await f.corrected();
  await f.close();
  await f.hangup();
  const { invoke, reads } = privateJob(f);
  const pending = invoke();
  await pause(200);
  const premature = reads.length;
  await f.voice().twilio('leg', f.state.answer);
  assert.equal(await pending, 'accepted');
  assert.equal(premature, 0);
  assert.deepEqual(reads, ['GET', 'GET']);
  assert.equal(f.count('request'), 1);
  assert.equal(f.state.messages.length, 1);
  assert.equal(await privateJob(f).invoke(), 'held');
  assert.equal(f.state.messages.length, 1);
});

test('missing or unrelated answers cannot spend carrier reads or release an intake', async () => {
  for (const other of [false, true]) {
    const f = fixture('a', undefined, { deferAnswer: true });
    await f.corrected();
    await f.close();
    await f.hangup();
    if (other) await f.post('leg', { CallSid: 'CA' + '4'.repeat(32), SequenceNumber: '1',
      Timestamp: new Date(NOW + 12000).toUTCString() });
    const { invoke, reads } = privateJob(f);
    assert.equal(await invoke(), 'held');
    assert.deepEqual(reads, []);
    assert.equal(f.count('request') + f.state.messages.length, 0);
    await f.voice().twilio('leg', f.state.answer);
    assert.equal(await privateJob(f).invoke(), 'held');
    assert.equal(f.count('request') + f.state.messages.length, 0);
  }
});

test('only a matching affirmative Dial action may arrive during a verified caller-first close', async () => {
  for (const match of [true, false]) {
    const f = await callerFirst();
    const { invoke, reads } = privateJob(f, { onFirstRead: () => f.post('exit', {
      DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
      DialSipCallId: match ? 'leg@example.invalid' : 'other@example.invalid', DialBridged: 'true',
    }) });
    assert.equal(await invoke(), match ? 'accepted' : 'held');
    if (match) assert.deepEqual(reads, ['GET', 'GET']);
    assert.equal(f.count('request'), Number(match));
    assert.equal(f.state.messages.length, Number(match));
    const cold = privateJob(f);
    assert.equal(await cold.invoke(), 'held');
    assert.deepEqual(cold.reads, []);
    assert.equal(f.state.messages.length, Number(match));
  }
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
    { end_time: new Date(state.at - 3000).toUTCString() }]) {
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
  for (const [phase, index] of Object.entries({ before: 1, evidence: 2, commit: 3, mail: 4, dispatch: 5, lost: 0 })) {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    const { worker, invoke } = privateJob(f);
    worker.state.read = () => {
      if (index === worker.state.reads.length) worker.record.job_status = 'CANCELLED';
      return structuredClone(worker.record);
    };
    f.state.lost = phase === 'lost';
    assert.equal(await invoke(), 'held', phase);
    assert.equal(await invoke(), 'held');
    assert.equal(f.count('request'), ['mail', 'dispatch', 'lost'].includes(phase) ? 1 : 0, phase);
    assert.equal(f.count('notification'), ['dispatch', 'lost'].includes(phase) ? 1 : 0, phase);
    assert.equal(f.state.messages.length, phase === 'lost' ? 1 : 0);
    if (phase === 'lost') {
      assert.equal(await privateJob(f).invoke(), 'held');
      assert.equal(f.state.messages.length, 1);
      assert.equal(f.count('notification'), 1);
    }
  }
});

for (const [change, invalidate] of Object.entries({
  cancellation(worker) { worker.record.job_status = 'CANCELLED'; },
  principal(worker) { worker.app.credential.getCurrentUserType = () => 'user'; },
  runtime(worker) { worker.state.ready = false; },
})) {
  test('Job ' + change + ' during the final confirmation cannot commit a request', async () => {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    const read = f.delivery.readConfirmation;
    let confirmations = 0;
    f.delivery.readConfirmation = async (...args) => {
      const observed = await read(...args);
      // Read two authorizes evidence collection. The second independent
      // confirmation in that phase checks the reserved request before commit.
      if (worker.state.reads.length === 2 && ++confirmations === 2) invalidate(worker);
      return observed;
    };
    const { worker, invoke } = privateJob(f);
    assert.equal(await invoke(), 'held');
    assert.equal(confirmations, 2);
    assert.equal(f.count('request'), 0);
    assert.equal(f.count('notification') + f.state.messages.length, 0);
  });

  test('Job ' + change + ' during the managed credential wait cannot release Mail', async () => {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    let lookups = 0;
    const { invoke } = privateJob(f, { afterCredential(worker) { lookups++; invalidate(worker); } });
    assert.equal(await invoke(), 'held');
    assert.equal(lookups, 1);
    assert.equal(f.count('request'), 1);
    assert.equal(f.count('notification'), 1);
    assert.equal(f.state.messages.length, 0);
    assert.equal(f.count('submission'), 0);
  });
}

test('a cold overlapping Job and a spent replay cannot repeat either Call read or the Mail attempt', async () => {
  for (const lost of [false, true]) {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    f.state.lost = lost;
    const other = privateJob(f, { id: '78' });
    let overlap;
    const first = privateJob(f, { async onFirstRead() { overlap = await other.invoke(); } });
    assert.equal(await first.invoke(), lost ? 'held' : 'accepted');
    assert.equal(overlap, 'held');
    assert.deepEqual(other.reads, []);
    assert.deepEqual(first.reads, ['GET', 'GET']);
    const reads = () => [first.worker.state.reads.length, other.worker.state.reads.length, f.db.state.reads];
    const before = reads();
    assert.equal(await first.invoke(), 'held');
    assert.equal(await other.invoke(), 'held');
    assert.deepEqual(reads(), before);
    const cold = privateJob(f);
    assert.equal(await cold.invoke(), 'held');
    assert.deepEqual(cold.reads, []);
    assert.deepEqual(first.reads, ['GET', 'GET']);
    assert.equal(f.count('request'), 1);
    assert.equal(f.count('notification'), 1);
    assert.equal(f.state.messages.length, 1);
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
