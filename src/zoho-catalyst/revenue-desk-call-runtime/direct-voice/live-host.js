'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { HEX } = require('../sales-demo/visit-journal');
const { createHostClient } = require('./host-link');
const { createWebhooks } = require('./webhooks');
const { createOpenAISession, verifyIncoming } = require('./openai-session');
const { createOpenAITransport } = require('./openai-transport');
const { backendPolicy, policyDigest, webhookKey } = require('./openai-protocol');
const { watchSession } = require('./session-watch');

const workers = new WeakMap();

// One private Render worker for one preselected release. No Catalyst SDK,
// data-store key, carrier token, mail destination or permission to settle.
function createLiveHost(options = {}, keys, dependencies) {
  if (options.enabled !== true) return undefined;
  exact(options, ['enabled', 'base', 'project', 'policy', 'release', 'expiresAt', 'maxCallSeconds',
    'webhookSecret', 'link', 'now', 'timeoutMs']);
  const { base, project, release, expiresAt, maxCallSeconds, webhookSecret, now, timeoutMs } = options;
  const { origin, pathname, protocol } = new URL(base);
  check(protocol === 'https:' && base === origin + pathname && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(pathname)
    && typeof project === 'string' && /^proj_[A-Za-z0-9_-]{1,96}$/.test(project)
    && Number.isSafeInteger(expiresAt) && Number.isSafeInteger(maxCallSeconds)
    && maxCallSeconds > 0 && maxCallSeconds <= 900);
  exact(options.policy, ['enabled', 'instructions', 'voice', 'backendModel', 'backendInstructions',
    ...Object.keys(backendPolicy(options.policy)),
    ...(options.policy?.captureTranscript === true ? ['captureTranscript'] : []),
    ...(options.policy?.handsetCheck === true ? ['handsetCheck'] : [])]);
  const policy = Object.freeze({ ...options.policy });
  const approved = policyDigest({ policy, project, expiresAt, maxCallSeconds, release, link: options.link });
  const material = webhookKey(webhookSecret);
  // Keep only an in-process proof for comparing the provider verification
  // keys across successive workers, separate from the per-release policy.
  let verifier;
  try { verifier = createHmac('sha256', material).update('direct-voice/live-verifier/1').digest(); }
  finally { material.fill(0); }
  // Offline transports own their entire exchange. They must never be
  // provisioned with a command credential, even in a test environment.
  exact(keys, dependencies === undefined ? ['apiKey'] : []);
  check(options.link.credential !== keys.apiKey && options.link.credential !== webhookSecret);
  if (dependencies !== undefined) {
    exact(dependencies, ['offline', 'fetchImpl', 'transport']);
    check(dependencies.offline === true && !process.env.X_ZOHO_CATALYST_ENVIRONMENT
      && new URL(options.link.url).hostname.endsWith('.invalid') && new URL(base).hostname.endsWith('.invalid')
      && typeof dependencies.fetchImpl === 'function' && typeof dependencies.transport?.request === 'function'
      && typeof dependencies.transport?.attach === 'function');
  }
  const transport = dependencies ? dependencies.transport : createOpenAITransport(keys);
  const send = createHostClient({ ...options.link, release, now, timeoutMs }, dependencies?.fetchImpl);
  const admissions = new Set();
  let owner, connection, stopping, cancelWatch, shutdownResult;
  let completed = false;
  let screened = false;
  let acknowledgedScreen = false;
  let stopped = false;
  let last = 0;

  function current() {
    const at = now();
    check(!stopped && Number.isSafeInteger(at) && at > 0 && at >= last && at < expiresAt);
    last = at;
    return at;
  }

  function stop() {
    stopped = true;
    cancelWatch?.();
    if (!owner) return Promise.resolve('stop_unconfirmed');
    // Loss of the authority link must not strand the owned Live session.
    // Never infer that either leg ended from the response to a command.
    stopping ??= Promise.resolve().then(async () => {
      const [state] = await Promise.all([send('stop', owner, AbortSignal.timeout(timeoutMs)),
        connection?.stop().catch(() => {})]);
      return state === 'stop' ? 'restoration_pending' : 'stop_unconfirmed';
    });
    return stopping;
  }

  async function observe(overdue) {
    // Echo the first successful screen check on the next scheduled read.
    // No extra poll, retries or approval of the caller's words.
    const echo = screened && !acknowledgedScreen && !overdue && connection.awaitingSpeech();
    if (echo) acknowledgedScreen = true;
    const status = await send('observe', { ...owner, overdue, ...(echo && { screenSeen: true }) },
      AbortSignal.timeout(timeoutMs));
    // Use the existing monitor read. A verified Live start can precede the
    // signed carrier screening callback, and cannot stand in for that proof.
    screened = status === 'screened' && policy.captureTranscript === true;
    return screened ? 'active' : status;
  }

  // A process exit has no authority to withdraw a fully closed visit. Wait
  // for an outstanding ownership decision before containing the winning
  // session, even when the HTTP request has already disconnected.
  async function retire() {
    cancelWatch?.();
    const close = connection?.pendingClose();
    if (close && !completed && !stopping) {
      // This worker already owns its sole session. Finish only the events
      // received before its final frame, subject to the usual permissions.
      try { await bounded(() => close, timeoutMs); } catch { return stop(); }
    }
    stopped = true;
    if (!owner) await Promise.all(admissions);
    if (!owner) return 'no_local_session';
    if (stopping) return stopping;
    if (completed) return 'reconciliation_pending';
    if (!close) return stop();
    // Losing this response must never turn closure into operator withdrawal.
    const result = await send('retire', owner, AbortSignal.timeout(timeoutMs));
    if (stopping) return stopping;
    if (result === 'done') return 'reconciliation_pending';
    return result === 'stop' ? 'restoration_pending' : 'stop_unconfirmed';
  }

  function shutdown() {
    shutdownResult ??= retire();
    return shutdownResult;
  }

  function callbacks(identity, notAfter) {
    let accepted = false;
    async function authorize({ action, sessionId, signal }) {
      check(identity === owner && sessionId === identity.sessionId);
      if (action === 'hangup') {
        check(accepted);
        accepted = false;
        void stop();
        return true;
      }
      // Tool and terminal authorization share the server-side operation
      // with the corresponding write. Avoid a second round trip and a gap.
      if (action === 'terminal') return true;
      current();
      if (action === 'accept') {
        check(!accepted && current() < notAfter);
        const decision = await send('accept', { ...identity, notAfter }, signal);
        check(decision === 'ok' && current() < notAfter);
        accepted = true;
        return true;
      }
      if (action === 'tool') return true;
      check(['attach', 'start', 'reply'].includes(action));
      const state = await send(action === 'start' ? 'ready' : action, identity, signal);
      current();
      if (action === 'reply' && state === 'ended') return 'ended';
      return state === 'ok';
    }
    async function commit(action, { sessionId, signal, ...event }) {
      check(identity === owner && sessionId === identity.sessionId);
      if (action === 'tool' || action === 'handset') current();
      return await send(action, { ...identity, ...event }, signal) === 'ok';
    }
    async function onConversation(event) {
      current();
      // Seek fresh authorization without exposing text or making usage
      // acceptance wait on the availability of the optional archive.
      const { eventId, signal, sessionId } = event;
      check(policy.captureTranscript === true && await commit('reviewReady', { eventId, signal, sessionId }));
      current();
      return commit('review', event);
    }
    return { authorize, onTool: event => commit('tool', event),
      onHandset: event => commit('handset', event),
      onTerminal: event => commit('terminal', event), onConversation,
      canCapture: () => screened && !stopped && identity === owner };
  }

  async function incoming(request, ingress) {
    const instance = randomBytes(32).toString('hex');
    const started = performance.now();
    const budget = Math.min(timeoutMs, maxCallSeconds * 1000);
    const deadline = AbortSignal.any([ingress, AbortSignal.timeout(budget)]);
    try {
      const { rawBody, headers } = await request;
      if (stopped || owner || deadline.aborted) return 'held';
      const began = current();
      const notAfter = Math.min(began + budget, expiresAt);
      const verified = verifyIncoming({ rawBody, headers, webhookSecret, nowMs: began });
      check(verified && !deadline.aborted && !owner);
      const signed = Object.fromEntries(['content-type', 'webhook-id', 'webhook-signature', 'webhook-timestamp']
        .map(name => [name, headers.get(name)]));
      const admission = send('admission', { instance, headers: signed, body: rawBody.toString('base64'),
        policyDigest: approved }, deadline);
      admissions.add(admission);
      const result = await admission;
      admissions.delete(admission);
      if (result === 'pending' && !owner && !stopped) return 'pending';
      if (result !== 'ok' || owner) return 'held';
      owner = Object.freeze({ instance, sessionId: verified.sessionId });
      const remaining = Math.min(notAfter - current(), budget - (performance.now() - started));
      check(remaining > 0 && !deadline.aborted);
      connection = createOpenAISession({ incoming: verified, policy, transport, timeoutMs, ...callbacks(owner, notAfter) });
      check(await bounded(() => connection.accept(deadline), remaining) === 'attached');
      check(current() < notAfter && !deadline.aborted);
      cancelWatch = watchSession({ began, started, now, timeoutMs, maxCallSeconds, expiresAt, stop,
        inspect: observe, done: () => { completed = true; cancelWatch = undefined; } });
      return 'attached';
    } catch {
      // A duplicate, failed verification or unknown match cannot stop the
      // legitimate worker. Only the positive admission winner owns cleanup.
      if (owner?.instance === instance) await stop();
      return 'held';
    }
  }

  const handle = createWebhooks({ base, incoming, stopped: () => stopped, timeoutMs });
  const worker = Object.freeze({ handle, stop, shutdown });
  workers.set(worker, Object.freeze({ base, project, release, authority: options.link.url, verifier,
    async ready(previous, signal, startup = false) {
      signal.throwIfAborted();
      check((startup && previous === null) || (typeof previous === 'string' && HEX.test(previous)
        && previous !== release));
      current();
      const proof = { previous, policyDigest: approved };
      if (startup) proof.startup = true;
      check(!owner && await send('handoff', proof, signal) === 'ok');
      signal.throwIfAborted();
      current();
      check(!owner);
    },
  }));
  return worker;
}

// A standalone cold start has no predecessor process to vouch for the
// selected release. It must read the operator-bound channel before listening.
async function verifyLiveStart(worker, previous, signal) {
  check(workers.has(worker) && signal instanceof AbortSignal);
  await workers.get(worker).ready(previous, signal, true);
}

// Only the private host receives advance. On the public URL a signed
// webhook must still win admission for the exact dial and release. Never
// clear the old worker's session owner or send its callbacks to a new one.
function createLiveLine(options = {}) {
  if (options.enabled !== true) return undefined;
  exact(options, ['enabled', 'initial']);
  let current = options.initial;
  check(workers.has(current));
  let closing;
  function shutdown() {
    closing ??= current.shutdown();
    return closing;
  }
  async function advance(expected, next, signal) {
    try {
      check(!closing && arguments.length === 3 && current === expected && signal instanceof AbortSignal);
      signal.throwIfAborted();
      const previous = workers.get(current);
      const target = workers.get(next);
      check(target && previous.release !== target.release
        && previous.base === target.base && previous.project === target.project
        && previous.authority === target.authority && timingSafeEqual(previous.verifier, target.verifier));
      await target.ready(previous.release, signal);
      check(!closing && !signal.aborted && current === expected);
      current = next;
      return 'selected';
    } catch { return 'held'; }
  }
  return Object.freeze({ advance, shutdown, handle: request => current.handle(request) });
}

module.exports = { createLiveHost, createLiveLine, verifyLiveStart };
