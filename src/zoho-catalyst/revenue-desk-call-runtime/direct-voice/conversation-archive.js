'use strict';

const { createCipheriv, createHash, KeyObject, randomBytes } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { minimizeConversation } = require('./conversation-text');

// The private host must supply a separate encrypted store with unique insert,
// automatic deletion and an independent exact-key read. The Live worker,
// operator, settlement Job, general journal and downstream reports get no key.
function requireArchive(archive, policy) {
  exact(archive, ['archiveRef', 'key', 'insertOnce', 'inspect']);
  check(Object.isFrozen(archive) && archive.archiveRef === policy.archiveRef
    && archive.key instanceof KeyObject && archive.key.type === 'secret' && archive.key.symmetricKeySize === 32
    && typeof archive.insertOnce === 'function' && typeof archive.inspect === 'function'
    && archive.insertOnce !== archive.inspect);
}

// Recheck the bounded projection independently. A host link proves who
// called, not that the supplied words are suitable even for private review.
function checkReview(review, seconds) {
  if (['incomplete', 'withheld'].includes(review.status)) {
    exact(review, ['status']);
    return;
  }
  exact(review, ['status', 'rows']);
  const { rows } = review;
  check(review.status === 'review_required' && Array.isArray(rows) && rows.length >= 2 && rows.length <= 256
    && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 901);
  const texts = rows.map((row, index) => {
    exact(row, ['speaker', 'startMs', 'endMs', 'text']);
    const { speaker, startMs, endMs, text } = row;
    check(speaker !== rows[index - 1]?.speaker && Number.isSafeInteger(startMs) && startMs >= 0
      && Number.isSafeInteger(endMs) && endMs >= startMs && endMs <= (seconds + 1) * 1000);
    return { speaker, text };
  });
  check(same(minimizeConversation(texts), texts.map(row => row.text)));
}

function associatedData({ reviewKey, deleteAt, reviewerRef, archiveRef }) {
  return Buffer.from(JSON.stringify(['direct-voice/fictional-qa/1', reviewKey, deleteAt, reviewerRef, archiveRef]));
}

function encrypt(archive, target, review) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', archive.key, nonce);
  cipher.setAAD(associatedData(target));
  const body = Buffer.concat([cipher.update(JSON.stringify(review)), cipher.final()]);
  const data = Buffer.concat([nonce, cipher.getAuthTag(), body]);
  const digest = createHash('sha256').update(data).digest('hex');
  return Object.freeze({ reviewKey: target.reviewKey, deleteAt: target.deleteAt, content: data.toString('base64url'), digest });
}

async function authorizeReview(scope, command, eventId, signal) {
  const { visit, journal, carrier } = scope;
  const { binding, owner } = command;
  const { session, callKey } = binding;
  const { conversation } = visit.review;
  check(visit.mode === 'qualification' && conversation && binding.release === visit.release);
  const [{ dial, decision }, [ready, screen, terminal]] = await Promise.all([
    carrier.admitted(callKey, signal),
    journal.batch(['ready', 'screen', 'terminal'].map(kind => [kind, callKey])),
  ]);
  check(decision.notice === conversation.noticeVersion && ready?.session === session && screen?.session === session
    && dial.at <= ready.at && ready.at <= screen.at && terminal?.session === session && terminal.verified === true
    && terminal.event === journal.seal('terminal', session, eventId) && terminal.reason === 'remote_hangup'
    && terminal.supplierSeconds > 0 && terminal.supplierSeconds <= visit.maxCallSeconds + 1);
  const { archiveRef, reviewerRef, deleteAt } = conversation;
  const reviewKey = journal.seal('conversation', visit.release, callKey, session,
    dial.admission.consentReceiptRef, terminal.event);
  const current = async () => {
    const { at } = await carrier.observation(callKey, signal, { binding, owner, attached: true });
    check(at < deleteAt && at >= screen.at);
  };
  await current();
  return { callKey, current, seconds: terminal.supplierSeconds,
    target: Object.freeze({ reviewKey, archiveRef, reviewerRef, deleteAt }) };
}

// Reserve the exact ciphertext digest and original deletion deadline before
// insert. A lost response leaves a cleanup obligation, never a confirmed
// review. Metadata-only dispositions have no separate copy to reconcile.
async function saveReview(scope, command, eventId, review, archive, signal) {
  const { journal } = scope;
  const { callKey, current, target, seconds } = await authorizeReview(scope, command, eventId, signal);
  checkReview(review, seconds);
  const { reviewKey } = target;
  const status = review.status;
  const record = status === 'review_required' ? encrypt(archive, target, review) : null;
  const receipt = record ? { reviewKey, status, digest: record.digest, deleteAt: record.deleteAt } : { reviewKey, status };
  check(await journal.claim('review_owner', callKey, receipt, signal));
  if (record) {
    await current();
    check(await archive.insertOnce(record, signal) === 'inserted');
    signal.throwIfAborted();
    const rows = await archive.inspect(reviewKey, signal);
    check(same(rows, [record]));
  }
  await current();
  check(await journal.record('review', callKey, receipt, signal));
  await current();
}

module.exports = { requireArchive, authorizeReview, saveReview, associatedData, checkReview };
