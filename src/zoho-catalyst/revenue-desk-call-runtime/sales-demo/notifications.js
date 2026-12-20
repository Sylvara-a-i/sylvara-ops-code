'use strict';

const timers = require('node:timers/promises');
const { check } = require('./ledger');
const { officeReference } = require('./catalyst-effect-records');
const { exact } = require('./evidence');
const { identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { createDemoMailEnvelope, bounded } = require('../launch-catch-handoff');

// Only the active winning worker can hand this exact packet to the private
// sender. A restored claim or a copy of the signed message cannot do so.
const aliasDispatch = new WeakMap();

function takeAliasDispatch(packet, options, visitKey) {
  const guard = aliasDispatch.get(packet);
  aliasDispatch.delete(packet);
  check(guard && guard.options === options && guard.visitKey === visitKey);
  return guard.recheck;
}

function notification(plan, row, config) {
  const { keySecret, qaMailbox, mailFrom } = config;
  const { binding } = plan.route;
  const { operationKey, payloadDigest, evidenceKey } = row;
  const report = JSON.parse(row.report);
  check(report.action === 'internal_review' && report.urgency === 'routine'
    && report.callbackConfirmed && report.fit === 'in_area');
  const { issue, serviceAddress, callbackNumber } = report;
  const prepare = createDemoMailEnvelope({ keySecret, qaMailbox, mailFrom, binding }, evidenceKey);
  const base = prepare({ operationKey, binding, payloadDigest, intake: { issue, serviceAddress, callbackNumber } });
  const message = Object.freeze({ ...base, content: [plan.companyName, report.callerName, report.summary, base.content,
    ...(report.requestedAction ? ['Requested next action: ' + report.requestedAction] : []),
    report.service + ' · Routine · In service area', 'Internal review only. No callback or dispatch.'].join('\n') });
  const messageKey = keyedDigest(keySecret, 'demo-envelope/1', [operationKey, payloadDigest, JSON.stringify(message)]);
  return Object.freeze({ operationKey, messageKey, message });
}

async function notifyOnce(plan, row, ledger, config, {
  confirmAssignment, beforeSend, confirmDispatch, afterSend, recordAcceptance,
} = {}) {
  const { timeoutMs, now, submit } = config;
  check(!config.mailReaderOnly && typeof submit === 'function');
  const packet = notification(plan, row, config);
  const { operationKey, messageKey } = packet;
  const { payloadDigest, report } = row;
  const effects = config.telnyx?.effects;
  // A recovering worker must never create its own pending timestamp before
  // shared ownership. A loser keeps its cache empty for the winner's facts.
  const sharedFirst = effects && typeof beforeSend === 'function' && typeof afterSend === 'function';
  const guarded = sharedFirst && config.mailAliasOnly === true;
  if (guarded) check(typeof confirmDispatch === 'function');
  if (sharedFirst) check(typeof confirmAssignment === 'function');
  if (sharedFirst && !ledger.voice.mailAvailable(plan, row)) return;
  let token = sharedFirst ? null : ledger.claim(plan, row, messageKey);
  if (!sharedFirst && !token) return;
  let authorize;
  if (effects) {
    authorize = await effects.claimNotification({ operationKey, messageKey, payloadDigest, report });
    if (authorize === null) return;
    check(typeof authorize === 'function');
  }
  const winner = authorize && await authorize();
  if (effects) check(typeof winner === 'string' && /^[a-f0-9]{64}$/.test(winner));
  if (sharedFirst) {
    // Only the durable winner decides whether this request can leave the
    // private ledger. Losing the assignment spends the claim without recording
    // a send attempt. A new worker cannot inherit that decision and send.
    if (await confirmAssignment() !== true) return 'private_settlement';
    token = ledger.claim(plan, row, messageKey);
    if (!token) return;
  }
  // Pin the new local claim before any subsequent provider lookup.
  const claimedAt = guarded && ledger.current(plan).claimed;
  // Check for a tablet stop after the final storage round trip.
  if (beforeSend) await beforeSend(winner);
  let receipt = null;
  let rejection = null;
  try {
    const claimed = ledger.current(plan);
    const until = Math.min(claimed.claimed + timeoutMs, plan.route.expiresAt);
    const left = until - now();
    check(claimed.status === 'pending' && claimed.messageKey === messageKey && left > 0 && left <= timeoutMs);
    function pending() {
      ledger.active(plan);
      const live = ledger.current(plan);
      check(live.conflict === 0 && live.status === 'pending' && live.messageKey === messageKey && now() < until);
      if (guarded) check(live.operationKey === operationKey && live.claimed === claimedAt
        && live.payloadDigest === payloadDigest && live.report === report);
      return live;
    }
    const response = await bounded(() => {
      pending();
      const options = { signal: AbortSignal.timeout(left), payloadDigest,
        projectId: effects ? effects.projectId : config.mailProjectId };
      if (guarded) {
        aliasDispatch.set(packet, { options: Object.freeze(options), visitKey: plan.route.visitKey,
          async recheck(signal) {
            // A Mail Date with whole-second precision can otherwise predate
            // the winning claim. Spend only the remaining fraction after
            // credential lookup, before the final ownership and Stop reads.
            const earliest = Math.ceil(claimedAt / 1000) * 1000;
            const at = now();
            check(at >= claimedAt && earliest < until);
            if (at < earliest) await timers.setTimeout(earliest - at, undefined, { signal });
            signal.throwIfAborted();
            check(now() >= earliest);
            check(await effects.verifyNotification(pending()) === winner);
            signal.throwIfAborted();
            check(await confirmDispatch() === true);
            pending();
          } });
      }
      return submit(packet, options);
    }, left);
    exact(response, ['status', 'operationKey', 'messageKey', 'receiptRef']);
    check(now() < until && response.operationKey === operationKey
      && response.messageKey === messageKey);
    // A transport error is not a refusal. Require a correlated, definitive
    // provider rejection with its own receipt before presenting failure.
    if (response.status === 'rejected') rejection = identifier(response.receiptRef, 'rejection reference');
    if (response.status === 'accepted') receipt = identifier(response.receiptRef, 'submission reference');
  } catch { /* Reconcile by subject and full envelope. Never issue a second send. */ }
  finally { aliasDispatch.delete(packet); }
  // Record when the correlated provider response was observed. An audit
  // write may finish later, and neither time is the inbox receipt time.
  ledger.voice.transition(() => {
    ledger.settle(operationKey, token, receipt, rejection);
    if (receipt && recordAcceptance) recordAcceptance({ messageKey, at: now() });
  });
  if (effects) {
    await submissionEvidence(ledger.current(plan), config, winner, false);
    if (afterSend) await afterSend(winner);
  }
}

async function submissionEvidence(row, config, winner, readOnly) {
  const evidence = keyedDigest(config.keySecret, 'demo-mail-result/2',
    [winner, row.messageKey, row.providerRef, row.rejectionRef]);
  const store = config.telnyx.effects;
  if (readOnly) await store.verify('submission', row.operationKey, evidence);
  else await store.commit('submission', row.operationKey, evidence);
}

function readSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function reconcile(plan, row, ledger, config) {
  const { readInbox, readOffice, timeoutMs, now, signal } = config;
  signal?.throwIfAborted();
  const { operationKey, messageKey, message } = notification(plan, row, config);
  check(row.conflict === 0 && row.messageKey === messageKey && row.status && row.status !== 'failed');
  const effects = config.telnyx?.effects;
  const winner = effects && await effects.verifyNotification(row);
  if (effects && row.status !== 'pending') await submissionEvidence(row, config, winner, true);
  signal?.throwIfAborted();
  const slot = config.telnyx?.tablet && await config.beforeInbox(winner);
  if (config.telnyx?.tablet && !slot) return;
  const matches = await bounded(() => {
    // Check the same reservation at the last synchronous point before Mail.
    signal?.throwIfAborted();
    if (slot) {
      const at = now();
      check(Number.isSafeInteger(at) && at >= slot.at && at <= slot.until);
    }
    return readInbox(message.subject, {
      claimed: row.claimed, operationKey, messageKey, payloadDigest: row.payloadDigest,
      signal: readSignal(signal, timeoutMs),
    });
  }, timeoutMs);
  signal?.throwIfAborted();
  check(Array.isArray(matches) && matches.length === 1);
  const hit = matches[0];
  exact(hit, ['inboxRef', 'receivedAt', 'from', 'to', 'cc', 'bcc', 'subject', 'content']);
  const inboxRef = identifier(hit.inboxRef, 'inbox reference');
  const receivedAt = unixMillis(hit.receivedAt, 'receipt time');
  check(receivedAt >= row.claimed && receivedAt <= now()
    && (!row.inboxRef || (inboxRef === row.inboxRef && receivedAt === row.receivedAt))
    && hit.from === message.from_email && Array.isArray(hit.to) && hit.to.length === 1
    && hit.to[0] === message.to_email[0] && Array.isArray(hit.cc) && !hit.cc.length
    && Array.isArray(hit.bcc) && !hit.bcc.length && hit.subject === message.subject
    && hit.content === message.content);
  if (!row.inboxRef) {
    if (effects) await effects.commit('inbox', operationKey,
      keyedDigest(config.keySecret, 'demo-inbox/2', [winner, messageKey, inboxRef, receivedAt]), null, null, false, signal);
    signal?.throwIfAborted();
    ledger.reconcile(plan, row, inboxRef, receivedAt);
  }
  if (row.officeRef || !readOffice) return;

  // Persist the independent inbox observation even if the separate human
  // acknowledgment service is offline or returns ambiguous evidence.
  const prior = ledger.current(plan);
  const record = await officeObservation(prior, readOffice, timeoutMs, now, signal);
  if (!record) return;
  const { officeRef, acknowledgedAt } = record;
  if (effects) await effects.commit('office', operationKey,
    keyedDigest(config.keySecret, 'demo-office/2', [winner, messageKey, inboxRef, officeRef, acknowledgedAt]),
    null, { officeRef }, false, signal);
  signal?.throwIfAborted();
  ledger.reconcile(plan, prior, inboxRef, receivedAt, officeRef, acknowledgedAt);
}

// A display may verify receipt but can neither submit a message nor mark it
// acknowledged. Never pass the broader worker configuration to reconcile.
async function refreshReceipt(config, ledger, plan, row, confirmVisit, signal) {
  const { keySecret, qaMailbox, mailFrom, readInbox, telnyx, timeoutMs, now } = config;
  let closed = false;
  try {
    await reconcile(plan, row, ledger, { keySecret, qaMailbox, mailFrom, readInbox, telnyx, timeoutMs, now, signal,
      async beforeInbox(winner) {
        const slot = await telnyx.effects.reserveInboxCheck(row, winner, now, signal);
        signal?.throwIfAborted();
        closed = slot?.closed === true;
        if (slot?.until === undefined) return null;
        await confirmVisit();
        return slot;
      } });
  } catch {
    // Missing or ambiguous evidence stays unverified. The tablet must
    // recheck the current ledger and visit even after a failed lookup.
    signal?.throwIfAborted();
  }
  return closed;
}

// Checking an independently managed office record is never itself a human
// acknowledgment. Both the rehearsal and the private tablet use this contract.
async function officeObservation(prior, readOffice, timeoutMs, now, signal) {
  const { operationKey, inboxRef, receivedAt } = prior;
  check(inboxRef && receivedAt && !prior.officeRef && prior.status !== 'failed');
  const transport = readSignal(signal, timeoutMs);
  const records = await bounded(() => {
    transport.throwIfAborted();
    return readOffice(operationKey, { signal: transport });
  }, timeoutMs);
  transport.throwIfAborted();
  check(Array.isArray(records) && records.length <= 1);
  if (!records.length) return null;
  const ack = records[0];
  exact(ack, ['operationKey', 'inboxRef', 'status', 'officeRef', 'at']);
  check(ack.operationKey === operationKey && ack.inboxRef === inboxRef && ack.status === 'office_acknowledged'
    && unixMillis(ack.at, 'office time') >= receivedAt && ack.at <= now()
    && ack.officeRef !== inboxRef && ack.officeRef !== prior.providerRef);
  const officeRef = officeReference(ack.officeRef);
  return Object.freeze({ officeRef, acknowledgedAt: ack.at });
}

module.exports = { notification, notifyOnce, takeAliasDispatch, reconcile, refreshReceipt, submissionEvidence, officeObservation };
