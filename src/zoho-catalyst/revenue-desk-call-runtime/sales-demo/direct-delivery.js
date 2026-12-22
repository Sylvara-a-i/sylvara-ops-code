'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('./ledger');
const { exact, companyPattern, line } = require('./evidence');
const { isAliasEffects } = require('./catalyst-effects');
const { notification, notifyStored, submissionEvidence, inboxObservation,
  verifyMailResult, verifyMailInbox, projectAlias } = require('./notifications');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { bounded, intakeDigest, snapshotDemoBinding, launchOperationKey } = require('../launch-catch-handoff');
// Only the existing intake normalizer and encrypted checkpoint methods are
// shared. No carrier command, call endpoint or assistant configuration.
const { intake } = require('./telnyx-intake');
const { createProgress } = require('./telnyx-progress');

const key = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function confirmedRequest(plan, row, keySecret) {
  const request = JSON.parse(row.report);
  // The private producer stores a single JSON.stringify projection. Reject
  // duplicate keys before interpreting the callback or the next action.
  check(JSON.stringify(request) === row.report);
  const { confirmedAt, callbackConfirmed, ...facts } = request;
  const { issue, serviceAddress, callbackNumber } = facts;
  check(callbackConfirmed === true && Number.isSafeInteger(confirmedAt)
    && confirmedAt >= plan.route.opensAt && confirmedAt <= row.hangupAt
    && typeof serviceAddress === 'string' && key(row.evidenceKey)
    && intakeDigest(keySecret, { issue, serviceAddress, callbackNumber }, row.evidenceKey) === row.payloadDigest);
  // Repeat the server's fit and action decision using the assigned company.
  // A persisted label alone is insufficient permission to notify.
  check(same(facts, intake(plan, { caller_name: facts.callerName, customer_type: facts.customerType,
    callback_number: callbackNumber, callback_confirmed: callbackConfirmed, service_address: serviceAddress,
    zip: serviceAddress.slice(-5), service: facts.service, issue, urgency: facts.urgency,
    summary: facts.summary, requested_action: facts.requestedAction, sensitive_data_detected: false })));
  return Object.freeze(request);
}

/**
 * Private host only. Bind one capability per worker. confirmCurrent must
 * independently recheck the exact visit, operator, admission, consent,
 * configuration, corrected callback and terminal evidence, including Stop.
 * No selector, grant or delivery mode comes from a webhook or display.
 */
function createDirectDelivery(settings = {}) {
  if (settings.enabled !== true) return undefined;
  const { effects, keySecret, mailFrom, qaMailbox, now, timeoutMs, confirmCurrent, submit,
    authenticateArrival, readInbox, mode = 'alias' } = settings;
  const roles = ['submit', 'authenticateArrival', 'readInbox'].filter(name => Object.hasOwn(settings, name));
  check(Reflect.ownKeys(settings).length === Object.keys(settings).length);
  exact(settings, ['enabled', 'effects', 'keySecret', 'mailFrom', 'qaMailbox', 'now', 'timeoutMs',
    'confirmCurrent', ...roles, ...(Object.hasOwn(settings, 'mode') ? ['mode'] : [])]);
  const alias = mode === 'alias';
  const pins = Object.entries(settings);
  check((alias || mode === 'dedicated') && roles.length <= 1 && roles.every(name => typeof settings[name] === 'function')
    && (!authenticateArrival || (alias && isAliasEffects(effects, true)))
    && (!submit || typeof effects?.claimNotification === 'function')
    && (!readInbox || (!alias && typeof effects?.reserveInboxCheck === 'function'))
    && (roles.length || isAliasEffects(effects, false))
    && typeof keySecret === 'string' && keySecret.length >= 32
    && typeof mailFrom === 'string' && typeof qaMailbox === 'string'
    && mailFrom.toLowerCase() !== qaMailbox.toLowerCase() && typeof confirmCurrent === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const config = Object.freeze({ effects, keySecret, mailFrom, qaMailbox, submit, readInbox, now, timeoutMs });
  const seal = (...values) => keyedDigest(keySecret, 'direct-demo-delivery/1', values);
  const inboxDigest = ({ winner, messageKey, inboxRef, receivedAt }) =>
    keyedDigest(keySecret, 'demo-inbox/2', [winner, messageKey, inboxRef, receivedAt]);

  async function run(plan, row, signal, action) {
    const { route, companyName } = plan;
    const { opensAt, expiresAt, visitKey } = route;
    const { hangupAt, operationKey, callKey, payloadDigest, report } = row;
    const binding = snapshotDemoBinding(route.binding);
    check(key(visitKey) && companyPattern.test(line(companyName, 96))
      && (route.purpose === undefined || route.purpose === 'synthetic_demo_qa')
      && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && expiresAt - opensAt <= 900000
      && Number.isSafeInteger(hangupAt) && hangupAt >= opensAt
      && typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey)
      && operationKey === launchOperationKey(keySecret, binding, route.journeyId)
      && typeof report === 'string' && Buffer.byteLength(report) <= 8000);
    const request = confirmedRequest(plan, row, keySecret);
    const packet = request.action === 'internal_review' ? notification(plan, row, config) : null;
    const release = seal(mode, JSON.stringify(binding), visitKey, opensAt, expiresAt, hangupAt,
      operationKey, row.evidenceKey, payloadDigest, packet?.messageKey);
    const progress = createProgress({ effects, seal, release });
    const original = JSON.stringify([plan, row]);
    let previous = hangupAt;
    function active() {
      signal.throwIfAborted();
      const at = now();
      check(pins.every(([name, value]) => settings[name] === value)
        && Number.isSafeInteger(at) && at >= previous && at < expiresAt
        && JSON.stringify([plan, row]) === original);
      previous = at;
      return at;
    }
    async function confirm() {
      active();
      check(await confirmCurrent(plan, row, signal) === true);
      active();
      return true;
    }
    await confirm();
    await effects.verify('request', operationKey, payloadDigest, report);
    active();
    const snapshot = await progress.loadMail(callKey);
    const { claim, result, inbox, office } = snapshot;
    active();
    check(office === null && (!alias || inbox === null));
    let delivery, claimed;
    if (claim === null) {
      check(result === null && inbox === null);
      // An interrupted claim can exist before its checkpoint. No display
      // may infer a fresh send right or report that it was never submitted.
      delivery = !packet ? { status: 'not_sent' }
        : alias ? { status: 'held', aliasCheckpointMissing: true } : { status: 'held' };
    } else {
      exact(claim, ['winner', 'messageKey', 'claimed']);
      const { winner, messageKey } = claim;
      check(key(winner) && packet?.messageKey === messageKey && Number.isSafeInteger(claim.claimed)
        && claim.claimed >= hangupAt && claim.claimed <= active());
      claimed = Object.freeze({ ...row, ...claim });
      check(await effects.verifyNotification(claimed) === winner);
      active();
      delivery = { status: 'pending' };
      if (result !== null) {
        await verifyMailResult(config, plan, row, claim, result);
        active();
        delivery.status = result.status;
        if (result.status === 'accepted') delivery.providerAcceptedAt = result.acceptedAt;
      }
      if (alias) {
        await projectAlias(effects, claimed, winner, delivery, active, signal);
      } else if (inbox !== null) {
        await verifyMailInbox(config, row, claim, inbox, delivery.status);
        delivery.receivedAt = inbox.receivedAt;
      } else if (active() - claim.claimed > 60000) delivery.receiptCheckClosed = true;
    }
    // A definitive rejection can overtake a pending snapshot. Recheck it
    // before accepting a receipt or exposing it on an independent display.
    async function confirmReceipt() {
      active();
      if (result === null) check(same(snapshot, await progress.loadMail(callKey)));
      await confirm();
    }
    if (delivery.sylvaraObservedAt || delivery.receivedAt) await confirmReceipt();
    else await confirm();
    return action({ plan, row, request, packet, delivery, claimed, progress, active, confirm, confirmReceipt, signal });
  }

  async function dispatch({ plan, row, packet, claimed, progress, active, confirm, signal }) {
    if (!packet) return 'not_sent';
    if (claimed) return 'replay';
    let pending, checked = false;
    const outcome = await notifyStored(plan, row, config, {
      effects, signal, eligible: () => true, confirmAssignment: confirm,
      async begin(winner, messageKey) {
        const claim = { winner, messageKey, claimed: active() };
        pending = Object.freeze({ ...row, ...claim, status: 'pending', conflict: 0 });
        check(messageKey === packet.messageKey && await effects.verifyNotification(pending) === winner);
        await confirm();
        await progress.save(row.callKey, 'mail_claim', claim, undefined, signal);
        await confirm();
        return { claimedAt: claim.claimed };
      },
      current() { active(); return pending; },
      async confirmDispatch() { checked = await confirm(); return checked; },
      async settle({ winner, messageKey, operationKey, receipt, rejection }) {
        const at = active();
        // A sender that skipped the final managed-connection guard cannot
        // assert either delivery or rejection. Preserve its spent claim.
        if (!checked) return 'held';
        const result = { winner, messageKey, status: receipt ? 'accepted' : rejection ? 'failed' : 'uncertain',
          providerRef: receipt, rejectionRef: rejection, acceptedAt: receipt ? at : null };
        await confirm();
        await submissionEvidence({ operationKey, ...result }, config, winner, false);
        await submissionEvidence({ operationKey, ...result }, config, winner, true);
        await progress.save(row.callKey, 'mail_result', result, undefined, signal);
        return result.status;
      },
    });
    return outcome ?? 'replay';
  }

  async function observeInbox({ claimed, delivery, packet, confirm, confirmReceipt, active, progress, signal }) {
    check(claimed && delivery.status !== 'failed');
    if (delivery.receivedAt) return delivery.receivedAt;
    if (delivery.receiptCheckClosed) return null;
    const { winner, messageKey, operationKey, callKey } = claimed;
    const slot = await effects.reserveInboxCheck(claimed, winner, now, signal);
    if (slot?.until === undefined) return null;
    await confirmReceipt();
    const observation = await inboxObservation(claimed, packet, { ...config, signal,
      readInbox: (subject, context) => readInbox(subject, context, active) }, slot);
    const inbox = { winner, messageKey, ...observation };
    await confirmReceipt();
    check(await effects.verifyNotification(claimed) === winner);
    await confirm();
    await effects.commit('inbox', operationKey, inboxDigest(inbox), null, null, false, signal);
    await effects.verify('inbox', operationKey, inboxDigest(inbox));
    await confirm();
    await progress.save(callKey, 'mail_inbox', inbox, undefined, signal);
    await confirm();
    return inbox.receivedAt;
  }

  async function perform(plan, row, action, external, arrival) {
    const controller = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), controller.signal, ...(external ? [external] : [])]);
    try {
      return await bounded(async () => {
        signal.throwIfAborted();
        if (!arrival) return run(plan, row, signal, action);
        // Authenticate the raw, limited event before reading the request.
        const match = await authenticateArrival(arrival.raw, arrival.headers, signal);
        return run(plan, row, signal, async ({ claimed, delivery, active, confirmReceipt }) => {
          check(claimed && delivery.aliasOnly);
          const { observedAt } = match({ claimed: claimed.claimed, operationKey: claimed.operationKey,
            expiresAt: plan.route.expiresAt });
          function current() {
            const at = active();
            check(at >= observedAt && at - claimed.claimed <= 60000);
          }
          current();
          const saved = await effects.recordAliasArrival(claimed, claimed.winner, observedAt, signal,
            async () => { await confirmReceipt(); current(); }, current);
          check(saved === observedAt && await effects.readAliasArrival(claimed, claimed.winner, signal) === observedAt);
          await confirmReceipt();
          return observedAt;
        });
      }, timeoutMs);
    } catch { throw new Error('Direct demo delivery unconfirmed.'); }
    finally { controller.abort(); }
  }

  if (submit) return Object.freeze({ dispatch: (plan, row, signal) => perform(plan, row, dispatch, signal) });
  if (readInbox) return Object.freeze({ observeInbox: (plan, row, signal) => perform(plan, row, observeInbox, signal) });
  if (authenticateArrival) return Object.freeze({ receive: (plan, row, raw, headers, signal) =>
    perform(plan, row, null, signal, { raw, headers }) });
  return Object.freeze({ read: (plan, row, signal) => perform(plan, row, ({ request, delivery }) =>
    Object.freeze({ request, delivery: Object.freeze(delivery), hangupAt: row.hangupAt,
      linkedUntil: plan.route.expiresAt, ...(plan.revision ? { revision: plan.revision } : {}) }), signal) });
}

module.exports = { createDirectDelivery };
