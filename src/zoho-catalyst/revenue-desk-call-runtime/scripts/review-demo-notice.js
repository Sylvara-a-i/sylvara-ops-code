'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { bounded } = require('../launch-catch-handoff');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { parseTelnyxJson } = require('../sales-demo/telnyx-wire');

const MAX_NOTICE = 8 * 1024 * 1024;
const MAX_METADATA = 32 * 1024;

// The named media endpoint can replace bytes or change expiry. Never
// authorize a download from a provider-supplied URL or retain caller audio.
async function read(client, url, media, signal, end, active) {
  const binary = media !== null;
  const accept = binary ? 'application/octet-stream' : 'application/json';
  const limit = binary ? media.byteLength : MAX_METADATA;
  active();
  const response = await client.fetch(url, { method: 'GET', redirect: 'error', cache: 'no-store',
    headers: { accept, 'accept-encoding': 'identity' }, signal, end });
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    active();
    const headers = response.headers;
    const mime = headers.get('content-type')?.toLowerCase();
    const length = headers.get('content-length');
    check(response.status === 200 && response.redirected === false && response.url === url
      && !headers.has('content-range') && [null, 'identity'].includes(headers.get('content-encoding'))
      && (length === null || (/^[1-9]\d{0,7}$/.test(length) && Number(length) <= limit))
      && (binary ? mime === accept || mime === media.contentType : /^application\/json(?:\s*;\s*charset=utf-8)?$/.test(mime)));
    const hash = binary && createHash('sha256');
    const metadata = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      active();
      if (done) break;
      check(value instanceof Uint8Array && value.byteLength > 0);
      size += value.byteLength;
      check(size <= limit);
      if (binary) hash.update(value);
      else metadata.push(Buffer.from(value));
    }
    check(size > 0 && (length === null || Number(length) === size));
    if (binary) {
      check(size === limit && hash.digest('hex') === media.sha256);
      return;
    }
    const responseBody = parseTelnyxJson(Buffer.concat(metadata));
    exact(responseBody, ['data']);
    return responseBody.data;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

// Operator-only preflight. The host supplies a reviewed release and a
// separately authorized GET-only client. This never starts a phone action.
async function verifyNotice(settings, candidate, media, unchanged) {
  const { connection, expected, now, timeoutMs } = settings;
  const { accountRef, connectionId, fetch, expiresAt } = connection;
  identifier(accountRef, 'account reference');
  identifier(expected.noticeVersion, 'notice');
  unixMillis(candidate.observedAt, 'observation');
  exact(expected, ['accountRef', 'connectionId', 'noticeVersion', 'noticeMediaName',
    'contentType', 'updatedAt', 'sha256', 'byteLength']);
  check(typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 10000
    && typeof fetch === 'function' && fetch !== globalThis.fetch
    && typeof connectionId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(connectionId)
    && expected.accountRef === accountRef && accountRef === candidate.accountRef
    && expected.connectionId === connectionId && expected.noticeVersion === candidate.noticeVersion
    && expected.noticeMediaName === candidate.noticeMediaName && media.media_name === expected.noticeMediaName
    && typeof media.media_name === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(media.media_name)
    && expected.contentType === media.content_type && ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3'].includes(expected.contentType)
    && expected.updatedAt === media.updated_at && typeof expected.sha256 === 'string'
    && /^[a-f0-9]{64}$/.test(expected.sha256) && Number.isSafeInteger(expected.byteLength)
    && expected.byteLength > 0 && expected.byteLength <= MAX_NOTICE
    && [candidate.expiresAt, expiresAt].every(Number.isSafeInteger)
    && candidate.expiresAt - candidate.observedAt <= 900000);
  const controller = new AbortController();
  const { signal } = controller;
  const url = 'https://api.telnyx.com/v2/media/' + media.media_name;
  const end = performance.now() + timeoutMs;
  let last = candidate.observedAt;
  function active() {
    signal.throwIfAborted();
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < candidate.expiresAt && at < expiresAt && performance.now() < end
      && settings.connection === connection && settings.now === now && settings.timeoutMs === timeoutMs
      && connection.accountRef === accountRef && connection.connectionId === connectionId
      && connection.fetch === fetch && connection.expiresAt === expiresAt && connection.enabled === true
      && connection.environment === 'Development' && connection.readOnly === true && connection.retries === 0);
    last = at;
  }
  const approved = structuredClone(expected);
  async function observe() {
    check(unchanged() && isDeepStrictEqual(settings.expected, approved));
    for (const binary of [false, true, false]) {
      const result = await read(connection, binary ? url + '/download' : url, binary ? approved : null, signal, end, active);
      active();
      check(isDeepStrictEqual(settings.expected, approved) && unchanged());
      if (!binary) check(isDeepStrictEqual(result, media));
    }
    active();
    return approved.sha256;
  }
  try { return await bounded(observe, timeoutMs); }
  finally { controller.abort(); }
}

module.exports = { verifyNotice };
