'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { bounded } = require('../launch-catch-handoff');
const { createDirectDelivery } = require('../sales-demo/direct-delivery');
const { linkFor } = require('../sales-demo/tablet-binding');
const { directVisit, deliveryVisit, createVisitGuard } = require('./visit');
const { createJournal } = require('./journal');
const { createCarrier } = require('./carrier');
const { createIntake } = require('./intake');
const { webhookKey } = require('./openai-protocol');
const { createSupervision } = require('./supervision');
const { verifyIncoming, createOpenAISession } = require('./openai-session');
const { hangup } = require('./twilio');
const { createWebhooks } = require('./webhooks');
const { createOpenAITransport } = require('./openai-transport');
const { createTwilioTransport } = require('./twilio-transport');

const bindings = new WeakMap();
function bind(role, release, operations, routing, settleAfterDisconnect, waitForEnd) {
  bindings.set(operations, { role, release, routing, settleAfterDisconnect, waitForEnd });
  return Object.freeze(operations);
}

function context(options, visit) {
  const { effects, keySecret, timeoutMs, now } = options;
  const journal = createJournal({ effects, keySecret, release: visit.release });
  const guard = createVisitGuard({ ...options, visit, journal });
  const carrier = createCarrier({ ...options, visit, journal, guard });
  const intake = createIntake({ ...options, visit, journal, guard, carrier });

  async function within(action, fallback, external) {
    // Only a read-only wait can span the carrier's final action. Command,
    // storage and delivery budgets, Job expiry and visit expiry stay fixed.
    const budget = action === intake.awaitClosure ? timeoutMs + 5000 : timeoutMs;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(budget), ...(external ? [external] : [])]);
    try {
      return await bounded(async () => {
        signal.throwIfAborted();
        const result = await action(signal);
        signal.throwIfAborted();
        return result;
      }, budget);
    } catch {
      return fallback;
    } finally { controller.abort(); }
  }
  return Object.freeze({ visit, journal, guard, carrier, intake, within, timeoutMs, now });
}

/**
 * Private, per-assignment worker. The trusted host chooses the assignment
 * from a pinned endpoint and account before looking at any call metadata.
 * No HTTP listener, credential discovery, mail sender or default activation.
 */
function createDirectVoice(options = {}, link) {
  if (options.enabled !== true) return undefined;
  const { webhookSecret, transport, readCall, endCall, effects } = options;
  if (link === undefined) check(typeof transport?.request === 'function' && typeof transport?.attach === 'function');
  else check(!Object.hasOwn(options, 'transport'));
  check([readCall, endCall, effects?.commit, effects?.recordProgress]
    .every(fn => typeof fn === 'function'));
  webhookKey(webhookSecret).fill(0);
  const scope = context(options, directVisit(options));
  const { visit, guard, carrier, intake, within, timeoutMs } = scope;
  const control = createSupervision(scope, options);
  const { stopped, stop } = control;

  async function incoming(request, ingress) {
    // A losing webhook worker must not reject, hang up or reattach to the
    // winner. Unmatched requests have no command permission on another call.
    let session;
    const result = await within(async signal => {
      const packet = await request;
      const verified = verifyIncoming({ rawBody: packet.rawBody, headers: packet.headers,
        webhookSecret, nowMs: guard.current(signal) });
      check(!stopped() && verified);
      const binding = await carrier.match(verified, signal);
      check(!stopped() && !control.attached());
      signal.throwIfAborted();
      if (binding === null) return 'pending';
      session = createOpenAISession({ incoming: verified, policy: visit.policy, transport, timeoutMs,
        ...intake.sessionHandlers(binding, stop) });
      control.bind(session);
      const began = guard.current(signal);
      const started = performance.now();
      check(await session.accept(signal) === 'attached' && !stopped());
      guard.current(signal);
      control.watch(binding.callKey, began, started);
      return 'attached';
    }, 'held', ingress);
    if (session && result !== 'attached') await stop();
    return result;
  }

  async function twilio(step, request, ingress) {
    // Timestamp ingress before even the first asynchronous read. Slow
    // approval or storage must not turn early input into valid consent.
    let receivedAt;
    try { receivedAt = guard.current(AbortSignal.timeout(timeoutMs)); } catch { return hangup; }
    const xml = await within(async signal => {
      const packet = await request;
      guard.current(signal);
      check(!stopped() || ['leg', 'exit', 'closed'].includes(step));
      return carrier.handle(step, packet, signal, receivedAt);
    }, hangup, ingress);
    // Stop is synchronous here even while its durable veto is in flight.
    return stopped() ? hangup : xml;
  }

  function settleRequest(expected) {
    return within(async signal => {
      check(!stopped());
      const { created } = await intake.stored(signal, true, expected);
      return created ? 'stored' : 'reconciled';
    }, 'held');
  }

  async function settleAfterDisconnect() {
    const expected = await within(intake.awaitClosure, null);
    return expected ? settleRequest(expected) : 'held';
  }

  const handle = createWebhooks({ base: visit.plan.route.inboundWebhookUrl, twilio,
    incoming: link === undefined ? incoming : undefined, stopped, timeoutMs });
  const routing = require('./service').routingScope(scope, options.carrier.project, webhookSecret);
  if (link !== undefined) {
    const controlHandle = require('./call-authority').createCallAuthority(scope, control, options, link);
    const worker = bind('voice', visit.release, { handle, controlHandle, settle: () => settleRequest(), stop },
      routing, settleAfterDisconnect);
    bindings.get(worker).line = Object.freeze({ scope, routing, reader: options.reader, keySecret: options.keySecret,
      channel: link.url, credential: scope.journal.seal('line-channel', link.credential) });
    return worker;
  }
  return bind('voice', visit.release, { handle, twilio, incoming, settle: () => settleRequest(), stop },
    routing, settleAfterDisconnect, control.waitForEnd);
}

/** Private deployment entry. Expose only handle to the trusted HTTP server.
 * Inject approved credentials at startup. No environment lookup or listener. */
function createDirectHost(options = {}, keys, link) {
  if (options.enabled !== true) return undefined;
  for (const field of ['readCall', 'endCall', 'transport', 'submit', 'readInbox', 'authenticateArrival']) {
    check(!Object.hasOwn(options, field));
  }
  const { apiKey, reader, controller } = keys;
  const calls = createTwilioTransport({ accountSid: options.carrier.accountSid, reader, controller });
  // A Catalyst-only worker receives no OpenAI command credential. Its
  // private control path is separate from public signed carrier callbacks.
  if (link !== undefined) {
    check(!Object.hasOwn(keys, 'apiKey'));
    return createDirectVoice({ ...options, ...calls }, link);
  }
  const transport = createOpenAITransport({ apiKey });
  const voice = createDirectVoice({ ...options, ...calls, transport });
  const { handle, stop, settle } = voice;
  const { release, routing, settleAfterDisconnect, waitForEnd } = bindings.get(voice);
  return bind('voice', release, { handle, stop, settle }, routing, settleAfterDisconnect, waitForEnd);
}

function createDirectService(options) {
  return require('./service').createDirectService(options, worker => bindings.get(worker)?.routing);
}

function createVisitOwner(options, dependencies) {
  const owner = require('./visit-owner').createVisitOwner(options, voice => {
    const binding = bindings.get(voice);
    return binding?.role === 'voice' ? binding.release : undefined;
  }, dependencies);
  if (owner) bindings.set(owner, { role: 'owner' });
  return owner;
}

function isVisitOwner(owner) {
  return bindings.get(owner)?.role === 'owner';
}

function createDemoLine(options, dependencies) {
  const line = require('./demo-line').createDemoLine(options, entry => {
    const snapshot = { ...entry };
    const owner = createVisitOwner({ enabled: true, visits: [snapshot] }, dependencies);
    const { voice } = snapshot;
    const target = bindings.get(voice)?.line;
    check(target);
    return { ...target, owner, voice };
  });
  if (line) bindings.set(line.owner, { role: 'owner' });
  return line;
}

/**
 * Bind one separate worker to the same approved assignment. The display
 * accepts only the authenticated tablet's existing scope and link contract.
 * No caller-provided operation, destination, call ID or request projection.
 */
function createVisitDelivery(options = {}, dependencies) {
  return deliveryRole(options, dependencies, false);
}

// Read-only, current-visit operations view. No report publication or export.
function createVisitAnalytics(options = {}, dependencies) {
  return deliveryRole(options, dependencies, true);
}

function deliveryRole(options, dependencies, analytics) {
  if (options.enabled !== true) return undefined;
  for (const name of ['carrier', 'policy', 'transport', 'webhookSecret', 'readCall', 'endCall']) {
    check(!Object.hasOwn(options, name));
  }
  const { effects, keySecret, mailFrom, qaMailbox, submit, authenticateArrival, readInbox, origin } = options;
  if (analytics) check(!submit && !authenticateArrival && !readInbox);
  const { visit, intake, guard, carrier, within, timeoutMs, now } = context(options, deliveryVisit(options));
  const { selection, plan, mode } = visit;
  const settings = { enabled: true, effects, keySecret, mailFrom, qaMailbox, timeoutMs, now, mode,
    confirmCurrent: intake.confirmCurrent, ...(submit && { submit }), ...(readInbox && { readInbox }),
    ...(authenticateArrival && { authenticateArrival }), ...(origin !== undefined && { origin }) };
  const worker = createDirectDelivery(settings, dependencies);
  if (analytics) {
    const { projectDirectDemo } = require('../sales-demo/analytics-projection');
    return Object.freeze({ readAnalytics: () => within(async signal => {
      const { row, usage } = await intake.stored(signal);
      const projection = await worker.read(plan, row, signal);
      return projectDirectDemo(projection, usage, guard.current(signal));
    }, null) });
  }

  if (submit) return bind('notification', visit.release, {
    dispatch: external => within(async signal =>
      worker.dispatch(plan, (await intake.stored(signal)).row, signal), 'held', external),
  });
  if (readInbox) return Object.freeze({
    observeInbox: () => within(async signal => worker.observeInbox(plan, (await intake.stored(signal)).row, signal), null),
  });
  if (authenticateArrival) return Object.freeze({
    // The receiver authenticates the signed event before reading a request.
    receive: (raw, headers, external) => within(signal => worker.receive(plan,
      async inner => (await intake.stored(inner)).row, raw, headers, signal), null, external),
  });
  async function readResult(scope, link, external, checkInbox = false) {
    function matches() {
      check(['projectId', 'operator', 'revision'].every(k => scope[k] === selection[k])
        && same(link, JSON.parse(linkFor(scope, plan, keySecret).CONTENT)));
    }
    return within(async signal => {
      check(checkInbox === false);
      matches();
      const pending = await intake.waiting(signal);
      if (pending) {
        matches();
        await guard.verify(signal);
        return Object.freeze({ revision: selection.revision, linkedUntil: plan.route.expiresAt, ...pending });
      }
      const { row } = await intake.stored(signal);
      const projection = await worker.read(plan, row, signal);
      matches();
      return Object.freeze({ ...projection, revision: selection.revision });
    }, null, external);
  }
  readResult.requireCurrent = () => guard.current(AbortSignal.timeout(timeoutMs));
  // The tablet's final link and operator journal lookups can outlive Stop.
  readResult.recheck = (external, original) => within(async signal => {
    check(original?.revision === selection.revision);
    if (original.request) return worker.read.recheck(original.request, signal);
    // Never turn a changed request, refusal or hangup into a new waiting
    // state during a slow tablet read.
    const pending = await intake.waiting(signal);
    return pending !== null && same(original, { revision: selection.revision, linkedUntil: plan.route.expiresAt, ...pending });
  }, false, external);
  return Object.freeze({ readResult: Object.freeze(readResult) });
}

// One private invocation for either completion order or an explicit cold
// reconciliation. Only the original sender can consume its durable claim.
// No webhook, browser or incoming SIP field can invoke this operation.
function createVisitReconciler(voice, notification) {
  const source = bindings.get(voice);
  const sender = bindings.get(notification);
  check(source?.role === 'voice' && sender?.role === 'notification' && source.release === sender.release);
  async function deliver(request) {
    if (request !== 'stored' && request !== 'reconciled') return { request: 'held', delivery: 'held' };
    return { request, delivery: await notification.dispatch() };
  }
  // An explicit private wake-up can start on either terminal observation.
  // The sender runs at most once per invocation, outside the evidence wait.
  const reconcile = async () => deliver(await voice.settle());
  reconcile.afterDisconnect = async () => deliver(await source.settleAfterDisconnect());
  // Explicit private opt-in, outside the HTTP path. The same worker must
  // own the Live session. Never retry delivery from a timer or webhook.
  if (source.waitForEnd) reconcile.arm = async (...args) => {
    try {
      if (!args.length && await source.waitForEnd()) return await reconcile.afterDisconnect();
    } catch { /* Unknown result requires private reconciliation. */ }
    return { request: 'held', delivery: 'held' };
  };
  return Object.freeze(reconcile);
}

function createDirectTerminalJob(options = {}, keys, offline) {
  if (options.enabled !== true) return undefined;
  return require('./terminal-job').terminalJob(options, keys, offline, context, bindings.get(options.notification));
}

module.exports = { createDirectVoice, createDirectHost, createDirectService, createDemoLine, createDirectTerminalJob, createVisitDelivery,
  createVisitAnalytics, createVisitReconciler, createVisitOwner, isVisitOwner };
