'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { bindVoiceCommands } = require('./development-voice-commands');

const held = { message: 'Voice command outcome unavailable.' };
const credentials = () => ({ headers: { Authorization: 'Bearer ' + 'synthetic'.repeat(3) }, parameters: {} });

function fixture(t) {
  const state = { at: 1000, sent: [], checks: 0, lookups: 0, credentials,
    answer: '{"data":{"result":"ok","other":"private"}}' };
  const app = {
    config: Object.freeze({ environment: 'Development', projectId: '101' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    connections: () => ({ getConnectionCredentials(link) {
      assert.equal(link, 'command_fixture');
      state.lookups++;
      return state.credentials();
    } }),
  };
  const secret = 'synthetic'.repeat(4);
  const commands = { app, connectionId: 'command_fixture', expiresAt: 3000, accountRef: 'fixture',
    grantDigest: keyedDigest(secret, 'development-voice-grant-v1',
      ['101', 'fixture', 'command_fixture', 3000, credentials().headers.Authorization]) };
  const post = bindVoiceCommands(commands, () => state.at, secret);
  const controller = new AbortController();
  const packet = { method: 'POST', path: '/v2/calls/v3%3Asynthetic/actions/answer',
    signal: controller.signal, body: { command_id: randomUUID() } };
  const send = () => post(packet, async () => {
    state.checks++;
    await state.beforePost?.();
  });
  t.mock.method(https, 'request', (target, options, receive) => {
    const req = new EventEmitter();
    req.end = bytes => {
      state.sent.push({ target, options, bytes });
      if (state.lost) return req.emit('error', new Error('private transport detail'));
      const chunks = [Buffer.from(state.answer.slice(0, 4)), Buffer.from(state.answer.slice(4))];
      state.reply = Object.assign(Readable.from(chunks), {
        statusCode: state.status ?? 200, complete: !state.partial,
        headersDistinct: { 'content-type': state.types ?? ['application/json; charset=utf-8'] },
      });
      receive(state.reply);
      state.afterPost?.();
    };
    return req;
  });
  return { state, commands, app, packet, send, controller };
}

test('a stalled command may neither dispatch late nor retry a late reply', async t => {
  for (const stage of ['lookup', 'claim', 'response']) {
    await t.test(stage, async child => {
      const { state, send } = fixture(child);
      let elapsed = 0;
      child.mock.method(performance, 'now', () => elapsed);
      state.credentials = () => { elapsed = stage === 'lookup' ? 2000 : 1400; return credentials(); };
      state.beforePost = () => { if (stage === 'claim') elapsed += 600; };
      state.afterPost = () => { elapsed += 600; };
      await assert.rejects(send(), held);
      await assert.rejects(send(), held);
      assert.equal(state.lookups, 1);
      assert.equal(state.checks, stage === 'lookup' ? 0 : 1);
      assert.equal(state.sent.length, stage === 'response' ? 1 : 0);
    });
  }
});

test('one approved voice request binds the pre-lookup bytes and omits unrelated response details', async t => {
  const { state, packet, send } = fixture(t);
  const expected = Buffer.from(JSON.stringify(packet.body));
  state.beforePost = () => { packet.path = '/other'; packet.body.command_id = randomUUID(); };
  assert.deepEqual(await send(), { status: 200, body: { data: { result: 'ok' } } });
  const [{ target, options, bytes }] = state.sent;
  assert.equal(target, 'https://api.telnyx.com/v2/calls/v3%3Asynthetic/actions/answer');
  assert.equal(options.method, 'POST');
  assert.equal(options.agent, false);
  assert.deepEqual(options.headers, { Authorization: credentials().headers.Authorization,
    'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': expected.length });
  assert.deepEqual(bytes, expected);
  assert.equal(state.lookups, 1);
  assert.equal(state.checks, 1);
  assert.equal(state.reply.destroyed, true);
});

test('only the assistant start accepts and projects a valid conversation identity', async t => {
  const { state, packet, send } = fixture(t);
  packet.path = '/v2/calls/v3%3Asynthetic/actions/ai_assistant_start';
  await assert.rejects(send(), held);
  packet.body.command_id = randomUUID();
  state.answer = '{"data":{"result":"ok","conversation_id":"conversation-2","ignore":"private"}}';
  assert.deepEqual(await send(), { status: 200, body: { data: { result: 'ok', conversation_id: 'conversation-2' } } });
});

test('a single voice command cannot be repeated concurrently or after losing its reply', async t => {
  const { state, send } = fixture(t);
  const grant = Promise.withResolvers();
  state.credentials = () => grant.promise;
  state.lost = true;
  const first = send();
  await assert.rejects(send(), held);
  grant.resolve(credentials());
  await assert.rejects(first, held);
  await assert.rejects(send(), held);
  assert.equal(state.lookups, 1);
  assert.equal(state.sent.length, 1);
});

test('refuse other targets, response ambiguity and expired authority without a fallback connection', async t => {
  const cases = [
    ['wrong method', x => { x.packet.method = 'GET'; }],
    ['different path', x => { x.packet.path += '?extra=1'; }],
    ['wrong identity', x => { x.packet.body.command_id = 'unclaimed'; }],
    ['SDK failure', x => { x.state.credentials = () => { throw new Error('private'); }; }],
    ['rotated value', x => { x.state.credentials = () => ({
      headers: { Authorization: 'Bearer ' + 'changed'.repeat(4) }, parameters: {} }); }],
    ['another service', x => { x.state.credentials = () => ({ headers: { Authorization: 'other' }, parameters: {} }); }],
    ['query values', x => { x.state.credentials = () => ({ ...credentials(), parameters: { other: 'private' } }); }],
    ['extra header', x => { x.state.credentials = () => ({ ...credentials(),
      headers: { ...credentials().headers, other: 'private' } }); }],
    ['late lookup', x => { x.state.credentials = () => { x.controller.abort(); return credentials(); }; }],
    ['changed scope', x => { x.state.beforePost = () => { x.app.credential.strictScope = false; }; }],
    ['changed connection', x => { x.state.beforePost = () => { x.commands.connectionId = 'other'; }; }],
    ['moved project', x => { x.state.beforePost = () => { x.app.config = Object.freeze({ ...x.app.config }); }; }],
    ['revoked claim', x => { x.state.beforePost = () => { throw new Error('private'); }; }],
    ['expired', x => { x.state.beforePost = () => { x.state.at = 3000; }; }],
    ['clock moved back', x => { x.state.beforePost = () => { x.state.at--; }; }],
    ['cancelled', x => { x.state.beforePost = () => x.controller.abort(); }],
    ['redirect', x => { x.state.status = 307; }, 1],
    ['partial', x => { x.state.partial = true; }, 1],
    ['ambiguous type', x => { x.state.types = ['application/json', 'text/html']; }, 1],
    ['too long', x => { x.state.answer += ' '.repeat(16384); }, 1],
    ['duplicate result', x => { x.state.answer = '{"data":{"result":"failed","result":"ok"}}'; }, 1],
    ['provider failure', x => { x.state.answer = '{"errors":[{}],"data":{"result":"ok"}}'; }, 1],
    ['cancelled reply', x => { x.state.afterPost = () => x.controller.abort(); }, 1],
  ];
  for (const [name, change, count = 0] of cases) {
    await t.test(name, async child => {
      const x = fixture(child);
      change(x);
      await assert.rejects(x.send(), held);
      assert.equal(x.state.sent.length, count);
      if (count) {
        assert.equal(x.state.reply.destroyed, true);
        await assert.rejects(x.send(), held);
        assert.equal(x.state.sent.length, 1);
      }
    });
  }
});
