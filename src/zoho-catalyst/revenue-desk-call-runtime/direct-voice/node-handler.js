'use strict';

const { check } = require('../sales-demo/ledger');
const { readBody } = require('./http-body');
const { reject } = require('./twilio');

const maximum = 112 * 1024;
const literalPath = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
const twilioSettings = 'x-twilio-webhooks-signature-settings';
const allowed = new Set(['content-type', 'content-length', 'x-twilio-signature', twilioSettings,
  'webhook-id', 'webhook-signature', 'webhook-timestamp', 'authorization', 'x-sylvara-signature']);
const forbidden = new Set(['content-encoding', 'content-transfer-encoding', 'content-range',
  'trailer', 'upgrade', 'expect', 'x-http-method-override']);
const statuses = new Set([200, 204, 400, 403, 404, 405, 503]);
const types = new Set(['application/json', 'application/xml; charset=utf-8']);

// Node's normalized header object can hide duplicate credentials and framing.
function headersFrom(raw) {
  check(Array.isArray(raw) && raw.length <= 256 && raw.length % 2 === 0);
  const headers = new Headers();
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    const value = raw[i + 1];
    check(/^[a-z0-9-]+$/.test(name) && !seen.has(name) && !forbidden.has(name)
      && typeof value === 'string' && /^[ -~]*$/.test(value));
    seen.add(name);
    if (name === 'transfer-encoding') check(/^chunked$/i.test(value));
    if (name === 'connection') check(/^(?:close|keep-alive)$/i.test(value));
    if (!allowed.has(name)) continue;
    check(value && value === value.trim()
      && (name === 'webhook-signature' || name === twilioSettings || !value.includes(',')));
    headers.set(name, value);
  }
  const length = headers.get('content-length');
  check(length === null || (!seen.has('transfer-encoding') && /^[1-9]\d{0,5}$/.test(length)
    && Number(length) <= maximum));
  check(!seen.has(twilioSettings) || seen.has('x-twilio-signature'));
  check([seen.has('authorization'), seen.has('x-sylvara-signature'), seen.has('x-twilio-signature'),
    seen.has('webhook-id') || seen.has('webhook-timestamp') || seen.has('webhook-signature')].filter(Boolean).length <= 1);
  return headers;
}

async function forward(req, origin, handle, signal) {
  check(typeof req.url === 'string' && origin.length + req.url.length <= 512
    && literalPath.test(req.url)
    && (req.originalUrl === undefined || req.originalUrl === req.url)
    && req.body === undefined && req.rawBody === undefined && !req.readableEncoding
    && !req.readableDidRead && !req.readableFlowing && !req.destroyed && !req.aborted);
  const headers = headersFrom(req.rawHeaders);
  const length = Number(headers.get('content-length'));
  let complete = false;
  // Invoke the worker before waiting for bytes. Its consent clock starts at
  // ingress and its own readBody applies the narrower provider limit.
  async function* bytes() {
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      check(chunk instanceof Uint8Array && chunk.byteLength > 0);
      size += chunk.byteLength;
      check(size <= (length || maximum));
      yield chunk;
    }
    check(req.complete === true && !req.aborted && !req.rawTrailers?.length
      && size > 0 && (!length || size === length));
    complete = true;
  }
  const request = new Request(origin + req.url, { method: 'POST', headers, signal,
    body: ReadableStream.from(bytes()), duplex: 'half' });
  const reply = await handle(request);
  try {
    signal.throwIfAborted();
    check(reply instanceof Response && statuses.has(reply.status) && (!reply.ok || complete));
    if (reply.status !== 200) return { status: reply.status };
    const type = reply.headers.get('content-type');
    check(types.has(type));
    return { status: 200, type, body: await readBody(reply, 65536, signal) };
  } finally {
    if (reply instanceof Response && reply.body && !reply.body.locked) reply.body.cancel().catch(() => {});
  }
}

// A failure before or outside the worker still needs a complete TwiML
// refusal. Only a fixed carrier listener supplies its exact initial path.
function rejectInbound(req, res, inboundPath) {
  if (!inboundPath || req.method !== 'POST' || req.url !== inboundPath
    || (req.originalUrl !== undefined && req.originalUrl !== inboundPath)) return false;
  res.statusCode = 200;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-type', 'application/xml; charset=utf-8');
  res.end(reject);
  return true;
}

/** Attach directly to the server's raw request before any parser or router.
 * Only the private composition supplies the canonical public origin. */
function createNodeHandler(options = {}) {
  if (options.enabled !== true) return undefined;
  const { origin, handle, timeoutMs = 10000, inboundPath } = options;
  check(typeof origin === 'string' && URL.canParse(origin) && typeof handle === 'function'
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  check(inboundPath === undefined || (typeof inboundPath === 'string' && literalPath.test(inboundPath)
    && origin.length + inboundPath.length <= 512));
  const url = new URL(origin);
  check(url.protocol === 'https:' && origin === url.origin && !url.port && url.hostname.length <= 253
    && url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));

  return async function serve(req, res) {
    const initial = req.method === 'POST' && req.url === inboundPath;
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    const close = () => { if (!req.complete || !req.readableEnded) abort(); };
    let disconnected = false;
    const disconnect = () => {
      disconnected = true;
      abort();
      if (!req.readableEnded) req.destroy();
    };
    const interrupted = new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 400 })));
    const timer = setTimeout(abort, timeoutMs);
    req.once('error', abort);
    req.once('aborted', abort);
    req.once('close', close);
    res.once('close', disconnect);
    res.once('error', disconnect);
    let result = { status: 400 };
    try {
      check(!res.destroyed && !res.headersSent && !res.writableEnded);
      if (req.method !== 'POST') result = { status: 405 };
      else result = await Promise.race([forward(req, origin, handle, signal), interrupted]);
    } catch { /* Never reflect provider details or application errors. */ }
    finally {
      clearTimeout(timer);
      abort();
      req.off('error', abort);
      req.off('aborted', abort);
      req.off('close', close);
      res.off('close', disconnect);
      res.off('error', disconnect);
    }
    if (disconnected || res.destroyed || res.writableEnded || res.headersSent) return;
    if (!req.readableEnded) {
      res.shouldKeepAlive = false;
      res.once('finish', () => req.destroy());
    }
    if (initial && result.status !== 200 && rejectInbound(req, res, inboundPath)) return;
    res.statusCode = result.status;
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (result.type) res.setHeader('content-type', result.type);
    res.end(result.body);
  };
}

module.exports = { createNodeHandler, rejectInbound };
