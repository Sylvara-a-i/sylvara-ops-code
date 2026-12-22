'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createOperatorClient } = require('./operator-link');

// Exercise raw Node listeners in memory. Deliver bytes only after the host
// has observed ingress, with no parser, framework, socket or trusted Host.
async function post(listener, { url, rawBody, headers }, afterIngress) {
  const req = Object.assign(new PassThrough(), { url: new URL(url).pathname, method: 'POST', complete: true,
    rawHeaders: [...new Headers(headers)].flat().concat(['Content-Length', String(rawBody.length),
      'Host', 'unrelated.invalid', 'X-Forwarded-Host', 'other.invalid']) });
  const res = Object.assign(new EventEmitter(), { headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    end(body) { this.body = body; this.emit('finish'); } });
  const done = listener(req, res);
  afterIngress?.();
  req.write(rawBody.subarray(0, 3));
  req.end(rawBody.subarray(3));
  await done;
  assert.equal(res.headers['cache-control'], 'no-store');
  return new Response(res.body, { status: res.statusCode, headers: res.headers });
}

function relay(listener) {
  return async request => post(listener, { url: request.url, headers: request.headers,
    rawBody: Buffer.from(await request.arrayBuffer()) });
}

function operatorClient(listener, target, now, timeoutMs) {
  return createOperatorClient({ enabled: true, resolve: () => target, now, timeoutMs },
    { offline: true, async fetchImpl(url, init) {
      const response = await post(listener, { url, headers: init.headers, rawBody: Buffer.from(init.body) });
      return Object.defineProperty(response, 'url', { value: url });
    } });
}

module.exports = { post, relay, operatorClient };
