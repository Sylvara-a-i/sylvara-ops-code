'use strict';

const https = require('node:https');
const { types } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { check } = require('./ledger');
const { callAction } = require('./telnyx-route');
const { parseTelnyxJson } = require('./telnyx-wire');

function fields(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name => {
      const own = Object.getOwnPropertyDescriptor(value, name);
      return own?.enumerable && Object.hasOwn(own, 'value');
    }));
}

// The private Connection must supply the entire bearer header. Never forward
// extra headers, query parameters or a raw API key from a different service.
function bearer(result) {
  fields(result, ['headers', 'parameters']);
  fields(result.parameters, []);
  check(result.headers && !types.isProxy(result.headers));
  const [key] = Reflect.ownKeys(result.headers);
  check(typeof key === 'string' && key.toLowerCase() === 'authorization');
  fields(result.headers, [key]);
  const value = result.headers[key];
  check(typeof value === 'string' && /^Bearer [A-Za-z0-9._~+\/-]{16,4096}={0,2}$/.test(value));
  return value;
}

async function readReply(response, signal, action) {
  const close = () => response.destroy();
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const media = response.headersDistinct?.['content-type'];
    check(response.statusCode === 200 && media?.length === 1
      && /^application\/json(?:\s*;|$)/i.test(media[0]));
    let length = 0;
    const chunks = [];
    for await (const chunk of response) {
      signal.throwIfAborted();
      length += chunk.length;
      check(Buffer.isBuffer(chunk) && length <= 16384);
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    check(response.complete === true);
    const reply = parseTelnyxJson(Buffer.concat(chunks));
    check(reply?.data?.result === 'ok' && reply.error == null
      && (reply.errors == null || (Array.isArray(reply.errors) && !reply.errors.length)));
    const data = { result: 'ok' };
    if (action === 'ai_assistant_start') {
      const id = reply.data.conversation_id;
      check(typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
      data.conversation_id = id;
    }
    return { status: 200, body: { data } };
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

// No SDK POST, redirect policy, pooled socket or automatic retry. The original
// command claim stays consumed even if the provider reply is absent or invalid.
function postOnce(path, body, authorization, signal, action) {
  return new Promise((resolve, reject) => {
    const req = https.request('https://api.telnyx.com' + path, {
      method: 'POST', agent: false, signal, headers: {
        Authorization: authorization, Accept: 'application/json', 'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
    }, response => resolve(readReply(response, signal, action)));
    req.once('error', reject);
    req.end(body);
  });
}

// Only the voice host binds this private transport. The signed wire builds the
// action-specific JSON. Bind those bytes before looking up the credential.
function bindVoiceCommands(commands, now, keySecret) {
  const { app, connectionId, expiresAt, accountRef, grantDigest } = commands;
  const { config, credential, connections } = app;
  const attempted = new Set();
  let last = 0;
  function current() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < expiresAt
      && commands.app === app && commands.connectionId === connectionId && commands.expiresAt === expiresAt
      && commands.accountRef === accountRef && commands.grantDigest === grantDigest
      && app.config === config && Object.isFrozen(config) && config.environment?.toLowerCase() === 'development'
      && app.connections === connections && typeof connections === 'function'
      && app.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
    last = at;
    return at;
  }
  current();
  return async function send(packet, verifyClaim) {
    try {
      const { method, path, body, signal } = packet;
      const action = callAction(path);
      const id = body.command_id;
      check(method === 'POST' && signal instanceof AbortSignal && !signal.aborted
        && typeof verifyClaim === 'function' && typeof id === 'string'
        && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
        && !attempted.has(id));
      attempted.add(id);
      const bytes = Buffer.from(JSON.stringify(body));
      check(bytes.length <= 8192);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(expiresAt - current(), 5000))]);
      const authorization = bearer(await app.connections().getConnectionCredentials(connectionId));
      deadline.throwIfAborted();
      current();
      // Reusing a connection name after rotation must not redirect an
      // outstanding permit to another key. Never learn the pin on first use.
      check(grantDigest === keyedDigest(keySecret, 'development-voice-grant-v1',
        [config.projectId, accountRef, connectionId, expiresAt, authorization]));
      await verifyClaim();
      current();
      deadline.throwIfAborted();
      const reply = await postOnce(path, bytes, authorization, deadline, action);
      deadline.throwIfAborted();
      current();
      return reply;
    } catch {
      throw new Error('Voice command outcome unavailable.');
    }
  };
}

module.exports = { bindVoiceCommands };
