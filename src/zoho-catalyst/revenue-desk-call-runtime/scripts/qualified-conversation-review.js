'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { createJournal } = require('../direct-voice/journal');
const { deliveryVisit } = require('../direct-voice/visit');
const { bounded } = require('../launch-catch-handoff');
const { isAliasEffects } = require('../sales-demo/catalyst-effects');
const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { HEX } = require('../sales-demo/visit-journal');
const { readDirectConversation } = require('./review-direct-conversation');

const reference = value => typeof value === 'string' && HEX.test(value);

// Look up the original call only through its sealed visit. Never fetch the
// final intake, request, message, recording or a browser-provided call key.
async function confirmedTarget(visit, journal, effects, consentReceiptRef, current) {
  const { selection, release, review, plan: { route } } = visit;
  const { archiveRef, reviewerRef, deleteAt } = review.conversation;
  const { batch, seal } = journal;
  const permit = seal('permit', selection.projectId, selection.operator, selection.revision);
  const [owner, prepared, call, revoked] = await batch(
    ['prepare_owner', 'prepared', 'visit', 'revoked'].map(kind => [kind, permit]));
  current();
  check(same(owner, { release, visitKey: route.visitKey }) && same(prepared, owner) && revoked === null
    && call.release === release && call.callKey === 'call_' + seal('carrier', review.account, call.parentSid));
  const { callKey } = call;
  const [parent, notice, keypad, decision, dial, binding, ready, screen, terminal, claim, receipt] = await batch(
    ['parent', 'notice', 'keypad', 'consent', 'dial', 'accept', 'ready', 'screen', 'terminal', 'review_owner', 'review']
      .map(kind => [kind, callKey]));
  const at = current();
  const times = [route.opensAt, call.offeredAt, notice.at, keypad.at, decision.receivedAt, decision.at,
    dial.at, ready.at, screen.at];
  const elapsed = decision.receivedAt - keypad.at;
  check(parent === permit && times.every((t, i) => Number.isSafeInteger(t) && (!i || t >= times[i - 1]))
    && screen.at < route.expiresAt && screen.at <= at && notice.revision === route.noticeVersion
    && keypad.at >= notice.at + route.noticeDurationMs && elapsed >= route.keypadWindowMs
    && elapsed <= 2 * route.keypadWindowMs + (review.keypadCueMs ?? 0) + 5000
    && decision.disposition === 'accepted' && decision.notice === notice.revision && reference(decision.received)
    && (review.applyParentLimit ? dial.acknowledgedLimit === review.parentBudgetSeconds
      : !Object.hasOwn(dial, 'acknowledgedLimit'))
    && consentReceiptRef === seal('consent', callKey, decision));
  const { admission } = dial;
  const { carrierLegRef } = admission;
  const admissionKey = seal('admission', release, callKey, carrierLegRef, consentReceiptRef);
  check(reference(carrierLegRef) && same(admission, { provider: 'twilio', callKey, carrierLegRef, consentReceiptRef, admissionKey }));
  await effects.verify('admission', route.visitKey, admissionKey, null, admission);
  current();

  const { session, worker, webhook } = binding;
  const { supplierSeconds, event } = terminal;
  check(binding.release === release && binding.callKey === callKey && [session, worker, webhook, binding.event].every(reference)
    && ready.session === session && screen.session === session && terminal.session === session
    && terminal.verified === true && terminal.reason === 'remote_hangup' && reference(event)
    && Number.isSafeInteger(supplierSeconds) && supplierSeconds > 0 && supplierSeconds <= visit.maxCallSeconds + 1);
  const reviewKey = seal('conversation', release, callKey, session, consentReceiptRef, event);
  const { digest } = receipt;
  // Older reservations carried only a key and disposition. In both
  // formats the separate, confirmed receipt is mandatory for access.
  const reserved = { reviewKey, status: 'review_required' };
  check(reference(digest) && same(receipt, { ...reserved, digest, deleteAt })
    && (same(claim, receipt) || same(claim, reserved)));
  // The qualification uses one split worker. Require reverse ownership
  // and reject an older worker record competing with the embedded owner.
  const [original, sender, incoming, prior, accepted, attached, withdrawn, stopped, veto] = await batch([
    ['session', session], ['webhook', webhook], ['event', binding.event],
    ['live_worker', callKey], ['live_accept', callKey], ['live_attached', callKey],
    ['stop', callKey], ['control_stop', callKey], ['revoked', permit],
  ]);
  current();
  check(original === callKey && sender === session && incoming === session
    && prior === null && accepted === worker && attached === worker
    && stopped === null && withdrawn === null && veto === null);
  return Object.freeze({ archiveRef, reviewerRef, reviewKey, deleteAt, digest, supplierSeconds });
}

/**
 * Private, read-only host only. Pin the original qualification settings and
 * release outside the request. The permission reader authenticates the person
 * independently and resolves current consent for this single release.
 */
async function readQualifiedConversation(binding, external) {
  try {
    exact(binding, ['selection', 'release', 'effects', 'key', 'readPermission', 'read', 'now', 'timeoutMs']);
    const { selection, release, effects, key, readPermission, read, now, timeoutMs } = binding;
    exact(selection, ['mode', 'source', 'selected', 'selector', 'review', 'keySecret']);
    check(selection.mode === 'qualification' && isAliasEffects(effects, false)
      && typeof readPermission === 'function' && typeof read === 'function' && read !== readPermission
      && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
    const visit = deliveryVisit(selection);
    check(visit.release === release && effects.projectId === visit.selection.projectId);
    const { archiveRef, reviewerRef, deleteAt } = visit.review.conversation;
    const signal = AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]);
    const deadline = performance.now() + timeoutMs;
    let last = visit.plan.route.opensAt, until = deleteAt;
    function current() {
      signal.throwIfAborted();
      const at = now();
      check(Number.isSafeInteger(at) && at >= last && at < until && performance.now() < deadline);
      return (last = at);
    }
    const journal = createJournal({ visit, effects, keySecret: selection.keySecret, release, now: current });
    async function permission() {
      const since = current();
      const rows = await readPermission(release, signal);
      const at = current();
      check(Array.isArray(rows) && rows.length === 1);
      const [row] = rows;
      exact(row, ['release', 'archiveRef', 'reviewerRef', 'purpose', 'status', 'consentReceiptRef',
        'consentCurrent', 'observedAt', 'validUntil']);
      check(row.release === release && row.archiveRef === archiveRef && row.reviewerRef === reviewerRef
        && row.purpose === 'fictional_qa' && row.status === 'review_authorized' && row.consentCurrent === true
        && reference(row.consentReceiptRef) && Number.isSafeInteger(row.observedAt)
        && since <= row.observedAt && row.observedAt <= at && Number.isSafeInteger(row.validUntil) && at < row.validUntil);
      until = Math.min(until, row.validUntil);
      return Object.freeze({ ...row });
    }
    return await bounded(async () => {
      const { consentReceiptRef } = await permission();
      const resolve = () => confirmedTarget(visit, journal, effects, consentReceiptRef, current);
      const target = await resolve();
      let checked = false;
      async function authorize(requested) {
        check(same(requested, target));
        // Reconcile again after the archive read and before any decryption.
        if (checked) check(same(await resolve(), target));
        const grant = await permission();
        check(grant.consentReceiptRef === consentReceiptRef);
        checked = true;
        return [{ observedAt: grant.observedAt, target, purpose: grant.purpose, status: grant.status,
          receiptConfirmed: true, consentCurrent: grant.consentCurrent }];
      }
      return readDirectConversation({ target, key, read, now: current, authorize, timeoutMs }, signal);
    }, timeoutMs);
  } catch { return null; }
}

module.exports = { readQualifiedConversation };
