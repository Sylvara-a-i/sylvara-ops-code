'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { authenticateAliasEvent } = require('./alias-event');
const verifyAliasEvent = input => authenticateAliasEvent(input)(input);

const secret = Buffer.alloc(32, 0x41);
const from = 'sender@example.invalid';
const to = 'demo-qa@example.invalid';
const operationKey = 'demo_' + 'a'.repeat(64);
const claimed = Date.UTC(2026, 0, 1);
const receivedTime = claimed + 1200;
const subject = 'Demo internal QA request ' + operationKey;
const event = { fromAddress: from, toAddress: to, subject, receivedTime };
const context = { secret, from, to, claimed, operationKey, expiresAt: claimed + 90000, now: claimed + 1500 };
const headers = ['Content-Type', 'application/json; charset=UTF-8'];

function signed(raw = JSON.stringify(event), key = secret) {
  const body = Buffer.from(raw);
  const signature = createHmac('sha256', key).update(body).digest('base64');
  return { ...context, raw: body, secret: key, rawHeaders: [...headers, 'X-Hook-Signature', signature] };
}

function input(overrides) {
  return signed(JSON.stringify({ ...event, ...overrides }));
}

function rejects(candidate) {
  assert.throws(() => verifyAliasEvent(candidate), { message: 'Alias event rejected.' });
}

test('a signed limited event yields only the observed receipt time', () => {
  for (const candidate of [
    signed(), signed(JSON.stringify(event, null, 2), Buffer.alloc(256, 0x42)),
    input({ sentDateInGMT: claimed, toAddress: '"Demo Team"<' + to + '>' }),
    input({ fromAddress: '"QA Sender" <' + from + '>', sentDateInGMT: receivedTime }),
  ]) {
    const result = verifyAliasEvent(candidate);
    assert.deepEqual(result, { observedAt: receivedTime });
    assert.ok(Object.isFrozen(result));
  }
  const message = signed();
  const pair = ['x-hook-signature', message.rawHeaders.at(-1)];
  for (const extra of [[], ['Content-Length', String(message.raw.length)], ['Transfer-Encoding', 'chunked']]) {
    assert.deepEqual(verifyAliasEvent({ ...message, rawHeaders: [...pair, ...extra] }), { observedAt: receivedTime });
  }
});

test('verifies the original bytes before parsing and never trusts a bootstrap request', t => {
  const message = signed();
  const { rawHeaders, raw } = message;
  const signature = rawHeaders.at(-1);
  const parse = t.mock.method(JSON, 'parse');
  for (const candidate of [
    { raw: Buffer.concat([raw, Buffer.from('\n')]) },
    { raw: Buffer.from(JSON.stringify({ ...event, receivedTime: receivedTime + 1 })) },
    { rawHeaders: [...rawHeaders, 'x-HOOK-secret', 'ignored'] },
    { rawHeaders: ['X-Hook-Secret', 'ignored'] },
    { rawHeaders: [...rawHeaders, 'x-hook-signature', signature] },
    { rawHeaders: [...rawHeaders, 'X-Hook-Signature', ''] },
    { rawHeaders: ['X-Hook-Signature', signature + ', ' + signature] },
    { secret: Buffer.alloc(32, 0x42) },
    { secret: secret.toString() },
  ]) rejects({ ...message, ...candidate });
  assert.equal(parse.mock.callCount(), 0);
});

test('rejects non-canonical signatures, malformed headers, and ambiguous body encodings', () => {
  const message = signed();
  const signature = message.rawHeaders.at(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const altered = signature.slice(0, -2) + alphabet[alphabet.indexOf(signature.at(-2)) + 1] + '=';
  assert.deepEqual(Buffer.from(altered, 'base64'), Buffer.from(signature, 'base64'));
  for (const value of [undefined, null, [signature], altered, signature + ' ', signature.slice(0, -1),
    Buffer.from(signature, 'base64').toString('base64url'), signature + '\n', 'x'.repeat(44)]) {
    rejects({ ...message, rawHeaders: ['x-hook-signature', value] });
  }
  for (const extra of [
    ['Content-Type', 'application/json'], ['content-encoding', 'gzip'], ['Content-Length', '1'],
    ['Transfer-Encoding', 'chunked', 'Content-Length', String(message.raw.length)],
    ['Transfer-Encoding', 'gzip'], ['X-Header', 'bad\r\nvalue'], ['X-header ', 'invalid'], ['missing-value'],
  ]) rejects({ ...message, rawHeaders: [...message.rawHeaders, ...extra] });
  for (const rawHeaders of [null, {}, [], ['x-hook-signature', signature, 'content-type', 'application/json;charset=utf-16'],
    ['x-hook-signature', signature, 'content-type', 'text/plain']]) rejects({ ...message, rawHeaders });
});

test('requires bounded raw bytes and keys and strict UTF-8 JSON without duplicate fields', () => {
  const text = JSON.stringify(event);
  assert.deepEqual(verifyAliasEvent(signed(text.padEnd(8192))), { observedAt: receivedTime });
  for (const raw of [text, new Uint8Array(signed().raw), null]) rejects({ ...signed(), raw });
  for (const length of [0, 31, 257]) rejects(signed(text, Buffer.alloc(length, 0x42)));
  for (const raw of [
    '', text.padEnd(8193), '\ufeff' + text, Buffer.concat([Buffer.from([0xff]), Buffer.from(text)]),
    'null', '[]', '{}', text + text, text.slice(0, -1), '{"subject":"ignored",' + text.slice(1),
    '{"sub\\u006aect":"ignored",' + text.slice(1), '{"receivedTime":0,' + text.slice(1),
    '{"sentDateInGMT":' + claimed + ',"sentDateInGMT":' + claimed + ',' + text.slice(1),
  ]) rejects(signed(raw));
});

test('rejects full messages, unknown fields, missing fields and incorrect operation bindings', () => {
  for (const key of Object.keys(event)) rejects(input({ [key]: undefined }));
  for (const key of ['summary', 'messageId', 'from', 'to', 'html', 'ccAddress', '__proto__', 'secret']) {
    rejects(input({ [key]: '' }));
  }
  for (const value of [null, [subject], subject + '\n', 'Re: ' + subject, subject.toLowerCase(), 'Demo internal QA request ']) {
    rejects(input({ subject: value }));
  }
  rejects({ ...signed(), operationKey: 'demo_' + 'b'.repeat(64) });
  for (const value of [operationKey.toUpperCase(), operationKey + 'a', operationKey.slice(1), 'invalid']) {
    rejects({ ...input({ subject: 'Demo internal QA request ' + value }), operationKey: value });
  }
});

test('requires exact single mailboxes and rejects lists, deceptive displays and swapped aliases', () => {
  rejects(input({ fromAddress: to, toAddress: from }));
  rejects({ ...input({ fromAddress: to }), from: to });
  for (const [field, expected, key] of [['fromAddress', from, 'from'], ['toAddress', to, 'to']]) {
    for (const value of [
      null, [expected], expected.toUpperCase(), expected + '.extra', ' ' + expected, expected + ',other@example.invalid',
      '"' + expected + '"<other@example.invalid>', '"Other@example.invalid"<' + expected + '>',
      '"Wrong, Name"<' + expected + '>', '"Name"<' + expected + '><other@example.invalid>',
      '"Hidden\u202eName"<' + expected + '>', 'Name <' + expected + '>', 'Name&lt;' + expected + '&gt;',
    ]) rejects(input({ [field]: value }));
    for (const value of ['a;b@example.invalid', 'a,b@example.invalid', '.a@example.invalid', 'a@invalid',
      'a..b@example.invalid', 'a@-example.invalid', 'a'.repeat(65) + '@example.invalid']) {
      rejects({ ...input({ [field]: value }), [key]: value });
    }
  }
});

test('binds fresh integral millisecond times to the claim and the active visit', () => {
  assert.deepEqual(verifyAliasEvent({ ...input({ receivedTime: claimed }), now: claimed }), { observedAt: claimed });
  assert.deepEqual(verifyAliasEvent({ ...signed(), now: claimed + 60000 }), { observedAt: receivedTime });
  for (const change of [
    { now: claimed + 60001 }, { claimed: 0 }, { claimed: receivedTime + 1 }, { now: receivedTime - 1 },
    { expiresAt: context.now }, { expiresAt: context.now - 1 }, { expiresAt: Infinity },
    { now: String(context.now) }, { claimed: claimed + 0.5 },
  ]) rejects({ ...signed(), ...change });
  for (const key of ['receivedTime', 'sentDateInGMT']) {
    for (const value of [true, null, [receivedTime], String(receivedTime), claimed - 1, context.now + 1,
      Math.floor(claimed / 1000), receivedTime - 0.5]) rejects(input({ [key]: value }));
    const text = JSON.stringify({ ...event, [key]: receivedTime });
    for (const suffix of ['.0', 'e0', '.00001']) {
      rejects(signed(text.replace('"' + key + '":' + receivedTime, '"' + key + '":' + receivedTime + suffix)));
    }
  }
  rejects(input({ sentDateInGMT: receivedTime + 1 }));
});
