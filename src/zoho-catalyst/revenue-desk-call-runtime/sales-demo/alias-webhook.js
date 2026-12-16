'use strict';

const { bounded } = require('../launch-catch-handoff');
const { readRawBody, json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { check } = require('./ledger');
const { callbackUrls } = require('./telnyx-callbacks');
const { createDevelopmentAliasReceiver } = require('./development-receipt-reader');

// Separate Advanced I/O mount. Registration is deliberately excluded.
// The host supplies an independently enrolled key, never a request header.
function createAliasWebhook({ settings, signingKey, initialize } = {}) {
  if (settings?.enabled !== true) return undefined;
  const { env, binding, timeoutMs } = settings;
  const { origin, job: { projectId } } = binding;
  check(callbackUrls(origin).catalyst && typeof initialize === 'function'
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const host = new URL(origin).host;
  const receive = createDevelopmentAliasReceiver(settings, signingKey);

  async function observe(req, signal) {
    check(settings.enabled === true && settings.env === env && settings.binding === binding
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && binding.origin === origin && binding.job.projectId === projectId
      && req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(req.url)
      && req.body === undefined && req.rawBody === undefined && !req.readableEncoding);
    const rawHeaders = [...req.rawHeaders];
    const fields = new Map();
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i].toLowerCase();
      check(!fields.has(name) && !['authorization', 'cookie', 'x-hook-secret', 'content-encoding'].includes(name));
      fields.set(name, rawHeaders[i + 1]);
    }
    check(fields.get('host').toLowerCase().replace(/:443$/, '') === host
      && fields.get('x-zc-projectid') === projectId && fields.get('x-zc-environment').toLowerCase() === 'development'
      && fields.has('content-type') && fields.has('x-hook-signature'));
    const raw = await readRawBody(req, { maximumBytes: 8192, timeoutMs });
    signal.throwIfAborted();
    check(!req.aborted && !req.rawTrailers?.length);
    const { config } = initialize(req);
    check(config.projectId === projectId && config.environment.toLowerCase() === 'development');
    await receive(raw, rawHeaders, signal);
  }

  return async function callback(req, res) {
    let accepted = false;
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    try {
      await bounded(() => observe(req, controller.signal), timeoutMs);
      accepted = true;
    } catch { /* Never reflect mail, identifiers or provider responses. */ }
    finally {
      req.removeListener('aborted', abort);
      abort();
    }
    json(res, accepted ? 200 : 409, { accepted });
  };
}

module.exports = { createAliasWebhook };
