'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const test = require('node:test');
const { createTelnyxWire } = require('./telnyx-wire');

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const portalKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
const time = Date.parse('2026-01-01T12:00:00.000Z');
const config = { now: () => time, publicKey: portalKey, assistantId: 'assistant-fixture',
  assistantVersionId: 'revision-1', noticeMediaName: 'notice-v1.wav' };
const start = { assistant_id: config.assistantId, assistant_version_id: config.assistantVersionId,
  dynamic_variables: { company_name: 'Example & Sons', services: 'Drains, Fixtures',
    business_hours: 'Mon-Fri 8-5 CT', service_area: '00010, 00011', trade: 'plumbing', visit_ref: 'a'.repeat(64) } };

function envelope(type = 'call.initiated', fields = {}) {
  return { data: { record_type: 'event', id: randomUUID(), event_type: type,
    occurred_at: '2026-01-01T11:59:59.123456Z', payload: { call_leg_id: 'leg-a',
      call_session_id: 'session-a', call_control_id: 'v3:synthetic', connection_id: 'connection-a', ...fields } } };
}

function signed(value, seconds = time / 1000) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value, null, 2));
  const input = Buffer.concat([Buffer.from(seconds + '|'), body]);
  const headers = new Headers({ 'Telnyx-Timestamp': String(seconds),
    'Telnyx-Signature-Ed25519': sign(null, input, privateKey).toString('base64') });
  return { body, headers };
}

function fixture(extra = {}) {
  const requests = [];
  const wire = createTelnyxWire({ ...config, async request(input) {
    requests.push(input);
    return { status: 200, body: { data: { result: 'ok', conversation_id: 'conversation-a', ignored: 'private' } } };
  }, ...extra });
  const trigger = (type, fields) => wire.verify(signed(envelope(type, fields)));
  const triggers = {
    answer: trigger('call.initiated', { direction: 'incoming' }),
    playback_start: trigger('call.answered'),
    gather: trigger('call.playback.ended', { status: 'completed', media_name: config.noticeMediaName, overlay: false }),
    ai_assistant_start: trigger('call.gather.ended', { status: 'valid', gather_id: randomUUID(), digits: '1' }),
    hangup: trigger('call.conversation.ended', { conversation_id: 'conversation-a' }),
  };
  return { ...wire, requests, triggers, trigger };
}

test('only allowlisted immutable fields survive the signed callback, even with a conversation history', () => {
  const { verify } = fixture();
  const source = envelope('call.conversation.ended', { assistant_id: config.assistantId,
    conversation_id: 'conversation-a', messages: [{ content: 'mock: "private" 🛠' }], recording_url: 'discard' });
  const event = verify(signed(source));
  assert.deepEqual(event, { id: source.data.id, type: 'call.conversation.ended', at: time - 877,
    sessionId: 'session-a', legId: 'leg-a', controlId: 'v3:synthetic', payload: {
      connection_id: 'connection-a', assistant_id: config.assistantId, conversation_id: 'conversation-a' } });
  assert.throws(() => { event.controlId = 'different'; }, TypeError);
  assert.throws(() => { event.payload.connection_id = 'different'; }, TypeError);
  // Later redelivery is authenticated again. The durable owner handles duplicates.
  assert.deepEqual(fixture({ publicKey }).verify(signed(source)), event);
});

test('reject altered bytes, other signing keys, conflicting headers and expired signatures', () => {
  const { verify } = fixture();
  const source = envelope();
  const valid = signed(source);
  const reject = input => assert.throws(() => verify(input), { message: 'Telnyx event rejected.' });
  reject({ ...valid, body: Buffer.from(JSON.stringify(source)) });
  reject({ ...valid, body: valid.body.toString() });
  reject({ ...valid, headers: new Headers() });
  reject(signed(source, time / 1000 - 301));
  reject(signed(source, time / 1000 + 301));
  for (const name of ['telnyx-timestamp', 'telnyx-signature-ed25519']) {
    const duplicate = signed(source);
    duplicate.headers.append(name, duplicate.headers.get(name));
    reject(duplicate);
  }
  const foreign = createTelnyxWire({ ...config, request() {}, publicKey: generateKeyPairSync('ed25519').publicKey });
  assert.throws(() => foreign.verify(valid));
});

test('signed malformed JSON, duplicate names, invalid UTF-8, timestamps and control paths fail closed', () => {
  const { verify } = fixture();
  const valid = JSON.stringify(envelope());
  const invalid = [Buffer.from('{"private fixture":'), Buffer.from(valid.replace('"id":', '"\\u0069d":1,"id":')),
    Buffer.concat([Buffer.from(valid.slice(0, -1) + ',"extra":"'), Buffer.from([255]), Buffer.from('"}')]),
    Buffer.alloc(256 * 1024 + 1), envelope('call.unrecognized'),
    envelope('call.initiated', { call_control_id: '../different' }),
    envelope('call.playback.ended', { overlay: 'false' }),
    envelope('call.gather.ended', { digits: ['1'] }), envelope('call.hangup', { call_session_id: null })];
  for (const occurred_at of ['2025-02-30T12:00:00Z', '2026-01-01T12:00:00.001Z', 'yesterday']) {
    invalid.push({ data: { ...envelope().data, occurred_at } });
  }
  for (const item of invalid) {
    assert.throws(() => verify(signed(item)), { message: 'Telnyx event rejected.' });
  }
});

test('a second playback source preserves the signed leg for hangup but cannot authorize keypad input', async () => {
  const { trigger, command, requests } = fixture();
  const fields = { media_name: config.noticeMediaName, status: 'completed', overlay: false };
  for (const type of ['call.playback.started', 'call.playback.ended']) {
    for (const media_url of ['https://example.invalid/other.wav', '', false, ['other']]) {
      const event = trigger(type, { ...fields, media_url });
      assert.equal(event.legId, 'leg-a');
      assert.equal(Object.hasOwn(event.payload, 'media_url'), false);
      assert.equal(Object.hasOwn(event.payload, 'media_name'), false);
      await assert.rejects(command(event, 'gather', randomUUID(), { gather_id: randomUUID() }));
    }
    assert.equal(trigger(type, fields).payload.media_name, config.noticeMediaName);
    assert.equal(trigger(type, { ...fields, media_url: null }).payload.media_name, config.noticeMediaName);
  }
  assert.equal(requests.length, 0);
});

test('project native lifecycle evidence without inferring a missing gather ID, digit or assistant ID', () => {
  const { verify } = fixture();
  const fields = {
    'call.initiated': { direction: 'incoming', from: '+12025550101', to: '+12025550102', state: 'parked' },
    'call.answered': { client_state: 'YWJj' },
    'call.playback.started': {},
    'call.playback.ended': { media_name: config.noticeMediaName, overlay: false, status: 'completed' },
    'call.dtmf.received': { digit: '#' },
    'call.gather.ended': { status: 'valid', digits: '11', gather_id: randomUUID() },
    'call.conversation.created': { conversation_id: 'conversation-a' },
    'call.conversation.start_failed': { reason: 'service_error' },
    'call.hangup': { hangup_cause: 'call_rejected', hangup_source: 'caller', sip_hangup_cause: '603' },
  };
  for (const [type, payload] of Object.entries(fields)) {
    assert.deepEqual(verify(signed(envelope(type, payload))).payload, { connection_id: 'connection-a', ...payload });
  }
  const incomplete = verify(signed(envelope('call.gather.ended', { status: 'timeout' })));
  assert.deepEqual(incomplete.payload, { connection_id: 'connection-a', status: 'timeout' });
});

test('exact managed commands answer without AI, play once, expose repeated digits and start the pinned assistant', async () => {
  const { command, triggers, requests } = fixture();
  const signal = new AbortController().signal;
  const gather_id = triggers.ai_assistant_start.payload.gather_id;
  const actions = [
    ['answer', {}, {}],
    ['playback_start', { client_state: 'YWJj' }, { client_state: 'YWJj', media_name: config.noticeMediaName,
      target_legs: 'self', loop: 1, overlay: false }],
    ['gather', { gather_id }, { gather_id, minimum_digits: 1, maximum_digits: 2, valid_digits: '0123456789#*',
      terminating_digit: '', initial_timeout_millis: 5000, inter_digit_timeout_millis: 1000, timeout_millis: 6000 }],
    ['ai_assistant_start', start, { assistant: { id: config.assistantId, dynamic_variables: start.dynamic_variables },
      send_message_history_updates: false }],
    ['hangup', {}, {}],
  ];
  for (const [action, params, expected] of actions) {
    const command_id = randomUUID();
    const result = await command(triggers[action], action, command_id, { ...params, signal });
    assert.deepEqual(requests.shift(), { method: 'POST', path: '/v2/calls/v3%3Asynthetic/actions/' + action,
      body: { command_id, ...expected }, signal });
    assert.deepEqual(result, action === 'ai_assistant_start'
      ? { result: 'ok', conversation_id: 'conversation-a' } : { result: 'ok' });
  }
  assert.equal(requests.length, 0);
});

test('invalid configuration, forged events, overrides, unpinned assistant and bad bindings make no requests', async () => {
  for (const extra of [{ publicKey: privateKey }, { publicKey: 'invalid' }, { assistantVersionId: '' },
    { noticeMediaName: 'https://invalid.example/' }, { request: null }, { baseURL: 'https://invalid.example/' }]) {
    assert.throws(() => fixture(extra));
  }
  const { command, triggers, requests, trigger } = fixture();
  for (const foreign of [{ ...triggers.answer }, fixture().triggers.answer]) {
    await assert.rejects(command(foreign, 'answer', randomUUID()));
  }
  const reject = (action, params, event = triggers[action]) =>
    assert.rejects(command(event, action, randomUUID(), params));
  await reject('transfer', {}, triggers.answer);
  await reject('answer', { assistant: { id: config.assistantId } });
  await reject('answer', { client_state: 'invalid!' });
  await reject('answer', { signal: AbortSignal.abort() });
  await reject('playback_start', { media_name: 'other' });
  await reject('gather', { gather_id: 'a'.repeat(41) });
  await reject('gather', { gather_id: randomUUID(), terminating_digit: '#' });
  await reject('gather', { gather_id: randomUUID() }, triggers.playback_start);
  await reject('ai_assistant_start', start, triggers.answer);
  for (const digits of ['11', '1#', '2', '']) {
    await reject('ai_assistant_start', start,
      trigger('call.gather.ended', { status: 'valid', digits, gather_id: randomUUID() }));
  }
  await reject('ai_assistant_start', { ...start, assistant_id: 'other' });
  await reject('ai_assistant_start', { ...start, assistant_version_id: 'other' });
  for (const patch of [{ instructions: 'override' }, { visit_ref: 'wrong' }, { services: ['Drains'] },
    { company_name: 'Example\nLine' }, { trade: 'unknown' }, { service_area: 'invalid' }]) {
    await reject('ai_assistant_start', { ...start, dynamic_variables: { ...start.dynamic_variables, ...patch } });
  }
  assert.equal(requests.length, 0);
});

test('missing acknowledgments, late cancellation and provider errors are private and never retried', async () => {
  for (const response of [undefined, { status: 200, body: { data: { result: 'ok' } } },
    { status: 429, body: { data: { result: 'ok', conversation_id: 'conversation-a' } } }, 'abort', 'throw']) {
    const cancel = new AbortController();
    let attempts = 0;
    const { command, triggers } = fixture({ async request() {
      attempts++;
      if (response === 'throw') throw new Error('private provider details');
      if (response === 'abort') {
        cancel.abort();
        return { status: 200, body: { data: { result: 'ok', conversation_id: 'conversation-a' } } };
      }
      return response;
    } });
    await assert.rejects(command(triggers.ai_assistant_start, 'ai_assistant_start', randomUUID(),
      { ...start, signal: cancel.signal }), { message: 'Telnyx command outcome unknown.' });
    assert.equal(attempts, 1);
  }
});
