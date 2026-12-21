'use strict';

const { readRawBody, json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { check } = require('./ledger');

// The public provider function must never inherit the tablet's cookies,
// directory, URL aliases or operator actions. Both Telnyx resources must
// agree on the same approved origin and mount, including the pinned version.
const MOUNT = '/server/demo_voice';
function callbackUrls(origin) {
  const url = new URL(origin);
  check(url.protocol === 'https:' && url.origin === origin);
  const catalyst = url.hostname.endsWith('.catalystserverless.com');
  if (catalyst) check(/^https:\/\/[a-z0-9-]+\.development\.catalystserverless\.com$/.test(origin));
  const base = origin + (catalyst ? MOUNT : '');
  return Object.freeze({ catalyst, event: base + '/admit', tool: base + '/final-intake' });
}

function validateHeaders(headers, tool) {
  check(headers instanceof Headers && !headers.has('cookie') && !headers.has('content-encoding')
    && /^application\/json(?:;\s*charset=utf-8)?$/i.test(headers.get('content-type'))
    && headers.has('authorization') === tool);
}

function deliver(runtime, tool, body, headers) {
  return tool ? runtime.tool({ body, headers }) : runtime.receive({ body, headers }, true);
}

function deliveryStatus(outcome, tool, replyStatus) {
  // This receipt only closes the independent monitor. Answer may have
  // stopped before its receipt, so there may be no route grant to refresh.
  if (!tool && outcome === 'contained') return 200;
  // Only a verified read race can request redelivery of the same signed
  // event. Tool calls are never retried here.
  if (!tool && outcome === 'retry_delivery') return 503;
  if (!tool && outcome === 'retry_pickup') {
    const status = replyStatus?.(false);
    return status === 200 || status === 503 ? 503 : 409;
  }
  // A held, conflicting or unknown result is never a delivery acknowledgment.
  check(['waiting', 'created', 'replay', 'private_settlement'].includes(outcome)
    || (!tool && ['started', 'observed', 'stopped'].includes(outcome)));
  const status = replyStatus === undefined ? 200 : replyStatus(tool);
  check(status === 200 || status === 409 || (!tool && status === 503));
  return status;
}

async function dispatch(runtime, tool, body, headers) {
  return deliveryStatus(await deliver(runtime, tool, body, headers), tool);
}

// Node's normalized map can discard repeated Authorization and Host fields.
// Require the original multiplicity before forwarding only signature inputs.
function field(req, name, required = true) {
  const values = req.headersDistinct[name];
  if (!required && values === undefined && req.headers[name] === undefined) return;
  check(Array.isArray(values) && values.length === 1 && typeof values[0] === 'string'
    && values[0] === req.headers[name] && values[0].length > 0);
  return values[0];
}

// An Advanced I/O adapter for the isolated Development worker. It does not
// initialize a provider, expose a listener or authorize a telephone route.
function catalystCallback({ origin, projectId, env, initialize, runtime, timeoutMs, replyStatus }) {
  check(callbackUrls(origin).catalyst && typeof initialize === 'function'
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && typeof runtime.inspect === 'function' && typeof runtime.tablet?.readResult === 'function');
  const host = new URL(origin).host;
  return async function callback(req, res) {
    let status = 409;
    try {
      check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
        && req.method === 'POST' && field(req, 'host').toLowerCase().replace(/:443$/, '') === host
        && field(req, 'x-zc-projectid') === projectId && field(req, 'x-zc-environment').toLowerCase() === 'development');
      // Catalyst can strip the function mount before invoking the handler.
      const path = req.url.startsWith(MOUNT + '/') ? req.url.slice(MOUNT.length) : req.url;
      const tool = path === '/final-intake';
      check(tool || path === '/admit');
      const headers = new Headers();
      for (const name of ['content-type', 'telnyx-signature-ed25519', 'telnyx-timestamp']) {
        headers.set(name, field(req, name));
      }
      for (const name of ['authorization', 'cookie', 'content-encoding']) {
        const value = field(req, name, false);
        if (value !== undefined) headers.set(name, value);
      }
      validateHeaders(headers, tool);
      const maximumBytes = tool ? 4096 : 256 * 1024;
      const length = field(req, 'content-length', false);
      const transfer = field(req, 'transfer-encoding', false);
      check(transfer === undefined || (length === undefined && transfer.toLowerCase() === 'chunked'));
      check(length === undefined || (/^[1-9]\d*$/.test(length) && Number(length) <= maximumBytes));
      // The signature covers the original body. Never reconstruct it from
      // decoded chunks or verify only the unread tail of a consumed stream.
      check(req.rawBody === undefined && req.body === undefined && !req.aborted
        && req.readableObjectMode === false && req.readableEncoding === null && req.readableDidRead === false
        && field(req, 'trailer', false) === undefined);
      const body = await readRawBody(req, { maximumBytes, timeoutMs });
      // Node supplies rawTrailers at end. They bypass headersDistinct.
      check(req.complete === true && !req.aborted && req.readableEncoding === null
        && Array.isArray(req.rawTrailers) && req.rawTrailers.length === 0
        && body.length > 0 && (length === undefined || body.length === Number(length)));
      const app = initialize(req);
      check(app.config.projectId === projectId && app.config.environment.toLowerCase() === 'development');
      const outcome = await deliver(runtime, tool, body, headers);
      // A queued task may have consumed the remaining budget after the
      // last read. Keep this check synchronous through response creation.
      status = deliveryStatus(outcome, tool, replyStatus);
    } catch { /* Never reflect provider or SDK errors, input, or identifiers. */ }
    json(res, status, { accepted: status === 200 });
  };
}

module.exports = { callbackUrls, catalystCallback, validateHeaders, dispatch };
