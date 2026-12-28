'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const test = require('node:test');
const { verifyIncoming, createOpenAISession } = require('./openai-session');
const { configuration, matchesSession } = require('./openai-protocol');
const { signingMaterial } = require('./wire-fixture');

const nowMs = Date.parse('2026-01-01T12:00:00Z');
const seconds = nowMs / 1000;
const sessionId = 'live_synthetic';
const { bytes: key, openai: webhookSecret } = signingMaterial();
const policy = { enabled: true, instructions: 'synthetic-control', voice: 'marin',
  backendModel: 'fixture-model', backendInstructions: 'synthetic-workflow' };
const args = { caller_name: 'Example', customer_type: 'new', callback_number: '+12025550123',
  callback_confirmed: true, service_address: 'Example Street 00001', zip: '00001', service: 'Drain',
  issue: 'Fixture', urgency: 'routine', summary: 'Fixture', requested_action: 'callback',
  sensitive_data_detected: false, revision: 1, terminal: true };

function envelope() {
  return { object: 'event', id: 'evt_test', type: 'live.transport.incoming', created_at: seconds,
    data: { type: 'sip', session_id: sessionId, sip_media_security: 'srtp', sip_headers: [
      { name: 'X-Sylvara-Link', value: 'opaque' }, { name: 'Call-ID', value: 'leg@example.invalid' },
      { name: 'From', value: 'discard' }, { name: 'X-Company', value: 'discard' },
    ] } };
}

function sign(body = envelope(), time = seconds) {
  const rawBody = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body, null, 2));
  const value = createHmac('sha256', key).update('msg_test.' + time + '.').update(rawBody).digest('base64');
  return { rawBody, webhookSecret, nowMs,
    headers: new Headers({ 'content-type': 'application/json', 'webhook-id': 'msg_test',
      'webhook-timestamp': String(time), 'webhook-signature': 'v1,' + value }) };
}

function fixture(options = {}) {
  const requests = [];
  const sent = [];
  const tools = [];
  const terminals = [];
  const actions = [];
  let seq = 0;
  let connection;
  let closed = 0;
  const session = createOpenAISession({
    incoming: verifyIncoming(sign()), policy,
    authorize: ({ action }) => { actions.push(action); return true; },
    transport: {
      request(input) { requests.push(input); return { status: 200 }; },
      attach(input) {
        connection = input;
        return { send: raw => sent.push(JSON.parse(raw)), close: () => closed++ };
      },
    },
    onTool(input) { tools.push(input); return true; },
    onTerminal(input) { terminals.push(input); return true; },
    ...options,
  });
  const snapshot = () => ({ ...structuredClone(requests[0].body.session), id: sessionId, status: 'active' });
  const send = (type, data) => session.receive(JSON.stringify({ type, event_id: 'evt_' + ++seq, ...data }));
  const response = (type, data) => send('response.event', { delegation_id: 'task', event: { type, ...data } });
  const begin = () => response('response.created', { response: { id: 'first' } });
  const finish = () => response('response.completed', { response: { id: 'first', status: 'completed',
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } });
  const call = (data = args, name = 'submit_intake', id = 'tool_1') => response('response.output_item.done',
    { item: { type: 'function_call', name, arguments: typeof data === 'string' ? data : JSON.stringify(data),
      status: 'completed', call_id: id } });
  const close = (data = {}) => send('session.closed', {
    session: snapshot(), reason: 'remote_hangup', usage: { seconds: 60 }, ...data,
  });
  async function start() {
    assert.equal(await session.accept(), 'attached');
    assert.equal(await send('session.started', { session: snapshot() }), 'ready');
  }
  return { ...session, snapshot, start, send, response, begin, finish, call, close, requests, actions,
    tools, terminals, sent, socket: () => connection, closes: () => closed };
}

test('shutdown can observe verified closure while an optional QA write is still pending', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = fixture({ policy: { ...policy, captureTranscript: true }, canCapture: () => true,
    onConversation: () => { started.resolve(); return finish.promise; } });
  await f.start();
  const close = f.close();
  await started.promise;
  try {
    const nextTick = new Promise(resolve => setImmediate(resolve, 'waiting'));
    assert.equal(await Promise.race([f.pendingClose(), nextTick]), 'closed');
    assert.equal(f.terminals.length, 1);
    assert.equal(f.closes(), 1);
  } finally { finish.resolve(false); }
  assert.equal(await close, 'closed');
});

test('signed Live webhook retains only two immutable lookup hints and supports signature rotation', () => {
  const input = sign();
  const header = 'webhook-signature';
  input.headers.set(header, 'v1,' + randomBytes(32).toString('base64') + ' ' + input.headers.get(header));
  const incoming = verifyIncoming(input);
  assert.deepEqual(incoming, { sessionId, webhookId: 'msg_test', eventId: 'evt_test', createdAt: seconds, mediaSecurity: 'srtp',
    sipHeaders: [{ name: 'x-sylvara-link', value: 'opaque' }, { name: 'call-id', value: 'leg@example.invalid' }] });
  assert.throws(() => { incoming.sipHeaders[0].value = 'new'; }, TypeError);
  assert.throws(() => incoming.sipHeaders.push({}), TypeError);
  assert.throws(() => fixture({ incoming: { ...incoming } }));
  fixture({ incoming });
  assert.throws(() => fixture({ incoming }));
});

test('negotiated SIP media must be explicit even with a signed header claiming protection', () => {
  for (const value of ['rtp', undefined, null, '', 'SRTP', 'other', true]) {
    const event = envelope();
    event.data.sip_headers.push({ name: 'X-Sip-Media-Security', value: 'srtp' });
    event.data.sip_media_security = value;
    assert.equal(verifyIncoming(sign(event)), null);
  }
  const event = envelope();
  delete event.object;
  assert.equal(verifyIncoming(sign(event)).mediaSecurity, 'srtp');
  for (const object of [null, 'other']) assert.equal(verifyIncoming(sign({ ...event, object })), null);
});

test('exact bytes, secret, signed identifiers, timestamp, event, transport and unambiguous headers are mandatory', () => {
  const reject = value => assert.equal(verifyIncoming(value), null);
  const altered = sign();
  altered.rawBody = Buffer.from(JSON.stringify(envelope()));
  reject(altered);
  const { openai: webhookSecret } = signingMaterial();
  reject({ ...sign(), webhookSecret });
  reject(sign(envelope(), seconds + 301));
  reject(sign({ ...envelope(), created_at: seconds - 301 }));
  reject(sign({ ...envelope(), created_at: seconds + 1 }));
  reject(sign({ ...envelope(), type: 'live.call.incoming' }));
  reject(sign(Buffer.alloc(65537)));
  reject(sign(Buffer.from('{"d\\u0061ta":{},' + JSON.stringify(envelope()).slice(1))));
  const duplicate = envelope();
  duplicate.data.sip_headers.push({ name: 'x-sylvara-LINK', value: 'other' });
  reject(sign(duplicate));
  for (const [key, value] of [['type', 'webrtc'], ['session_id', 'live_bad/value'],
    ['session_id', 'live_'], ['session_id', 'other_session'], ['sip_headers', null]]) {
    reject(sign({ ...envelope(), data: { ...envelope().data, [key]: value } }));
  }
  for (const field of ['webhook-id', 'webhook-timestamp', 'webhook-signature', 'content-type']) {
    const input = sign();
    input.headers.append(field, input.headers.get(field));
    reject(input);
  }
});

test('one server decision only, no acceptance by metadata alone or when disabled', async () => {
  for (const options of [{ policy: {} }, { policy: { ...policy, enabled: false } }, { authorize: () => false }]) {
    const f = fixture(options);
    assert.equal(await f.accept(), 'hold');
    assert.equal(f.requests.length, 0);
  }
  const input = envelope();
  input.data.sip_headers.pop();
  input.data.sip_headers.shift();
  const f = fixture({ incoming: verifyIncoming(sign(input)) });
  assert.equal(await f.accept(), 'hold');
  assert.equal(f.requests.length, 0);
  const other = fixture();
  assert.deepEqual(await Promise.all([other.reject(), other.accept()]), ['rejected', 'hold']);
  assert.deepEqual(other.requests.map(({ path, body }) => [path, body]),
    [['/v1/live/sessions/' + sessionId + '/reject', { status_code: 486 }]]);
});

const observedPolicy = { ...policy, backendServiceTier: 'default', backendMaxOutputTokens: 16 };
const reported = { model: policy.backendModel, service_tier: 'default', max_output_tokens: 16 };

test('a missing or substituted backend term prevents the initial screening release', async () => {
  for (const change of [{ service_tier: undefined }, { service_tier: 'auto' }, { service_tier: 'priority' },
    { max_output_tokens: null }, { max_output_tokens: undefined }, { max_output_tokens: 17 }]) {
    const f = fixture({ policy: observedPolicy });
    assert.equal(await f.accept(), 'attached');
    const session = f.snapshot();
    Object.assign(session.delegation.responses, change);
    assert.equal(await f.send('session.started', { session }), 'hold');
    assert.equal(f.actions.includes('start'), false);
    assert.equal(f.sent.length + f.tools.length, 0);
    assert.equal(f.requests.filter(row => row.path.endsWith('/hangup')).length, 1);
  }
});

test('a per-response maximum preserves the peak, counts replay once and never constrains the aggregate', async () => {
  for (const peak of [16, 17]) {
    const f = fixture({ policy: observedPolicy });
    await f.start();
    for (let i = 0; i < 17; i++) {
      const id = 'resp_' + i;
      const output = i === 0 ? peak : i === 1 ? 24 - peak : 1;
      assert.equal(await f.response('response.created', { response: { id } }), 'pending');
      const event = JSON.stringify({ type: 'response.event', event_id: 'done_' + i, delegation_id: 'task',
        event: { type: 'response.completed', response: { id, status: 'completed', ...reported,
          usage: { input_tokens: 2, output_tokens: output, total_tokens: 2 + output } } } });
      assert.equal(await f.receive(event), 'completed');
      assert.equal(await f.receive(event), 'replay');
    }
    assert.equal(await f.close(), 'closed');
    const [terminal] = f.terminals;
    assert.deepEqual(terminal.backendCost, { responseCount: 17, peakOutputTokens: peak,
      status: peak === 16 ? 'matched' : 'held' });
    assert.deepEqual(terminal.backendTokens, { inputTokens: 34, outputTokens: 39 });
  }
});

test('cost metadata can hold independently of a verified call, never excuse a changed safety setting', async () => {
  for (const [started, finished, closed] of [[{ model: 'other' }, {}, {}], [{}, { model: 'other' }, {}],
    [{}, { service_tier: null }, {}], [{}, { max_output_tokens: 32 }, {}], [{}, {}, { service_tier: 'priority' }],
    [{}, {}, { include_input_audio: true }]]) {
    const f = fixture({ policy: observedPolicy });
    await f.start();
    await f.response('response.created', { response: { id: 'first', ...started } });
    assert.equal(await f.response('response.completed', { response: { id: 'first', status: 'completed',
      ...reported, ...finished, usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } }), 'completed');
    const session = f.snapshot();
    Object.assign(session.delegation.responses, closed);
    assert.equal(await f.close({ session }), closed.include_input_audio ? 'hold' : 'closed');
    assert.equal(f.terminals[0].verified, !closed.include_input_audio);
    assert.deepEqual(f.terminals[0].backendCost, { responseCount: 1, peakOutputTokens: 1, status: 'held' });
  }
});

test('quiet calls, withdrawal and interrupted work never attest a complete backend observation', async () => {
  for (const kind of ['quiet', 'withdraw', 'incomplete']) {
    const f = fixture({ policy: observedPolicy });
    await f.start();
    if (kind !== 'quiet') await f.begin();
    if (kind === 'withdraw') assert.equal(await f.call({}, 'withdraw_consent'), 'hold');
    if (kind === 'incomplete') {
      assert.equal(await f.call(), 'received');
      assert.equal(await f.response('response.incomplete', { response: { id: 'first', status: 'incomplete',
        ...reported, usage: { input_tokens: 2, output_tokens: 16, total_tokens: 18 } } }), 'hold');
    }
    assert.equal(await f.close(), kind === 'quiet' ? 'closed' : 'hold');
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.tools.map(row => row.name), kind === 'withdraw' ? ['withdraw_consent'] : []);
    assert.deepEqual(f.terminals[0].backendCost, { status: 'held', responseCount: kind === 'incomplete' ? 1 : 0,
      peakOutputTokens: kind === 'incomplete' ? 16 : null });
  }
});

test('accept, attach, verify, process one authorized tool and read final cumulative usage once', async () => {
  const f = fixture();
  await f.start();
  assert.equal(f.requests[0].path, '/v1/live/sessions/' + sessionId + '/accept');
  assert.equal(f.socket().path, '/v1/live/sessions/' + sessionId + '/attach');
  const snapshot = f.snapshot();
  assert.equal(snapshot.model, 'gpt-live-1.2');
  assert.equal(Object.hasOwn(snapshot.delegation.responses, 'service_tier'), false);
  assert.equal(Object.hasOwn(snapshot.delegation.responses, 'max_output_tokens'), false);
  assert.equal(snapshot.store, false);
  assert.equal(snapshot.audio.format, undefined);
  assert.deepEqual(snapshot.delegation.responses.tools.map(t => t.name), ['submit_intake', 'withdraw_consent']);
  assert.deepEqual(f.actions, ['accept', 'attach', 'start']);
  for (const type of ['session.input_audio.append', 'session.output_audio.delta', 'session.input_transcript.delta']) {
    assert.equal(await f.socket().receive(Buffer.from(JSON.stringify({ type, delta: 'discard' }))), 'ignored');
  }
  await f.send('session.usage.updated', { usage: { seconds: 12 } });
  await f.response('response.created', { response: { id: 'resp_synthetic' } });
  await f.response('response.function_call_arguments.done', { arguments: 'discard' });
  assert.equal(f.tools.length, 0);
  const item = JSON.stringify({ type: 'response.event', event_id: 'tool_a', delegation_id: 'task',
    event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'submit_intake',
      arguments: JSON.stringify(args), status: 'completed', call_id: 'first' } } });
  assert.deepEqual(await Promise.all([f.receive(item), f.receive(item)]), ['received', 'replay']);
  assert.equal(f.tools.length + f.sent.length, 0);
  await f.response('response.completed', { response: { id: 'resp_synthetic', status: 'completed',
    usage: { input_tokens: 100, output_tokens: 17, total_tokens: 117 } } });
  assert.equal(f.tools.length, 1);
  assert.equal(f.tools[0].eventId, 'tool_a');
  assert.deepEqual(f.tools[0].args, args);
  assert.deepEqual(f.sent, [{ type: 'response.item.create', item: {
    type: 'function_call_output', call_id: 'first', output: '{"status":"received"}' } }, { type: 'response.create' }]);
  assert.equal(await f.response('response.created', { response: { id: 'continued' } }), 'pending');
  assert.equal(await f.response('response.completed', { response: { id: 'continued', status: 'completed',
    usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } } }), 'completed');
  const final = f.close();
  assert.deepEqual(await Promise.all([final, f.disconnect()]), ['closed', 'closed']);
  assert.equal(f.terminals.length, 1);
  assert.equal(f.terminals[0].verified, true);
  assert.equal(f.terminals[0].usageSeconds, 60);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 108, outputTokens: 19 });
  assert.equal(Object.hasOwn(f.terminals[0], 'backendCost'), false);
  assert.equal(JSON.stringify(f.terminals).includes('discard'), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.closes(), 1);
});

test('a finished function item cannot save or acknowledge an interrupted response', async () => {
  const usage = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
  for (const [status, id, measured, subtotal] of [
    ['incomplete', 'second', usage, true], ['cancelled', 'second', usage, true],
    ['failed', 'second', null, false], ['incomplete', 'second', null, false],
    ['incomplete', 'second', { ...usage, total_tokens: 5 }, false],
    ['incomplete', 'wrong', usage, false], ['completed', 'wrong', usage, false],
    ['completed', 'second', null, false],
  ]) {
    const f = fixture();
    await f.start();
    await f.begin();
    await f.finish();
    await f.response('response.created', { response: { id: 'second' } });
    assert.equal(await f.call(), 'received');
    const cutoff = () => f.response('response.' + status, { response: { id, status, usage: measured } });
    assert.equal(await cutoff(), 'hold');
    assert.equal(await cutoff(), 'hold');
    assert.equal(f.tools.length + f.sent.length, 0);
    assert.equal(f.requests.length, 2);
    assert.equal(await f.close(), 'hold');
    assert.equal(f.terminals.length, 1);
    assert.equal(f.terminals[0].verified, false);
    assert.equal(f.terminals[0].usageSeconds, 60);
    assert.deepEqual(f.terminals[0].backendTokens, subtotal
      ? { inputTokens: 8, outputTokens: 3 } : { inputTokens: 5, outputTokens: 2 });
  }
});

test('incomplete arguments cannot execute, even if a completed response follows', async () => {
  for (const status of ['incomplete', 'completed']) {
    const f = fixture();
    await f.start();
    await f.begin();
    await f.response('response.output_item.done', { item: {
      type: 'function_call', name: 'submit_intake', call_id: 'partial', status: 'incomplete', arguments: '{',
    } });
    assert.equal(await f.response('response.' + status, { response: { id: 'first', status,
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }), 'hold');
    assert.equal(f.tools.length + f.sent.length, 0);
    assert.equal(await f.close(), 'hold');
    assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 2, outputTokens: 1 });
    assert.equal(f.terminals[0].verified, false);
  }
});

test('no final response, no final usage or an unrelated cutoff never imply successful intake', async () => {
  for (const mode of ['close', 'lost_close', 'unmatched', 'withdraw']) {
    const f = fixture();
    await f.start();
    await f.begin();
    await f.call();
    if (mode === 'withdraw') {
      await f.send('response.event', { delegation_id: 'stop',
        event: { type: 'response.created', response: { id: 'stop_now' } } });
      await f.send('response.event', { delegation_id: 'stop', event: {
        type: 'response.output_item.done', item: { type: 'function_call', name: 'withdraw_consent',
          call_id: 'withdraw', arguments: '{}', status: 'completed' },
      } });
    } else if (mode !== 'close') {
      assert.equal(await f.send('response.event', { delegation_id: mode === 'unmatched' ? null : 'task',
        event: { type: 'response.incomplete', response: { id: 'first', status: 'incomplete', usage: null } } }), 'hold');
    }
    if (mode === 'lost_close') {
      await f.disconnect();
      assert.equal(f.terminals.length, 0);
    } else {
      assert.equal(await f.close(), 'hold');
      assert.equal(f.terminals[0].verified, false);
      assert.equal(f.terminals[0].backendTokens, null);
    }
    assert.deepEqual(f.tools.map(input => input.name), mode === 'withdraw' ? ['withdraw_consent'] : []);
    assert.equal(f.sent.length, 0);
  }
});

test('a final frame already queued at completion blocks intake while retaining the observed usage', async () => {
  const f = fixture();
  await f.start();
  await f.begin();
  await f.call();
  assert.deepEqual(await Promise.all([f.finish(), f.close()]), ['hold', 'hold']);
  assert.equal(f.tools.length + f.sent.length, 0);
  assert.equal(f.terminals[0].verified, false);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 5, outputTokens: 2 });
});

test('a later cutoff preserves the previously accepted intake without repeating it or confirming delivery', async () => {
  const f = fixture();
  await f.start();
  await f.begin();
  await f.call();
  assert.equal(await f.finish(), 'completed');
  assert.equal(f.tools.length, 1);
  await f.response('response.created', { response: { id: 'continued' } });
  assert.equal(await f.response('response.incomplete', { response: { id: 'continued', status: 'incomplete',
    usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } }), 'hold');
  assert.equal(await f.close(), 'hold');
  assert.equal(f.tools.length, 1);
  assert.equal(f.sent.length, 2);
  assert.equal(f.terminals[0].verified, false);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 8, outputTokens: 3 });
});

test('another completion cannot settle a requested continuation whose first frame never arrived', async () => {
  const f = fixture();
  await f.start();
  const completed = id => ({ id, status: 'completed', usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } });
  await f.response('response.created', { response: { id: 'initial' } });
  assert.equal(await f.call(), 'received');
  assert.equal(await f.response('response.completed', { response: completed('initial') }), 'completed');
  assert.equal(f.sent.at(-1).type, 'response.create');
  for (const type of ['response.created', 'response.completed']) {
    await f.send('response.event', { delegation_id: 'unrelated', event: { type, response: completed('other') } });
  }
  assert.equal(await f.close(), 'hold');
  assert.equal(f.terminals[0].verified, false);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 8, outputTokens: 2 });
  assert.equal(f.sent.length, 2);
});

test('announced work requires its own response before a normal close, including after a replay', async () => {
  for (const announceId of [true, false]) {
    const f = fixture();
    await f.start();
    const delegation = { type: 'delegation', id: 'task', target: 'responses' };
    if (announceId) delegation.response_id = 'first';
    const event = JSON.stringify({ event_id: 'announce', type: 'session.delegation.created', delegation });
    assert.equal(await f.receive(event), 'pending');
    for (const id of ['first', 'continuation']) {
      assert.equal(await f.response('response.created', { response: { id } }), 'pending');
      assert.equal(await f.response('response.completed', { response: { id, status: 'completed',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }), 'completed');
      assert.equal(await f.receive(event), 'replay');
    }
    assert.equal(await f.close(), 'closed');
    assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 10, outputTokens: 4 });
  }
});

test('a delegation cannot substitute for a started response or claim another response', async () => {
  const delegation = { id: 'task', target: 'responses', response_id: 'reserved' };
  for (const conflict of [
    f => f.call(),
    f => f.response('response.completed', { response: { id: 'reserved', status: 'completed',
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } } }),
    f => f.response('response.created', { response: { id: 'different' } }),
    f => f.send('response.event', { delegation_id: 'other',
      event: { type: 'response.created', response: { id: 'reserved' } } }),
    f => f.send('session.delegation.created', { delegation: { ...delegation, id: 'other' } }),
    f => f.send('session.delegation.created', { delegation: { ...delegation, response_id: 'different' } }),
  ]) {
    const f = fixture();
    await f.start();
    assert.equal(await f.send('session.delegation.created', { delegation }), 'pending');
    assert.equal(await conflict(f), 'hold');
    assert.equal(f.tools.length + f.sent.length, 0);
  }
});

test('completed responses retain disjoint cache totals once without changing the voice interval', async () => {
  const f = fixture();
  await f.start();
  for (const id of ['first', 'second']) {
    await f.response('response.created', { response: { id } });
    const details = { cached_tokens: id === 'first' ? 0 : 70, cache_write_tokens: 20,
      cache_write_tokens_details: { ttl_30m_tokens: 15, ttl_12h_tokens: 5 }, unrelated: 'discard' };
    const event = JSON.stringify({ type: 'response.event', event_id: id, delegation_id: 'task',
      event: { type: 'response.completed', response: { id, status: 'completed', usage: {
        input_tokens: 100, output_tokens: 8, total_tokens: 108, input_tokens_details: details,
      } } } });
    assert.equal(await f.receive(event), 'completed');
    assert.equal(await f.receive(event), 'replay');
  }
  assert.equal(await f.close(), 'closed');
  assert.equal(f.terminals.length, 1);
  assert.equal(f.terminals[0].usageSeconds, 60);
  const tokens = f.terminals[0].backendTokens;
  assert.ok(Object.isFrozen(tokens));
  assert.deepEqual(tokens, { inputTokens: 200, outputTokens: 16, cachedInputTokens: 70,
    cacheWriteTokens: 40, cacheWrite30mTokens: 30, cacheWrite12hTokens: 10 });
});

test('missing or inconsistent optional usage never becomes a zero or a partial session discount', async () => {
  const complete = { cached_tokens: 30, cache_write_tokens: 20,
    cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 0 } };
  for (const [details, expected] of [
    [{ cached_tokens: 0 }, { cachedInputTokens: 30 }],
    [{ cached_tokens: 10, cache_write_tokens: 5 }, { cachedInputTokens: 40, cacheWriteTokens: 25 }],
    [null, {}], [undefined, {}], [{ cached_tokens: -1 }, {}], [{ cached_tokens: 1.5 }, {}],
    [{ cached_tokens: '1' }, {}], [{ cached_tokens: 101 }, {}],
    [{ ...complete, cached_tokens: 90 }, {}], [{ ...complete, cache_write_tokens: 21 }, {}],
    [{ ...complete, cache_write_tokens_details: { ttl_30m_tokens: 20 } }, {}],
  ]) {
    for (const order of [[details, complete], [complete, details]]) {
      const f = fixture();
      await f.start();
      for (const [index, detail] of order.entries()) {
        const id = 'item_' + index;
        await f.response('response.created', { response: { id } });
        await f.response('response.completed', { response: { id, status: 'completed', usage: {
          input_tokens: 100, output_tokens: 1, total_tokens: 101, input_tokens_details: detail,
        } } });
      }
      assert.equal(await f.close(), 'closed');
      assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 200, outputTokens: 2, ...expected });
    }
  }
});

test('Live may omit either disabled setting on both snapshots only when accept explicitly disabled it', async () => {
  for (const omission of ['store', 'audio', 'both']) {
    const f = fixture();
    assert.equal(await f.accept(), 'attached');
    const snapshot = f.snapshot();
    assert.equal(snapshot.store, false);
    assert.equal(snapshot.delegation.responses.include_input_audio, false);
    if (omission !== 'audio') delete snapshot.store;
    if (omission !== 'store') delete snapshot.delegation.responses.include_input_audio;
    assert.equal(await f.send('session.started', { session: snapshot }), 'ready');
    assert.equal(await f.close({ session: snapshot }), 'closed');
    assert.equal(f.terminals[0].verified, true);
    for (const field of ['store', 'include_input_audio']) {
      const expected = configuration(policy);
      const target = field === 'store' ? expected : expected.delegation.responses;
      delete target[field];
      assert.equal(matchesSession(snapshot, sessionId, expected), false);
      target[field] = true;
      assert.equal(matchesSession(snapshot, sessionId, expected), false);
    }
  }
});

test('invalid Live flags and missing delegation identity hold at both start and close', async () => {
  for (const opening of [true, false]) {
    for (const change of [
      ...[true, null, 'false', 0].flatMap(value => [
        snapshot => { snapshot.store = value; },
        snapshot => { snapshot.delegation.responses.include_input_audio = value; },
      ]),
      snapshot => { snapshot.delegation = null; },
      snapshot => { snapshot.delegation.responses = null; },
      snapshot => { delete snapshot.delegation.responses.model; },
      snapshot => { snapshot.delegation.responses.model = 'other'; },
    ]) {
      const f = fixture();
      if (opening) await f.accept();
      else await f.start();
      const snapshot = f.snapshot();
      delete snapshot.store;
      delete snapshot.delegation.responses.include_input_audio;
      change(snapshot);
      if (opening) {
        assert.equal(await f.send('session.started', { session: snapshot }), 'hold');
        assert.ok(!f.actions.includes('start'));
      } else {
        assert.equal(await f.close({ session: snapshot }), 'hold');
        assert.equal(f.terminals[0].verified, false);
      }
    }
  }
});

test('missing or changed setup, unsupported update, malformed frame or asynchronous model failure stops tools', async () => {
  for (const mutate of [
    s => { s.id = 'live_other'; }, s => { s.model = 'other'; }, s => { s.instructions += '_other'; },
    s => { s.audio.output.voice = 'other'; }, s => { s.delegation.responses.tools.pop(); },
    s => { s.delegation.responses.instructions = 'other'; }, s => { s.store = true; },
    s => { s.delegation.responses.include_input_audio = true; }, s => { s.delegation.responses.parallel_tool_calls = true; },
  ]) {
    const f = fixture();
    await f.accept();
    const session = f.snapshot();
    mutate(session);
    assert.equal(await f.send('session.started', { session }), 'hold');
    assert.equal(f.requests[1].path.endsWith('/hangup'), true);
    assert.equal(await f.call(), 'hold');
    assert.equal(f.tools.length, 0);
  }
  for (const fail of [f => f.send('session.updated', { session: f.snapshot() }), f => f.receive('invalid'),
    f => f.send('error', { error: { code: 'responses_validation_failed' } })]) {
    const f = fixture();
    await f.start();
    assert.equal(await fail(f), 'hold');
    await f.stop();
    assert.equal(f.requests.length, 2);
    assert.equal(f.closes(), 1);
  }
  const early = fixture();
  await early.accept();
  assert.equal(await early.begin(), 'hold');
  assert.equal(early.tools.length, 0);
});

test('model arguments cannot select a target, bypass field validation, inject duplicate keys or request other actions', async () => {
  for (const [data, name] of [
    [{ ...args, companyId: 'other' }], [{ ...args, revision: 0 }], [{ ...args, terminal: 'true' }],
    [{ ...args, sensitive_data_detected: true }], [{ ...args, callback_confirmed: null }],
    ['{"revision":2,' + JSON.stringify(args).slice(1)], [{}, 'transfer'], [{}, 'charge'],
    [{ destination: 'other' }, 'withdraw_consent'],
  ]) {
    const f = fixture();
    await f.start();
    await f.begin();
    assert.equal(await f.call(data, name), 'hold');
    assert.equal(f.tools.length + f.sent.length, 0);
  }
});

test('withdrawal stops the session without returning business data or confirming the request', async () => {
  const f = fixture();
  await f.start();
  await f.begin();
  assert.equal(await f.call({}, 'withdraw_consent'), 'hold');
  assert.equal(f.tools[0].name, 'withdraw_consent');
  assert.equal(f.sent.length, 0);
  assert.equal(f.requests.length, 2);
  assert.equal(await f.call(), 'hold');
  assert.equal(f.tools.length, 1);
});

test('changed, incomplete or non-normal terminal evidence never confirms delivery', async () => {
  for (const data of [{ usage: null }, { usage: { seconds: 2 } }, { usage: { seconds: 60.5 } },
    { usage: { seconds: 50, paused_seconds: 10 } }, { reason: 'content' }, { reason: 'connection_lost' }]) {
    const f = fixture();
    await f.start();
    await f.send('session.usage.updated', { usage: { seconds: 5 } });
    assert.equal(await f.close(data), 'hold');
    assert.equal(f.terminals.length, 1);
    assert.equal(f.terminals[0].verified, false);
  }
  const f = fixture();
  await f.start();
  assert.equal(await f.disconnect(), 'hold');
  assert.equal(f.terminals.length, 0);
  assert.equal(f.requests[1].path.endsWith('/hangup'), true);
});

test('a lost accept or tool acknowledgment cannot replay or allow a second effect', async () => {
  const paths = [];
  const f = fixture({ transport: { request({ path }) { paths.push(path); throw new Error('private'); }, attach() {} } });
  assert.equal(await f.accept(), 'hold');
  assert.equal(await f.accept(), 'hold');
  assert.equal(await f.reject(), 'hold');
  assert.deepEqual(paths.map(path => path.split('/').at(-1)), ['accept', 'hangup']);
  let calls = 0;
  const g = fixture({ onTool() { calls++; throw new Error('private'); } });
  await g.start();
  await g.begin();
  assert.equal(await g.call(), 'received');
  assert.equal(await g.finish(), 'hold');
  assert.equal(await g.call(), 'hold');
  assert.equal(calls, 1);
  assert.deepEqual(g.sent, []);
});

test('Stop wins during an asynchronous authorization check, and prevents both late effects and replies', async () => {
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture({ authorize({ action }) {
    if (action !== 'tool') return true;
    waiting.resolve();
    return release.promise;
  } });
  await f.start();
  await f.begin();
  assert.equal(await f.call(), 'received');
  const tool = f.finish();
  await waiting.promise;
  await f.stop();
  release.resolve(true);
  assert.equal(await tool, 'hold');
  assert.equal(f.tools.length + f.sent.length, 0);
  assert.equal(f.requests.length, 2);
});

test('withdrawal on the same sideband interrupts pending permission and leaves only a final usage readback', async () => {
  const waiting = Promise.withResolvers();
  const permit = Promise.withResolvers();
  let first = true;
  const f = fixture({ authorize({ action }) {
    if (action !== 'tool' || !first) return true;
    first = false;
    waiting.resolve();
    return permit.promise;
  } });
  await f.start();
  await f.begin();
  assert.equal(await f.call(), 'received');
  const pending = f.finish();
  await waiting.promise;
  const created = f.send('response.event', { delegation_id: 'stop',
    event: { type: 'response.created', response: { id: 'resp_stop' } } });
  const withdrawal = f.send('response.event', { delegation_id: 'stop',
    event: { type: 'response.output_item.done', item: { type: 'function_call', name: 'withdraw_consent',
      call_id: 'withdraw', arguments: '{}', status: 'completed' } } });
  permit.resolve(true);
  assert.deepEqual(await Promise.all([pending, created, withdrawal]), ['hold', 'pending', 'hold']);
  assert.deepEqual(f.tools.map(input => input.name), ['withdraw_consent']);
  assert.equal(f.sent.length, 0);
  assert.equal(f.closes(), 0);
  assert.equal(await f.close({ reason: 'close_requested' }), 'hold');
  assert.equal(f.closes(), 1);
  assert.equal(f.terminals[0].verified, false);
  assert.equal(f.terminals[0].usageSeconds, 60);
});

test('terminal and tool effects require fresh authorization even after a valid setup', async () => {
  for (const action of ['tool', 'terminal']) {
    const f = fixture({ authorize: input => input.action !== action });
    await f.start();
    if (action === 'tool') {
      await f.begin();
      assert.equal(await f.call(), 'received');
      assert.equal(await f.finish(), 'hold');
    } else assert.equal(await f.close(), 'hold');
    assert.equal(f.tools.length + f.terminals.length, 0);
  }
  const f = fixture();
  await f.start();
  assert.equal(await f.close({ session: { ...f.snapshot(), model: 'other' } }), 'hold');
  assert.equal(f.terminals[0].verified, false);
});

test('late or conflicting decisions, repeated tool IDs and altered replay evidence are held', async () => {
  const mutable = { ...policy, enabled: false };
  const f = fixture({ policy: mutable });
  mutable.enabled = true;
  assert.equal(await f.accept(), 'hold');
  assert.equal(f.requests.length, 0);
  const g = fixture();
  await g.start();
  await g.begin();
  await g.call();
  assert.equal(await g.call({ ...args, revision: 2 }), 'hold');
  assert.equal(g.tools.length + g.sent.length, 0);
  const h = fixture();
  await h.start();
  const first = { type: 'session.usage.updated', event_id: 'usage', usage: { seconds: 3 } };
  assert.equal(await h.receive(JSON.stringify(first)), 'usage');
  first.usage.seconds = 5;
  assert.equal(await h.receive(JSON.stringify(first)), 'hold');
});

test('Stop keeps a known completion subtotal once, without allowing its pending tool', async () => {
  const f = fixture();
  await f.start();
  await f.begin();
  await f.call();
  assert.equal(await f.stop(), 'hold');
  const unrelated = { id: 'other', status: 'completed',
    usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 } };
  assert.equal(await f.response('response.completed', { response: unrelated }), 'hold');
  assert.deepEqual(await Promise.all([f.finish(), f.finish()]), ['hold', 'hold']);
  assert.equal(await f.close({ reason: 'close_requested' }), 'hold');
  assert.equal(f.tools.length + f.sent.length, 0);
  assert.equal(f.terminals.length, 1);
  assert.equal(f.terminals[0].verified, false);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 5, outputTokens: 2 });
});

test('a final frame during the permission read prevents the pending intake from starting', async () => {
  const reading = Promise.withResolvers();
  const permit = Promise.withResolvers();
  const f = fixture({ authorize({ action }) {
    if (action !== 'tool') return true;
    reading.resolve();
    return permit.promise;
  } });
  await f.start();
  await f.begin();
  await f.call();
  const pending = f.finish();
  await reading.promise;
  const closed = f.close();
  permit.resolve(true);
  assert.deepEqual(await Promise.all([pending, closed]), ['hold', 'hold']);
  assert.equal(f.tools.length + f.sent.length, 0);
  assert.equal(f.terminals[0].verified, false);
  assert.deepEqual(f.terminals[0].backendTokens, { inputTokens: 5, outputTokens: 2 });
});
