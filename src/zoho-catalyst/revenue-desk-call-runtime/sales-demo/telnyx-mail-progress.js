'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { notification, submissionEvidence } = require('./notifications');
const { identifier } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

// The progress store authenticates and encrypts these three small projections.
// Its contents alone never replace the independent winning claim and effects.
function createMailProgress({ config, ledger, save, load, step, put }) {
  const { now, keySecret, telnyx: { effects } } = config;
  const current = (plan, row) => {
    check(row?.conflict === 0 && row.events === 2 && /^call_[a-f0-9]{64}$/.test(row.callKey)
      && same({ ...ledger.current(plan) }, { ...row }));
  };

  async function verifyClaim(plan, row, claim) {
    exact(claim, ['winner', 'messageKey', 'claimed']);
    const { winner, messageKey, claimed } = claim;
    check(typeof winner === 'string' && /^[a-f0-9]{64}$/.test(winner)
      && notification(plan, row, config).messageKey === messageKey
      && Number.isSafeInteger(claimed) && claimed >= plan.route.opensAt
      && claimed < plan.route.expiresAt && claimed <= now()
      && (row.status === null || (row.messageKey === messageKey && row.claimed === claimed)));
    check(await effects.verifyNotification({ ...row, messageKey }) === winner);
  }

  async function verifyResult(plan, row, claim, result) {
    exact(result, ['winner', 'messageKey', 'status', 'providerRef', 'rejectionRef', 'acceptedAt']);
    const { winner, messageKey, status, providerRef, rejectionRef, acceptedAt } = result;
    check(winner === claim.winner && messageKey === claim.messageKey
      && ['accepted', 'failed', 'uncertain'].includes(status));
    if (status === 'accepted') {
      identifier(providerRef, 'submission reference');
      check(Number.isSafeInteger(acceptedAt) && acceptedAt >= claim.claimed && acceptedAt <= now()
        && acceptedAt < plan.route.expiresAt && acceptedAt < claim.claimed + config.timeoutMs);
    } else check(providerRef === null && acceptedAt === null);
    if (status === 'failed') identifier(rejectionRef, 'rejection reference');
    else check(rejectionRef === null);
    await submissionEvidence({ operationKey: row.operationKey, messageKey, providerRef, rejectionRef },
      config, winner, true);
  }

  async function verifyInbox(row, claim, inbox, status) {
    exact(inbox, ['winner', 'messageKey', 'inboxRef', 'receivedAt']);
    const { winner, messageKey, inboxRef, receivedAt } = inbox;
    identifier(inboxRef, 'inbox reference');
    check(status !== 'failed' && winner === claim.winner && messageKey === claim.messageKey
      && Number.isSafeInteger(receivedAt) && receivedAt >= claim.claimed && receivedAt <= now());
    await effects.verify('inbox', row.operationKey,
      keyedDigest(keySecret, 'demo-inbox/2', [winner, messageKey, inboxRef, receivedAt]));
  }

  function resultOf(row, winner) {
    const accepted = step(row.callKey, 'mail_accepted');
    if (row.status === 'accepted') {
      exact(accepted, ['messageKey', 'at']);
      check(accepted.messageKey === row.messageKey);
    } else check(accepted === null);
    const { messageKey, status, providerRef, rejectionRef } = row;
    return { winner, messageKey, status, providerRef, rejectionRef, acceptedAt: accepted?.at ?? null };
  }

  async function beforeSend(plan, row, winner) {
    current(plan, row);
    const { callKey, messageKey, claimed } = row;
    check(row.status === 'pending' && row.inboxRef === null && step(callKey, 'mail_accepted') === null);
    const claim = { winner, messageKey, claimed };
    await verifyClaim(plan, row, claim);
    // A lost persistence response prevents submission. Reading a spent claim
    // can only restore evidence and must never acquire dispatch ownership.
    current(plan, row);
    await save(callKey, 'mail_claim', claim);
  }

  async function afterSend(plan, row, winner) {
    current(plan, row);
    const claim = await load(row.callKey, 'mail_claim');
    await verifyClaim(plan, row, claim);
    const result = resultOf(row, winner);
    await verifyResult(plan, row, claim, result);
    current(plan, row);
    await save(row.callKey, 'mail_result', result);
  }

  async function saveInbox(plan, row) {
    current(plan, row);
    const { callKey, messageKey, inboxRef, receivedAt } = row;
    const claim = await load(callKey, 'mail_claim');
    await verifyClaim(plan, row, claim);
    const result = await load(callKey, 'mail_result');
    if (result === null) check(row.status === 'pending');
    else {
      check(same(result, resultOf(row, claim.winner)));
      await verifyResult(plan, row, claim, result);
    }
    const inbox = { winner: claim.winner, messageKey, inboxRef, receivedAt };
    await verifyInbox(row, claim, inbox, row.status);
    current(plan, row);
    await save(callKey, 'mail_inbox', inbox);
  }

  async function restore(plan, row) {
    current(plan, row);
    const { callKey } = row;
    const [claim, result, inbox] = await Promise.all(
      ['mail_claim', 'mail_result', 'mail_inbox'].map(stage => load(callKey, stage)));
    if (claim === null) {
      check(result === null && inbox === null && row.status === null && step(callKey, 'mail_accepted') === null);
      current(plan, row);
      return row;
    }
    await verifyClaim(plan, row, claim);
    if (result !== null) await verifyResult(plan, row, claim, result);
    const status = result?.status ?? 'pending';
    if (inbox !== null) await verifyInbox(row, claim, inbox, status);
    const { messageKey, claimed } = claim;
    const accepted = status === 'accepted' ? { messageKey, at: result.acceptedAt } : null;
    return ledger.voice.restoreMail(plan, row, {
      messageKey, claimed, status, providerRef: result?.providerRef ?? null,
      rejectionRef: result?.rejectionRef ?? null, inboxRef: inbox?.inboxRef ?? null, receivedAt: inbox?.receivedAt ?? null,
    }, () => {
      const existing = step(callKey, 'mail_accepted');
      if (accepted && existing === null) put(callKey, 'mail_accepted', accepted);
      check(same(step(callKey, 'mail_accepted'), accepted));
    });
  }

  return Object.freeze({ beforeSend, afterSend, restore, saveInbox });
}

module.exports = { createMailProgress };
