'use strict';

const { createDecipheriv, createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { HEX } = require('../sales-demo/visit-journal');
const { associatedData, checkReview } = require('../direct-voice/conversation-archive');

// Private reviewer only. Resolve the authenticated reviewer and the unique
// call's confirmed journal receipt outside this module. Never accept a
// browser-supplied location, key, digest, permission or clock.
async function readDirectConversation(binding, external) {
  try {
    exact(binding, ['target', 'key', 'now', 'authorize', 'read', 'timeoutMs']);
    const { key, now, authorize, read, timeoutMs } = binding;
    check(typeof now === 'function' && typeof authorize === 'function' && typeof read === 'function'
      && read !== authorize && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
    const target = Object.freeze({ ...binding.target });
    exact(target, ['archiveRef', 'reviewerRef', 'reviewKey', 'deleteAt', 'digest', 'supplierSeconds']);
    const { archiveRef, reviewerRef, reviewKey, deleteAt, digest, supplierSeconds } = target;
    check([archiveRef, reviewerRef, reviewKey, digest].every(v => typeof v === 'string' && HEX.test(v))
      && archiveRef !== reviewerRef && Number.isSafeInteger(deleteAt));
    const signal = AbortSignal.any([external, AbortSignal.timeout(timeoutMs)]);
    const until = performance.now() + timeoutMs;
    let last = 0;
    function current() {
      signal.throwIfAborted();
      const at = now();
      check(Number.isSafeInteger(at) && at > 0 && at >= last && at < deleteAt && performance.now() < until);
      last = at;
      return at;
    }
    async function eligible() {
      const since = current();
      const rows = await authorize(target, signal);
      const at = current();
      check(Array.isArray(rows) && rows.length === 1);
      const [grant] = rows;
      exact(grant, ['observedAt', 'target', 'purpose', 'status', 'receiptConfirmed', 'consentCurrent']);
      check(same(grant.target, target) && grant.purpose === 'fictional_qa' && grant.status === 'review_authorized'
        && grant.receiptConfirmed === true && grant.consentCurrent === true
        && Number.isSafeInteger(grant.observedAt) && grant.observedAt >= since && grant.observedAt <= at);
    }
    return await bounded(async () => {
      await eligible();
      const rows = await read(reviewKey, signal);
      current();
      check(Array.isArray(rows) && rows.length === 1);
      const [record] = rows;
      exact(record, ['reviewKey', 'deleteAt', 'digest', 'content']);
      check(record.reviewKey === reviewKey && record.deleteAt === deleteAt && record.digest === digest
        && typeof record.content === 'string' && record.content.length <= 90000);
      const data = Buffer.from(record.content, 'base64url');
      check(data.length > 28 && data.toString('base64url') === record.content
        && createHash('sha256').update(data).digest('hex') === digest);
      // Recheck after the potentially slow read, before decrypting any text.
      await eligible();
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(associatedData(target));
      decipher.setAuthTag(data.subarray(12, 28));
      const plain = decipher.update(data.subarray(28));
      try {
        check(decipher.final().length === 0);
        const review = JSON.parse(plain.toString('utf8'));
        checkReview(review, supplierSeconds);
        check(review.status === 'review_required');
        current();
        return Object.freeze({ status: review.status, rows: Object.freeze(review.rows.map(Object.freeze)) });
      } finally { plain.fill(0); }
    }, timeoutMs);
  } catch { return null; }
}

module.exports = { readDirectConversation };
