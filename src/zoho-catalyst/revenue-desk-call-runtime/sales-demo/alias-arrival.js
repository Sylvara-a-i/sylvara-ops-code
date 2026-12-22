'use strict';

const { readRawBody, json } = require('../functions/revenue_desk_call_gateway/lib/http');

function check(ok) {
  if (!ok) throw new Error('Alias callback unavailable.');
}

function developmentHost(origin, projectId) {
  check(typeof origin === 'string'
    && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.development\.catalystserverless\.com$/.test(origin)
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId));
  return new URL(origin).host;
}

function requireArrivalHeaders(rawHeaders, host, projectId) {
  check(Array.isArray(rawHeaders) && rawHeaders.length % 2 === 0);
  const fields = new Map();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    check(!fields.has(name) && !['authorization', 'cookie', 'x-hook-secret', 'content-encoding'].includes(name));
    fields.set(name, rawHeaders[i + 1]);
  }
  check(fields.get('host').toLowerCase().replace(/:443$/, '') === host
    && fields.get('x-zc-projectid') === projectId && fields.get('x-zc-environment').toLowerCase() === 'development'
    && fields.has('content-type') && fields.has('x-hook-signature'));
}

// Only the wire boundary is shared. An isolated challenge worker must not
// load delivery, telephone, visit or registration handlers.
function createArrival({ origin, projectId, env, timeoutMs, open }) {
  const host = developmentHost(origin, projectId);
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);

  async function observe(req, signal) {
    check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(req.url)
      && req.body === undefined && req.rawBody === undefined && !req.readableEncoding && !req.aborted);
    const rawHeaders = [...req.rawHeaders];
    requireArrivalHeaders(rawHeaders, host, projectId);
    const receive = open(req, signal);
    const raw = await readRawBody(req, { maximumBytes: 8192, timeoutMs });
    signal.throwIfAborted();
    check(!req.aborted && !req.rawTrailers?.length);
    await receive(raw, rawHeaders);
    signal.throwIfAborted();
  }

  return async function callback(req, res) {
    let accepted = false, timer;
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { abort(); reject(new Error('Alias callback timed out.')); }, timeoutMs);
      });
      await Promise.race([observe(req, controller.signal), timeout]);
      accepted = true;
    } catch { /* Never reflect mail, identifiers or provider responses. */ }
    finally {
      clearTimeout(timer);
      req.removeListener('aborted', abort);
      abort();
    }
    json(res, accepted ? 200 : 409, { accepted });
  };
}

module.exports = { createArrival, developmentHost, requireArrivalHeaders };
