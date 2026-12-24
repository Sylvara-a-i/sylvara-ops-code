'use strict';

const { check } = require('../sales-demo/ledger');
const { readBody } = require('./http-body');
const { routes, refusal } = require('./twilio');

function reply(status, xml = null) {
  return new Response(xml, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    ...(xml !== null && { 'content-type': 'application/xml; charset=utf-8' }) } });
}

/** Pin all URLs to one verified assignment. Only this function is an HTTP
 * surface. No dispatch, settlement, administrative or arbitrary tool route. */
function createWebhooks({ base, twilio, incoming, stopped, timeoutMs }) {
  const targets = new Map();
  if (twilio) for (const step of routes) targets.set(step === 'inbound' ? base : base + '/' + step, step);
  if (incoming) targets.set(base + '/live', 'live');

  return async function handle(request) {
    let step;
    try {
      check(request instanceof Request);
      step = targets.get(request.url);
      if (!step) return reply(404);
      if (request.method !== 'POST') return reply(405);
      const { method, url, signal: client } = request;
      const headers = new Headers(request.headers);
      const signal = AbortSignal.any([client, AbortSignal.timeout(timeoutMs)]);
      const live = step === 'live';
      // Start the worker at ingress, before awaiting a slow body. The
      // trusted timestamp cannot be moved by an early or truncated digit.
      const packet = readBody(request, live ? 65536 : 16384, signal)
        .then(rawBody => ({ rawBody, method, headers, url }), () => null);
      if (live) {
        // A duplicate receives no new command. Acknowledging receipt does
        // not grant media or disclose which sessions are already attached.
        const result = await incoming(packet, signal);
        return reply(result === 'pending' && !stopped() ? 503 : 204);
      }
      const xml = await twilio(step, packet, signal);
      if (step === 'closed' || step === 'leg') return reply(204);
      return reply(200, stopped() ? refusal(step) : xml);
    } catch {
      return step && step !== 'live' ? reply(200, refusal(step)) : reply(400);
    }
  };
}

module.exports = { createWebhooks };
