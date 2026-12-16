'use strict';

const { openTabletAccess } = require('./ui-access');
const { check, openLedger } = require('./ledger');
const { preparePlan, selectProfile, fromForm, lineKey, observation, assemble, variables, exact } = require('./evidence');
const { notifyOnce, reconcile } = require('./notifications');
const { render, response } = require('./views');
const { callbackUrls, catalystCallback, validateHeaders, dispatch } = require('./telnyx-callbacks');
const { createDemoMailEnvelope, launchOperationKey } = require('../launch-catch-handoff');
const { createDemoPhoneCandidate, authenticated } = require('../launch-phone-admission');
const { keyedDigest, callLookupKey } = require('../functions/revenue_desk_call_gateway/lib/security');
const { e164, identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');

const reject = Object.freeze({ call_inbound: Object.freeze({ reject: true }) });
const disabled = Object.freeze({ admit: async () => reject, receive: async () => 'hold',
  handle: async () => response(503), close() {} });

/**
 * Trusted local composition only. Injected transports have no default
 * authority. No listener, login, agent or dispatch job is installed.
 */
function createDemo(options = {}) {
  if (options.mode !== 'offline_synthetic_v04') return disabled;
  const config = { timeoutMs: 2000, now: Date.now, ...options };
  const useTelnyx = Object.hasOwn(config, 'telnyx');
  if (useTelnyx) {
    check(config.telnyx && Object.getPrototypeOf(config.telnyx) === Object.prototype);
    const adapters = { ...config.telnyx };
    if (Object.hasOwn(adapters, 'effects')) {
      check(adapters.effects && Object.getPrototypeOf(adapters.effects) === Object.prototype);
      adapters.effects = Object.freeze({ ...adapters.effects });
    }
    config.telnyx = Object.freeze(adapters);
  }
  Object.freeze(config);
  const { origin, keySecret, verificationKey, eventSecret, qaMailbox, mailFrom, now, timeoutMs } = config;
  const keys = [keySecret, eventSecret];
  const required = ['now', 'readConfirmation', 'readInbox'];
  if (useTelnyx && config.mailProjectId !== undefined) {
    check(config.mailProjectId === config.telnyx.effects?.projectId);
  }
  if (config.mailReaderOnly === true) {
    // A reconciler never inherits an old worker's submission or call controls.
    check(useTelnyx && config.submit === undefined && config.mailProjectId
      && config.telnyx.tablet && config.telnyx.tablet.writer === undefined);
  } else {
    check(config.mailReaderOnly === undefined);
    required.push('submit');
  }
  if (!useTelnyx) {
    keys.push(verificationKey);
    required.push('readRoute', 'readCarrierEvidence');
  }
  check(new URL(origin).protocol === 'https:' && new URL(origin).origin === origin
    && new Set(keys).size === keys.length
    && keys.every(k => typeof k === 'string' && k.length >= 32)
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && required.every(name => typeof config[name] === 'function'));
  const plans = config.plans.map(item => preparePlan(item, keySecret));
  check(plans.length && new Set(plans.map(p => p.route.authorizationId)).size === plans.length
    && new Set(plans.map(p => p.route.journeyId)).size === plans.length);
  for (const { route } of plans) {
    // Verify the enrolled sole-mailbox pin up front, before opening a visit.
    createDemoMailEnvelope({ keySecret, qaMailbox, mailFrom, binding: route.binding }, route.visitKey);
  }

  // Tokens are provisioned out of band by the trusted host. Only one-way
  // digests enter configuration. A form cannot change identity or destination.
  const sessions = new Map();
  for (const source of config.sessions) {
    exact(source, ['digest', 'owner', 'role', 'expiresAt']);
    const { digest, owner, role, expiresAt } = source;
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) && !sessions.has(digest)
      && ['operator', 'operations'].includes(role));
    sessions.set(digest, { digest, role, owner: identifier(owner, 'operator'),
      expiresAt: unixMillis(expiresAt, 'session') });
  }
  const ledger = openLedger(config.database, now, (plan, mapping, ended, analyzed) => {
    const { binding, journeyId, authorizationId } = plan.route;
    check(mapping.journeyId === journeyId && mapping.authorizationId === authorizationId
      && mapping.operationKey === launchOperationKey(keySecret, binding, journeyId));
    return assemble(keySecret, mapping, ended, analyzed);
  });
  function restore(row, historical = false) {
    const saved = JSON.parse(row.snapshot);
    const source = historical ? saved : plans.find(p => p.route.authorizationId === saved.route.authorizationId);
    const plan = selectProfile(source, keySecret, saved);
    check(JSON.stringify(plan) === row.snapshot);
    ledger.visit(plan);
    return plan;
  }

  function phone(plan) {
    const { prepared } = ledger.visit(plan);
    return createDemoPhoneCandidate({ approval: plan.route, admissions: ledger.admissions(plan),
      now, timeoutMs, verificationKey, keySecret, eventSecret, readRoute: config.readRoute,
      async readCarrierEvidence(ref) {
        const rows = await config.readCarrierEvidence(ref);
        check(rows?.[0]?.consent?.noticeStartedAt >= prepared);
        return rows;
      } });
  }

  async function admit(request) {
    try {
      const { payload } = authenticated(request, verificationKey, now());
      const number = e164(payload.call_inbound.to_number, 'line');
      const plan = restore(ledger.lineVisit(lineKey(keySecret, number)));
      ledger.active(plan);
      const { call_inbound: decision } = await phone(plan).admit(request);
      if (decision.reject) return reject;
      ledger.active(plan);
      return { call_inbound: { ...decision, dynamic_variables: variables(plan) } };
    } catch { return reject; }
  }

  async function receive(request) {
    try {
      // Never route terminal evidence by today's owner of the receiving line.
      const { payload } = authenticated(request, verificationKey, now());
      const key = callLookupKey(eventSecret, identifier(payload.call.call_id, 'call'));
      const saved = ledger.admitted(key);
      const frozen = restore(saved, true);
      const plan = ledger.isClosed(frozen) ? frozen : restore(saved);
      const verified = await phone(plan).verifyTerminal(request);
      const { closed } = ledger.visit(plan);
      check(verified.callKey === key && (closed === null || verified.event.startTimestamp < closed));
      const event = await observation(verified, plan, config);
      const state = ledger.observe(plan, verified.mapping, event);
      if (state !== 'created' && state !== 'replay') return state;
      if (ledger.isClosed(plan)) return 'private_settlement';
      const row = ledger.current(plan);
      // Recovery is safe only in the commit gap before a notification exists.
      // The database insert, not this read or a lease timeout, wins the attempt.
      if (row.status === null && JSON.parse(row.report).action === 'internal_review') {
        await notifyOnce(plan, row, ledger, config);
      }
      return state;
    } catch { return 'hold'; }
  }

  // Only reconcile the exact request already owned by this visit. The
  // automated reader cannot dispatch mail or record a human acknowledgment.
  async function refreshReceipt(plan, row, confirmVisit, signal) {
    signal?.throwIfAborted();
    const shared = config.telnyx?.tablet;
    if (shared ? typeof confirmVisit !== 'function' : !access.reserveReceiptCheck(row)) return;
    let closed = false;
    try {
      await reconcile(plan, row, ledger, { keySecret, qaMailbox, mailFrom, readInbox: config.readInbox,
        telnyx: config.telnyx, timeoutMs, now, signal,
        async beforeInbox(winner) {
          const slot = await config.telnyx.effects.reserveInboxCheck(row, winner, now, signal);
          signal?.throwIfAborted();
          closed = slot?.closed === true;
          if (slot?.until === undefined) return null;
          await confirmVisit();
          return slot;
        } });
    } catch {
      // Missing or ambiguous evidence stays unverified. Always re-read the
      // current ledger and session before rendering, even on a failed check.
      signal?.throwIfAborted();
    }
    return closed;
  }

  async function handle(request) {
    if (telnyx && request.method === 'POST') {
      const url = new URL(request.url);
      if (url.pathname === '/admit' || url.pathname === '/final-intake') {
        // No operator cookie or form token can authenticate provider input.
        // Keep the exact bytes intact until the provider adapter verifies them.
        const tool = url.pathname === '/final-intake';
        try {
          check(!callbacks.catalyst && url.href === origin + url.pathname);
          validateHeaders(request.headers, tool);
          const body = await readBytes(request, tool ? 4096 : 256 * 1024);
          await dispatch(telnyx, tool, body, request.headers);
          return Response.json({ accepted: true }, { headers: { 'Cache-Control': 'no-store' } });
        } catch { return response(409); }
      }
    }
    let session;
    try { session = access.sessionFor(request); } catch { return response(401); }
    try {
      const url = new URL(request.url);
      check(url.origin === origin && !url.search && !url.hash && !url.username && !url.password);
      const paged = /^\/(operations|reconcile)\/([1-9][0-9]{0,5})$/.exec(url.pathname);
      const pathname = paged ? '/' + paged[1] : url.pathname;
      const archivePage = paged ? Number(paged[2]) : 1;
      const { owner, role, digest } = session;
      const operations = role === 'operations';
      const viewer = role === 'viewer';
      if (viewer && (request.method !== 'GET' || !['/present', '/present/sample'].includes(pathname))) {
        return response(404);
      }
      // These are static illustrations. Neither view opens or reads a visit.
      if (request.method === 'GET' && ['/sample', '/scenario'].includes(pathname)) {
        return response(200, render({ page: pathname.slice(1), operations,
          seconds: Math.ceil((session.expiresAt - now()) / 1000) }));
      }
      const proof = (action, plan) => keyedDigest(keySecret, 'demo-form/1', [digest, action, plan.route.visitKey]);
      const resultPath = plan => '/result/' + proof('view', plan);
      const eligible = plans.filter(p => p.owner === owner && p.route.opensAt <= now() && now() < p.route.expiresAt);
      const current = ledger.ownerVisit(owner);
      const plan = current && restore(current);
      if (plan) {
        check(plan.owner === owner);
        ledger.active(plan);
      }
      if (viewer && plan?.route.visitKey !== session.visitKey) return response(404);
      // Keep rehearsal metrics separate from the CRM / Analytics customer
      // outbox. The operations session may inspect only its current visit.
      if (pathname === '/operations/analytics') {
        if (request.method !== 'GET' || !operations || !plan) return response(404);
        const { projectDemoAnalytics } = require('./analytics-projection');
        const metrics = projectDemoAnalytics({ ledger, plan, keySecret, now });
        check(metrics.billable === false && metrics.customerSyncAllowed === false);
        ledger.active(plan);
        return Response.json(metrics, { headers: { 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
      }
      // Previously closed notifications are accessible for reconciliation
      // only to their own operator, with no other visit on screen.
      if (paged && (!operations || plan || archivePage === 1)) return response(404);
      const archive = operations && !plan && ['/operations', '/reconcile'].includes(pathname)
        ? ledger.unresolved(owner, archivePage) : { more: false, rows: [] };
      const closed = archive.rows.map(row => ({ plan: restore(row, true), prepared: row.prepared,
        awaitingInbox: row.awaitingInbox === 1 }));
      if (request.method === 'POST') {
        check(request.headers.get('origin') === origin
          && request.headers.get('content-type') === 'application/x-www-form-urlencoded'
          && ['prepare', 'close', 'reconcile', 'present'].includes(pathname.slice(1)));
        const data = new URLSearchParams((await readBytes(request, 4096)).toString('latin1'));
        const token = data.get('proof');
        check(access.sessionFor(request).digest === digest && data.getAll('proof').length === 1
          && /^[0-9a-f]{64}$/.test(token));
        if (pathname === '/prepare') {
          const base = eligible.find(p => proof('prepare', p) === token);
          check(base && !current);
          const visit = fromForm(base, keySecret, data);
          ledger.prepare(visit);
          return response(303, '', resultPath(visit));
        }
        check(data.size === 1);
        const selected = plan || closed.find(item => proof('reconcile', item.plan) === token)?.plan;
        check(selected?.owner === owner && proof(pathname.slice(1), selected) === token);
        if (pathname === '/present') {
          check(plan);
          const redirect = response(303, '', '/present');
          redirect.headers.set('Set-Cookie', access.present(session, plan));
          return redirect;
        }
        if (pathname === '/close') {
          check(plan);
          ledger.closeVisit(plan);
          return response(303, '', '/next');
        }
        // A linked tablet must use its current, authenticated visit and
        // verified inbox receipt. The rehearsal session has no such binding.
        check(operations && !config.telnyx?.tablet);
        await reconcile(selected, ledger.current(selected), ledger, config);
        return response(303, '', '/operations');
      }
      if (request.method !== 'GET') return response(405);
      let page;
      if (viewer) page = pathname === '/present' ? 'result' : 'sample';
      else if (pathname === '/') page = 'prepare';
      else if (operations && pathname === '/operations') page = 'operations';
      else if (!plan && pathname === '/next') page = 'next';
      else if (plan && pathname === resultPath(plan)) page = 'result';
      if (!page) return response(404);
      let row = plan && page !== 'sample' && ledger.current(plan);
      if (page === 'result' && row?.status && !row.inboxRef) {
        await refreshReceipt(plan, row);
        check(access.sessionFor(request).digest === digest);
        row = ledger.current(plan);
      }
      if (plan) ledger.active(plan);
      const available = page === 'prepare' && !plan ? eligible.filter(p => !ledger.consumed(p)) : [];
      const seconds = Math.ceil((Math.min(session.expiresAt, plan?.route.expiresAt ?? Infinity) - now()) / 1000);
      check(seconds > 0);
      return response(200, render({ page, plan, row, operations, viewer, eligible: available, archive: closed,
        archivePage, more: archive.more, proof, resultPath, seconds }));
    } catch { return response(409); }
  }

  let access;
  let telnyx;
  let callbacks;
  function close() {
    try { telnyx?.close?.(); }
    finally {
      access?.close();
      ledger.close();
    }
  }
  try {
    access = openTabletAccess(config, sessions);
    if (useTelnyx) {
      callbacks = callbackUrls(origin);
      check(plans.every(plan => plan.route.inboundWebhookUrl === callbacks.event));
      telnyx = require('./telnyx-runtime').createTelnyxRuntime({ config, ledger, plans, restore, refreshReceipt });
      if (config.mailReaderOnly) return Object.freeze({ telnyx, close });
      if (config.telnyx.catalyst) {
        const { initialize, env } = config.telnyx.catalyst;
        check(config.telnyx.effects.projectId === config.mailProjectId);
        const callback = catalystCallback({ origin, projectId: config.mailProjectId, env, initialize,
          runtime: telnyx, timeoutMs });
        return Object.freeze({ callback, telnyx, close });
      }
      return Object.freeze({ ...disabled, handle, telnyx, close });
    }
    return Object.freeze({ handle, admit, receive, close });
  } catch (error) {
    close();
    throw error;
  }
}

// Bound request bytes before parsing, including chunked requests.
async function readBytes(request, limit) {
  const reader = request.body.getReader();
  let total = 0;
  const parts = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(parts, total);
      total += chunk.value.length;
      check(chunk.value.length && total <= limit);
      parts.push(Buffer.from(chunk.value));
    }
  } finally { reader.releaseLock(); }
}

module.exports = { createDemo };
