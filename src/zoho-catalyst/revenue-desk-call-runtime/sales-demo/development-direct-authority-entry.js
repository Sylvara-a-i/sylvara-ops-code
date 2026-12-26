'use strict';

const { timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { callbackHost, invocationAdmin } = require('./development-invocation');
const { loadPrivateSource } = require('./development-private-source');
const { checkRuntime, exact } = require('./development-job/job-identity');
const { check } = require('./ledger');
const { handleDevelopmentInvocation } = require('../direct-voice/development-authority');
const { createNodeHandler, rejectInbound } = require('../direct-voice/node-handler');
const { readBody } = require('../direct-voice/http-body');
const { createTwilio, routes } = require('../direct-voice/twilio');

const channels = new Map([
  ['demo_direct_carrier', 'carrier'],
  ['demo_direct_control', 'control'],
  ['demo_direct_link', 'operator'],
]);
const carrierPath = '/server/demo_direct_carrier/admit';

function enabled() {
  check(process.env.SYLVARA_DEMO_AUTHORITY === 'enabled'
    && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
    && (!process.env.X_ZOHO_CATALYST_IS_LOCAL || process.env.X_ZOHO_CATALYST_IS_LOCAL === 'false'));
  checkRuntime(process.versions.node);
}

// Only the reviewed mount may supply a stripped function prefix. Never
// infer it from Host, a forwarded path, a query string or the POST body.
function destination(origin, target, channel, pathMode, initial, path) {
  const { route } = initial.source;
  check(['public', 'mounted'].includes(pathMode) && typeof path === 'string'
    && route.inboundWebhookUrl === origin + carrierPath
    && initial.link.url === origin + '/server/demo_direct_control/call'
    && initial.operatorLink.url === origin + '/server/demo_direct_link/visit');
  const url = origin + (pathMode === 'mounted' ? '/server/' + target : '') + path;
  if (channel !== 'carrier') {
    const link = channel === 'control' ? initial.link : initial.operatorLink;
    check(url === link.url);
    const expected = Buffer.from('Bearer ' + link.credential);
    return { url, allowed({ headers }) {
      const header = headers.get('authorization');
      return typeof header === 'string' && Buffer.byteLength(header) === expected.length
        && timingSafeEqual(Buffer.from(header), expected);
    } };
  }
  const base = route.inboundWebhookUrl;
  const step = routes.find(name => url === (name === 'inbound' ? base : base + '/' + name));
  check(step);
  const verifier = createTwilio({ ...initial.carrier, route }, initial.mode);
  return { url, allowed: packet => verifier.read(step, packet) !== null,
    ...(step === 'inbound' && { inboundPath: path }) };
}

function prepare(req, target, channel, receivedAt, started) {
  const { binding, host } = loadPrivateSource(target);
  const { origin, projectId, sourceRevision } = binding;
  const invocation = callbackHost(req, origin, projectId);
  const selected = host.resolveAuthority();
  const transition = channel === 'operator' && Object.hasOwn(selected, 'predecessor');
  exact(selected, ['origin', 'sourceRevision', 'previousRelease', 'pathMode', 'initial',
    ...(transition ? ['predecessor'] : [])]);
  const { initial, previousRelease, pathMode } = selected;
  if (transition) check(previousRelease && selected.predecessor);
  check(binding.target === target && Object.isFrozen(selected) && Object.isFrozen(initial)
    && selected.origin === origin && selected.sourceRevision === sourceRevision
    && initial.selector.projectId === projectId && !Object.hasOwn(initial, 'assignmentWriter')
    && !Object.hasOwn(initial, 'effectWriter'));
  const { timeoutMs } = initial;
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const path = req.url;
  const { url, allowed, inboundPath } = destination(origin, target, channel, pathMode, initial, path);
  const deadline = started + timeoutMs;

  async function handle(raw) {
    // Read and authenticate before initializing any writer or consulting
    // Catalyst. The normal receiver rechecks the same bytes and authority
    // after the cold-start reads. Never grant a fresh request deadline.
    const { method, headers, signal } = raw;
    function requireCurrent() {
      enabled();
      signal.throwIfAborted();
      check(req.url === path && isDeepStrictEqual(callbackHost(req, origin, projectId), invocation)
        && performance.now() < deadline);
    }
    const rawBody = await readBody(raw, channel === 'carrier' ? 16384 : 112 * 1024, signal);
    if (!allowed({ method, headers, url, rawBody })) return new Response(null, { status: 403 });
    requireCurrent();
    const sdk = require('zcatalyst-sdk-node');
    const initialize = sdk.initialize.bind(sdk);
    const writer = () => {
      requireCurrent();
      return invocationAdmin(invocation, projectId, initialize);
    };
    const assignmentWriter = writer();
    const effectWriter = writer();
    requireCurrent();
    const request = new Request(url, { method, headers, body: rawBody, signal });
    const response = await handleDevelopmentInvocation({
      enabled: true, projectId, previousRelease, initial: Object.freeze({ ...initial, assignmentWriter, effectWriter }),
    }, { channel, request, receivedAt, requireCurrent, predecessor: transition ? selected.predecessor : undefined });
    requireCurrent();
    return response;
  }
  const remaining = Math.floor(deadline - performance.now());
  return createNodeHandler({ enabled: true, origin, timeoutMs: remaining, handle, inboundPath });
}

// The builder compiles exactly one target into each entry. An invocation
// has no access to the other listeners, release selection or a Job command.
module.exports = function bind(target) {
  const channel = channels.get(target);
  check(channel);
  return async function callback(req, res) {
    const receivedAt = Date.now();
    const started = performance.now();
    let initial;
    try {
      enabled();
      // Before the binding loads, only the compiled carrier role and its
      // two exact mount forms can return a static pre-answer refusal.
      if (channel === 'carrier' && req.method === 'POST' && [carrierPath, '/admit'].includes(req.url)) initial = req.url;
      return await prepare(req, target, channel, receivedAt, started)(req, res);
    } catch {
      if (res.destroyed || res.headersSent || res.writableEnded) return;
      if (rejectInbound(req, res, initial)) return;
      res.statusCode = 503;
      res.setHeader('cache-control', 'no-store');
      res.end();
    }
  };
};
