'use strict';

const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { directVisit } = require('./visit');
const { context, deliveryContext, createVisitDisplay, createVisitSender, createVisitReceiver } = require('./visit-context');
const { webhookKey } = require('./openai-protocol');
const { createSupervision } = require('./supervision');
const { refusal } = require('./twilio');
const { createWebhooks } = require('./webhooks');
const { createTwilioTransport } = require('./twilio-transport');

const bindings = new WeakMap();
function bind(role, release, operations, routing, settleAfterDisconnect, waitForEnd) {
  bindings.set(operations, { role, release, routing, settleAfterDisconnect, waitForEnd });
  return Object.freeze(operations);
}

/**
 * Private, per-assignment worker. The trusted host chooses the assignment
 * from a pinned endpoint and account before looking at any call metadata.
 * No HTTP listener, credential discovery, mail sender or default activation.
 */
function createDirectVoice(options = {}, link) {
  if (options.enabled !== true) return undefined;
  const { webhookSecret, transport, readCall, endCall, effects, carrierReceivedAt } = options;
  if (link === undefined) check(typeof transport?.request === 'function' && typeof transport?.attach === 'function');
  else check(!Object.hasOwn(options, 'transport'));
  check([readCall, endCall, effects?.commit, effects?.recordProgress]
    .every(fn => typeof fn === 'function'));
  webhookKey(webhookSecret).fill(0);
  const scope = context(options, directVisit(options));
  const { visit, guard, carrier, intake, within, timeoutMs } = scope;
  // Only the split host handles a handset witness or a post-close review.
  if (visit.review.conversation || visit.review.handset) check(link !== undefined);
  check(visit.review.applyParentLimit ? typeof options.limitParent === 'function' : !Object.hasOwn(options, 'limitParent'));
  const control = createSupervision(scope, options);
  const { stopped, stop } = control;

  async function incoming(request, ingress) {
    const { verifyIncoming, createOpenAISession } = require('./openai-session');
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
      control.watch(binding, began, started);
      return 'attached';
    }, 'held', ingress);
    if (session && result !== 'attached') await stop();
    return result;
  }

  async function twilio(step, request, ingress) {
    const denied = refusal(step);
    // Timestamp ingress before even the first asynchronous read. Slow
    // approval or storage must not turn early input into valid consent.
    let receivedAt;
    try {
      const at = guard.current(AbortSignal.timeout(timeoutMs));
      // A fresh Advanced I/O invocation may have spent part of this same
      // deadline authenticating the body and opening the original line.
      receivedAt = carrierReceivedAt === undefined ? at : carrierReceivedAt;
      check(Number.isSafeInteger(receivedAt) && receivedAt >= visit.plan.route.opensAt
        && receivedAt <= at && at - receivedAt < timeoutMs);
    } catch { return denied; }
    const xml = await within(async signal => {
      const packet = await request;
      guard.current(signal);
      check(!stopped() || ['leg', 'exit', 'closed'].includes(step));
      return carrier.handle(step, packet, signal, receivedAt);
    }, denied, ingress);
    // Stop is synchronous here even while its durable veto is in flight.
    return stopped() ? denied : xml;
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
  for (const field of ['readCall', 'endCall', 'limitParent', 'transport', 'submit', 'readInbox', 'authenticateArrival']) {
    check(!Object.hasOwn(options, field));
  }
  const { apiKey, reader, controller } = keys;
  const carrier = Object.freeze({ ...options.carrier });
  const calls = createTwilioTransport({ accountSid: carrier.accountSid, reader, controller,
    ...(carrier.applyParentLimit === true && { parentLimitSeconds: carrier.parentBudgetSeconds }) });
  // A Catalyst-only worker receives no OpenAI command credential. Its
  // private control path is separate from public signed carrier callbacks.
  if (link !== undefined) {
    check(!Object.hasOwn(keys, 'apiKey'));
    return createDirectVoice({ ...options, carrier, ...calls }, link);
  }
  const { createOpenAITransport } = require('./openai-transport');
  const transport = createOpenAITransport({ apiKey });
  const voice = createDirectVoice({ ...options, carrier, ...calls, transport });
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

// Only the split call authority can receive private operator actions. An
// operator grant has a distinct URL and credential, even on a shared host.
function createVisitControl(options = {}, dependencies) {
  if (options.enabled !== true) return undefined;
  exact(options, ['enabled', 'assignment', 'voice', 'link']);
  const { assignment, voice, link } = options;
  // A one-off receiver has no predecessor proof and cannot admit a successor.
  const initial = { assignment, voice, operatorLink: link };
  return createDemoLine({ enabled: true, initial }, dependencies).operatorHandle;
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
  if (line?.operatorHandle) {
    // Pin the first worker's listener budgets and canonical addresses. A
    // successful advance already requires the same three URLs on its successor.
    const { voice, operatorLink } = options.initial;
    const { scope, routing, channel } = bindings.get(voice).line;
    bindings.set(line, { endpoints: Object.freeze({ carrier: routing.base, control: channel,
      operator: operatorLink.url, timeoutMs: scope.timeoutMs, operatorTimeoutMs: operatorLink.timeoutMs }) });
  }
  return line;
}

function createAuthorityEndpoints(options) {
  return require('./authority-endpoints').createAuthorityEndpoints(options, line => bindings.get(line)?.endpoints);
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
  const { submit, authenticateArrival, readInbox } = options;
  if (analytics) check(!submit && !authenticateArrival && !readInbox);
  else if (!submit && !authenticateArrival && !readInbox) return createVisitDisplay(options, dependencies);
  if (submit) {
    const { release, dispatch } = createVisitSender(options, dependencies);
    return bind('notification', release, { dispatch });
  }
  if (authenticateArrival) {
    const { receive } = createVisitReceiver(options, dependencies);
    return Object.freeze({ receive });
  }
  const { visit, intake, guard, within, worker } = deliveryContext(options, dependencies);
  const { plan } = visit;
  if (analytics) {
    const { projectDirectDemo } = require('../sales-demo/analytics-projection');
    return Object.freeze({ readAnalytics: () => within(async signal => {
      const { row, usage } = await intake.stored(signal);
      const projection = await worker.read(plan, row, signal);
      return projectDirectDemo(projection, usage, guard.current(signal));
    }, null) });
  }

  if (readInbox) return Object.freeze({
    observeInbox: () => within(async signal => worker.observeInbox(plan, (await intake.stored(signal)).row, signal), null),
  });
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
  return require('./terminal-job').terminalJob(options, keys, offline, bindings.get(options.notification));
}

module.exports = { createDirectVoice, createDirectHost, createDirectService, createDemoLine, createAuthorityEndpoints,
  createDirectTerminalJob, createVisitDelivery,
  createVisitAnalytics, createVisitReconciler, createVisitOwner, createVisitControl, isVisitOwner };
