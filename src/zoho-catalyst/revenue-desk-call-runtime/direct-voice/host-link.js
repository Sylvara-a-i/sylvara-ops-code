'use strict';

const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');
const { HEX } = require('../sales-demo/visit-journal');
const { readBody } = require('./http-body');

const maximum = 112 * 1024;
const actions = new Set(['handoff', 'admission', 'accept', 'attach', 'ready', 'tool', 'reply', 'terminal', 'observe',
  'retire', 'stop']);
const statuses = new Set(['ok', 'held', 'pending', 'ended', 'active', 'done', 'stop']);
const live = new Map(Array.from(actions, action => [action, statuses]));
live.set('observe', new Set([...statuses, 'screened']));
live.set('handset', new Set(['ok', 'held']));
live.set('reviewReady', new Set(['ok', 'held']));
live.set('review', new Set(['ok', 'held']));
// The private operator uses a separate URL and credential. Even a correctly
// authenticated packet must belong to the listener's fixed role.
const visits = new Map([
  ['assignVisit', new Set(['prepared', 'verified', 'assignment_held'])],
  ['inspectVisit', new Set(['job_observed', 'job_unconfirmed'])],
  ['stopVisit', new Set(['restoration_pending', 'stop_unconfirmed'])],
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const json = message => /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(message.headers.get('content-type'));
const object = value => value && Object.getPrototypeOf(value) === Object.prototype;

// Catalyst interprets Authorization itself. Select the transport from the
// privately configured destination, never from a header supplied by a caller.
// Bind the exact bytes (including release, request ID and time) to one URL.
const signatureHeader = 'x-sylvara-signature';
function signedTarget(url) {
  const target = new URL(url);
  if (!target.hostname.endsWith('.development.catalystserverless.com')) return false;
  check(target.protocol === 'https:' && !target.port && url === target.origin + target.pathname
    && ['/server/demo_direct_link/visit', '/server/demo_direct_control/call'].includes(target.pathname));
  return true;
}

function authentication(url, credential, body) {
  if (!signedTarget(url)) return { Authorization: 'Bearer ' + credential };
  const tag = createHmac('sha256', Buffer.from(credential, 'hex'))
    .update('sylvara-control/1\nPOST\n' + url + '\n').update(body).digest('hex');
  return { [signatureHeader]: 'v1=' + tag };
}

// Both the pre-SDK guard and the dispatcher verify the original envelope.
function authenticLink(url, credential, headers, body) {
  if (typeof credential !== 'string' || !HEX.test(credential)
      || (signedTarget(url) && !Buffer.isBuffer(body))) return false;
  const [[name, value]] = Object.entries(authentication(url, credential, body));
  if (headers.has(name === signatureHeader ? 'authorization' : signatureHeader)) return false;
  const actual = headers.get(name);
  return typeof actual === 'string' && Buffer.byteLength(actual) === value.length
    && timingSafeEqual(Buffer.from(actual), Buffer.from(value));
}

// Provision one independent random service credential per approved release.
// The route is fixed by the two hosts. No envelope field can change it.
function link(options) {
  exact(options, ['url', 'release', 'credential', 'now', 'timeoutMs']);
  const { url, release, credential, now, timeoutMs } = options;
  check(typeof url === 'string' && url.length <= 512 && URL.canParse(url));
  const target = new URL(url);
  check(target.protocol === 'https:' && url === target.origin + target.pathname
    && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(target.pathname)
    && typeof release === 'string' && HEX.test(release)
    && typeof credential === 'string' && HEX.test(credential) && credential !== release
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);

  function clock() {
    const at = now();
    check(Number.isSafeInteger(at) && at > 0);
    return at;
  }

  async function within(external, operation) {
    check(external instanceof AbortSignal);
    const controller = new AbortController();
    const signal = AbortSignal.any([external, controller.signal]);
    const deadline = performance.now() + timeoutMs;
    function current() {
      signal.throwIfAborted();
      check(performance.now() < deadline);
    }
    try {
      return await bounded(async () => {
        current();
        const result = await operation(signal, current);
        current();
        return result;
      }, timeoutMs);
    } finally { controller.abort(); }
  }
  return { url, release, credential, clock, timeoutMs, within };
}

/** A timeout or lost reply never permits another command. */
function client(protocol, options, fetchImpl = globalThis.fetch) {
  const { url, release, credential, clock, within } = link(options);
  check(typeof fetchImpl === 'function');
  return async function send(action, payload, external) {
    try {
      check(arguments.length === 3 && protocol.has(action) && object(payload));
      return await within(external, async (signal, current) => {
        const requestId = randomUUID();
        const body = JSON.stringify({ version: 1, target: release, time: clock(), requestId, action, payload });
        check(Buffer.byteLength(body) <= maximum && isDeepStrictEqual(JSON.parse(body).payload, payload)
          && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
        current();
        const response = await fetchImpl(url, { method: 'POST', body, signal, redirect: 'error',
          cache: 'no-store', credentials: 'omit', headers: { ...authentication(url, credential, body),
            'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Encoding': 'identity' } });
        try {
          current();
          check(response.status === 200 && response.url === url && !response.redirected && json(response));
          const reply = parseUniqueJson(await readBody(response, 256, signal));
          exact(reply, ['version', 'requestId', 'status']);
          check(reply.version === 1 && reply.requestId === requestId && protocol.get(action).has(reply.status));
          return reply.status;
        } finally {
          if (response.body && !response.body.locked) await response.body.cancel();
        }
      });
    } catch { return 'held'; }
  };
}

/** Authentication is transport-only. The release-bound dispatcher checks the
 * typed event, original session and durable ownership of each effect. */
function receiver(protocol, options, dispatch) {
  const { url, release, credential, clock, timeoutMs, within } = link(options);
  check(typeof dispatch === 'function');
  const signed = signedTarget(url);
  const headers = { 'cache-control': 'no-store' };
  return async function handle(request) {
    try {
      check(request instanceof Request && request.method === 'POST' && request.url === url && json(request));
      check(request.headers.has(signed ? signatureHeader : 'authorization'));
      if (!signed) check(authenticLink(url, credential, request.headers));
      return await within(request.signal, async (signal, current) => {
        const rawBody = await readBody(request, maximum, signal);
        if (signed) check(authenticLink(url, credential, request.headers, rawBody));
        const packet = parseUniqueJson(rawBody);
        exact(packet, ['version', 'target', 'time', 'requestId', 'action', 'payload']);
        const { version, target, time, requestId, action, payload } = packet;
        check(version === 1 && target === release && typeof requestId === 'string' && uuid.test(requestId)
          && protocol.has(action) && object(payload) && Number.isSafeInteger(time) && time > 0
          && Math.abs(clock() - time) <= timeoutMs);
        current();
        const status = await dispatch(action, payload, signal);
        check(protocol.get(action).has(status));
        return Response.json({ version, requestId, status }, { headers });
      });
    } catch { return new Response(null, { status: 403, headers }); }
  };
}

module.exports = {
  authenticLink,
  createHostClient: (options, fetchImpl) => client(live, options, fetchImpl),
  createHostReceiver: (options, dispatch) => receiver(live, options, dispatch),
  createVisitSender: (options, fetchImpl) => client(visits, options, fetchImpl),
  createVisitReceiver: (options, dispatch) => receiver(visits, options, dispatch),
};
