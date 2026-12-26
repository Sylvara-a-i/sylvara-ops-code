'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { bounded } = require('../launch-catch-handoff');
const { createDirectDelivery } = require('../sales-demo/direct-delivery');
const { linkFor } = require('../sales-demo/tablet-binding');
const { deliveryVisit, createVisitGuard } = require('./visit');
const { createJournal } = require('./journal');
const { createCarrier } = require('./carrier');
const { createIntake } = require('./intake');

const closureBudgetMs = timeoutMs => timeoutMs + 5000;

function context(options, visit) {
  const { effects, keySecret, timeoutMs, now } = options;
  const journal = createJournal({ effects, keySecret, release: visit.release, visit, now });
  const guard = createVisitGuard({ ...options, visit, journal });
  const carrier = createCarrier({ ...options, visit, journal, guard });
  const intake = createIntake({ ...options, visit, journal, guard, carrier });

  async function within(action, fallback, external) {
    // Only a read-only wait can span the carrier's final action. Command,
    // storage and delivery budgets, Job expiry and visit expiry stay fixed.
    const budget = action === intake.awaitClosure ? closureBudgetMs(timeoutMs) : timeoutMs;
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

// One preparation path for the reader, notification and reconciliation
// roles. The operator package never needs to import a voice transport.
function deliveryContext(options, dependencies) {
  for (const name of ['carrier', 'policy', 'transport', 'webhookSecret', 'readCall', 'endCall', 'limitParent']) {
    check(!Object.hasOwn(options, name));
  }
  const { effects, keySecret, mailFrom, qaMailbox, submit, authenticateArrival, readInbox, origin } = options;
  const { visit, intake, guard, within, timeoutMs, now } = context(options, deliveryVisit(options));
  const { mode } = visit;
  const settings = { enabled: true, effects, keySecret, mailFrom, qaMailbox, timeoutMs, now, mode,
    confirmCurrent: intake.confirmCurrent, ...(submit && { submit }), ...(readInbox && { readInbox }),
    ...(authenticateArrival && { authenticateArrival }), ...(origin !== undefined && { origin }) };
  const worker = createDirectDelivery(settings, dependencies);
  return { visit, intake, guard, within, timeoutMs, keySecret, worker };
}

// Keep the terminal Job's sender independent of carrier commands and the
// Live host. A cold sender reconstructs the full request. The same Job
// instead supplies its original comparison values for confirmCurrent.
function createVisitSender(options, dependencies) {
  check(options.submit && !options.readInbox && !options.authenticateArrival);
  const { visit, intake, within, worker } = deliveryContext(options, dependencies);
  return Object.freeze({ release: visit.release,
    dispatchJob: (external, job) => within(signal =>
      worker.dispatch(visit.plan, intake.takeJobRequest(job), signal, job), 'held', external),
    dispatch: (external, job) => within(async signal =>
      worker.dispatch(visit.plan, (await intake.stored(signal)).row, signal, job), 'held', external) });
}

// Authenticate the raw alias event before loading a request. The private
// HTTP mount must require the recorded timestamp, including on a replay.
function createVisitReceiver(options, dependencies) {
  check(options.authenticateArrival && !options.submit && !options.readInbox);
  const { visit, intake, within, worker } = deliveryContext(options, dependencies);
  return Object.freeze({ release: visit.release,
    receive: (raw, headers, external) => within(signal => worker.receive(visit.plan,
      async inner => (await intake.stored(inner)).row, raw, headers, signal), null, external) });
}

function createVisitDisplay(options = {}, dependencies) {
  if (options.enabled !== true) return undefined;
  check(!options.submit && !options.authenticateArrival && !options.readInbox);
  const { visit, intake, guard, within, timeoutMs, keySecret, worker } = deliveryContext(options, dependencies);
  const { selection, plan } = visit;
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
    if (pending === null) return false;
    const current = { revision: selection.revision, linkedUntil: plan.route.expiresAt, ...pending };
    // One monitor acknowledgment can arrive during the same tablet read.
    // Keep the conservative Wait page and its refresh action. A new read
    // must verify Ready in full before the operator ever sees that cue.
    if (original.phonePrompt === 'wait' && current.phonePrompt === 'ready') current.phonePrompt = 'wait';
    return same(original, current);
  }, false, external);
  return Object.freeze({ readResult: Object.freeze(readResult) });
}

module.exports = { context, closureBudgetMs, deliveryContext, createVisitDisplay, createVisitSender, createVisitReceiver };
