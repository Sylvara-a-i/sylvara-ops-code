'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { createJournal } = require('../direct-voice/journal');
const { deliveryVisit } = require('../direct-voice/visit');
const { bounded } = require('../launch-catch-handoff');
const { isAliasEffects } = require('../sales-demo/catalyst-effects');
const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { HEX } = require('../sales-demo/visit-journal');

const reference = value => typeof value === 'string' && HEX.test(value);

// A withdrawal bars access to the exchange, but cannot cancel its disposal.
// Bind the original reservation even if the archive write never acknowledged.
async function reservedKey(visit, journal, effects) {
  const { selection, release, review, plan: { route } } = visit;
  const { seal, batch } = journal;
  const permit = seal('permit', selection.projectId, selection.operator, selection.revision);
  const [prepared, call] = await batch([['prepared', permit], ['visit', permit]]);
  const { callKey } = call;
  check(same(prepared, { release, visitKey: route.visitKey }) && call.release === release
    && callKey === 'call_' + seal('carrier', review.account, call.parentSid));
  const [parent, decision, dial, binding, terminal, owner, receipt] = await batch(
    ['parent', 'consent', 'dial', 'accept', 'terminal', 'review_owner', 'review'].map(kind => [kind, callKey]));
  const consentReceiptRef = seal('consent', callKey, decision);
  const { carrierLegRef } = dial.admission;
  const admissionKey = seal('admission', release, callKey, carrierLegRef, consentReceiptRef);
  check(parent === permit && decision.disposition === 'accepted' && decision.notice === route.noticeVersion
    && reference(carrierLegRef) && same(dial.admission,
      { provider: 'twilio', callKey, carrierLegRef, consentReceiptRef, admissionKey }));
  const { session } = binding;
  check(binding.release === release && binding.callKey === callKey && reference(session)
    && terminal.session === session && terminal.verified === true && terminal.reason === 'remote_hangup'
    && reference(terminal.event) && await journal.read('session', session) === callKey);
  const reviewKey = seal('conversation', release, callKey, session, consentReceiptRef, terminal.event);
  const reserved = { reviewKey, status: 'review_required' };
  const { deleteAt } = review.conversation;
  // Older owners have no digest. Neither a missing owner nor a missing
  // confirmation proves the archive empty.
  const expected = { ...reserved, deleteAt, digest: owner.digest ?? receipt?.digest };
  check((same(owner, reserved) || (reference(expected.digest) && same(owner, expected)))
    && (receipt === null || (reference(expected.digest) && same(receipt, expected))));
  await effects.verify('admission', route.visitKey, admissionKey, null, dial.admission);
  return reviewKey;
}

/**
 * Private metadata check only. A fresh negative is an observation at one
 * instant. It cannot certify erasure, non-reappearance or backup handling.
 * No archive key, content reader, writer or browser-provided target.
 */
async function readQualifiedConversationRetention(binding, external) {
  try {
    exact(binding, ['selection', 'release', 'effects', 'readPresence', 'now', 'timeoutMs']);
    const { selection, release, effects, readPresence, now, timeoutMs } = binding;
    exact(selection, ['mode', 'source', 'selected', 'selector', 'review', 'keySecret']);
    check(selection.mode === 'qualification' && isAliasEffects(effects, false)
      && typeof readPresence === 'function' && typeof now === 'function'
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
    const visit = deliveryVisit(selection);
    check(visit.release === release && effects.projectId === visit.selection.projectId);
    const { archiveRef, deleteAt } = visit.review.conversation;
    const signal = AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]);
    const deadline = performance.now() + timeoutMs;
    let last = deleteAt;
    function current() {
      signal.throwIfAborted();
      const at = now();
      check(Number.isSafeInteger(at) && at >= last && performance.now() < deadline);
      return (last = at);
    }
    const journal = createJournal({ visit, effects, keySecret: selection.keySecret, release, now: current });
    return await bounded(async () => {
      const reviewKey = await reservedKey(visit, journal, effects);
      journal.requireRecords();
      const since = last;
      const result = await readPresence(Object.freeze({ archiveRef, reviewKey }), signal);
      journal.requireRecords();
      exact(result, ['source', 'access', 'complete', 'archiveRef', 'reviewKey', 'present', 'observedAt']);
      const { present, observedAt } = result;
      check(result.source === 'independent_readback' && result.access === 'approved' && result.complete === true
        && result.archiveRef === archiveRef && result.reviewKey === reviewKey && typeof present === 'boolean'
        && Number.isSafeInteger(observedAt) && since <= observedAt && observedAt <= last);
      return Object.freeze({ present, observedAt });
    }, timeoutMs);
  } catch { return null; }
}

module.exports = { readQualifiedConversationRetention };
