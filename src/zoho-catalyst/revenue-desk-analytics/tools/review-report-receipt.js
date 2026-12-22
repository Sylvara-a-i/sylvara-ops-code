'use strict';

const { createHash, KeyObject } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { canonicalJson } = require('../functions/analytics_sync/lib/facts');
const { createReportAttemptBudget } = require('../functions/analytics_sync/lib/report-attempt-budget');
const { initialDeliveryKey, validState, validateSnapshot } = require('../functions/analytics_sync/lib/report-delivery-control');
const { readSignedReview } = require('../functions/analytics_sync/lib/report-delivery-storage');
const { REPORT_SUCCESSOR_REVISION } = require('../functions/analytics_sync/lib/report-successor-store');
const { attachmentKeys, projection } = require('../functions/analytics_sync/lib/report-mail-sender');

const sha = data => createHash('sha256').update(data).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ACCESS = 'report-receipt-access-v1';
const ARRIVAL = 'report-inbox-observation-v1';

function hold() {
  throw Object.assign(new Error('Report receipt review held.'), { code: 'REPORT_RECEIPT_HELD' });
}

function requireProof(ok) { if (!ok) hold(); }

function signer(key) {
  requireProof(key instanceof KeyObject && key.type === 'public' && key.asymmetricKeyType === 'ed25519');
  return sha(key.export({ type: 'spki', format: 'der' }));
}

function validateSelection(selection, accessKey, receiptKey) {
  const { environment, dealId, operationKey, snapshotDigest, senderDigest, messageReferenceDigest,
    receiptKeyDigest, verifiedAt, expiresAt } = selection;
  requireProof(Object.keys(selection).length === 9 && environment === 'development'
    && typeof dealId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(dealId)
    && [operationKey, snapshotDigest, senderDigest, messageReferenceDigest].every(hash)
    && receiptKeyDigest === signer(receiptKey) && receiptKeyDigest !== signer(accessKey)
    && Number.isSafeInteger(verifiedAt) && Number.isSafeInteger(expiresAt)
    && verifiedAt > 0 && verifiedAt < expiresAt);
}

// Require the same single upload claim, file receipt and accepted initial
// operation. A later edition or a resend has its own evidence and cannot
// recover the original by matching an address or a subject alone.
function checkDelivery(rows, snapshot, selected, now) {
  const [delivery, claim, uploaded] = rows;
  const state = validState(delivery.state);
  const { provider, ...dispatch } = state;
  const { binding, recipient, report } = snapshot;
  const { operationKey, senderDigest, messageReferenceDigest } = selected;
  const start = claim.state;
  const { acceptedAt, fileId, ...rest } = uploaded.state;
  projection(start);
  projection(uploaded.state);
  requireProof(state.phase === 'provider_accepted' && state.mode === 'initial'
    && state.createdAt === state.confirmBy && same(state.snapshot, snapshot)
    && same(delivery.origin.state, { ...dispatch, phase: 'dispatch_started' })
    && provider.messageReferenceDigest === messageReferenceDigest && provider.acceptedAt <= now
    && state.createdAt <= start.createdAt && acceptedAt <= provider.acceptedAt
    && start.phase === 'upload_started' && uploaded.state.phase === 'uploaded' && typeof fileId === 'string'
    && same({ ...rest, phase: 'upload_started' }, start)
    && start.operationKey === operationKey && start.senderDigest === senderDigest
    && start.documentSha256 === report.summary.documentSha256
    && start.contactId === binding.contactId && start.recipientVerificationDigest === recipient.verificationDigest
    && same(start.identity, Object.fromEntries(['clientId', 'deploymentId', 'periodStart', 'periodEnd']
      .map(name => [name, binding[name]]))));
}

function matchArrival(facts, snapshot, selected, uploadedAt) {
  const observations = facts.approval;
  requireProof(Array.isArray(observations) && observations.length <= 1);
  if (!observations.length) return null;
  const [{ receivedAt, receiptDigest }] = observations;
  // A recovered send acknowledgment may post after inbox arrival. The
  // independently stored upload receipt necessarily precedes the send.
  requireProof(Number.isSafeInteger(receivedAt) && receivedAt >= uploadedAt && receivedAt <= facts.observedAt
    && hash(receiptDigest) && receiptDigest !== selected.messageReferenceDigest
    && same(observations[0], { status: 'received', operationKey: selected.operationKey,
      senderDigest: selected.senderDigest, recipientAddressDigest: sha(snapshot.recipient.address),
      documentSha256: snapshot.report.summary.documentSha256, recipientCount: 1, attachmentCount: 1,
      receiptDigest, receivedAt }));
  return receivedAt;
}

/** Private, read-only Development comparison. No inbox search, sender,
 * recovery command, CRM transition or customer-facing endpoint. */
async function reviewInitialReportReceipt(options) {
  let budget, recipientTimer;
  try {
    const { accessKey, receiptKey, readAccess, readReceipt, readSummary, readSnapshot, store,
      now = Date.now, signal, timeoutMs = 15000 } = options;
    const selected = structuredClone(options.selection);
    validateSelection(selected, accessKey, receiptKey);
    const readers = [readAccess, readReceipt, readSummary, readSnapshot, store.get];
    requireProof(readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30000);
    const get = store.get.bind(store);
    const deadline = performance.now() + timeoutMs;
    let last = selected.verifiedAt, expiresAt = selected.expiresAt;
    // Also guard each physical query within a logical ReportRuns lookup.
    function clock() {
      const at = now();
      requireProof(Number.isSafeInteger(at) && at >= last && at < expiresAt && performance.now() < deadline);
      last = at;
      return at;
    }
    const duration = Math.min(timeoutMs, expiresAt - clock());
    budget = createReportAttemptBudget({ signal, now: clock, timeoutMs: duration, limits: {
      source_read: 5, report_run_read: 12, analytics_read: 0, workdrive_read: 0,
      checkpoint_write: 0, workdrive_write: 0, report_run_write: 0,
    } });
    const attempt = budget.signal;
    function active() {
      budget.assertActive();
      return last;
    }
    async function access(stage) {
      const facts = await readSignedReview(ACCESS, stage, readAccess, accessKey, budget, active);
      requireProof(same(facts.approval, selected));
      active();
    }
    async function inspect() {
      active();
      budget.consume('source_read');
      const raw = await readSnapshot({ dealId: selected.dealId, signal: attempt });
      const snapshot = validateSnapshot(raw, active());
      requireProof(snapshot.binding.dealId === selected.dealId && initialDeliveryKey(snapshot) === selected.operationKey
        && sha(canonicalJson(snapshot)) === selected.snapshotDigest);
      if (snapshot.recipient.expiresAt < expiresAt) {
        expiresAt = snapshot.recipient.expiresAt;
        // Interrupt a pending private read even when its adapter is stalled.
        recipientTimer = setTimeout(budget.close, Math.min(duration, expiresAt - active()));
      }
      const { claim, receipt } = attachmentKeys(selected);
      const rows = [];
      for (const key of [selected.operationKey, claim, receipt]) {
        active();
        const row = structuredClone(await get(key, { signal: attempt, budget, includeOrigin: rows.length === 0 }));
        requireProof(row?.key === key && row.storageRevision === REPORT_SUCCESSOR_REVISION
          && row.version === (rows.length ? 1 : 2)
          && typeof row.rowId === 'string' && /^[1-9][0-9]{0,29}$/.test(row.rowId));
        rows.push(row);
      }
      const original = rows[0].origin?.rowId;
      requireProof(typeof original === 'string' && /^[1-9][0-9]{0,29}$/.test(original)
        && new Set([original, ...rows.map(row => row.rowId)]).size === 4);
      checkDelivery(rows, snapshot, selected, active());
      return { snapshot, rows };
    }
    async function compare() {
      active();
      await access('open');
      const before = await inspect();
      const { snapshot, rows } = before;
      active();
      const arrival = await readSignedReview(ARRIVAL, 'inbox', readReceipt, receiptKey, budget, active);
      const receivedAt = matchArrival(arrival, snapshot, selected, rows[2].state.acceptedAt);
      if (receivedAt !== null) {
        // The existing immutable-version reader owns its own WorkDrive read
        // budget. Never send it the private supporting packet or a new URL.
        active();
        const pdf = await readSummary({ snapshot: structuredClone(snapshot), signal: attempt });
        requireProof(Buffer.isBuffer(pdf) && pdf.length === rows[2].state.byteLength
          && sha(pdf) === snapshot.report.summary.documentSha256);
      }
      active();
      requireProof(same(before, await inspect()));
      await access('close');
      active();
      return Object.freeze({ inboxReceipt: receivedAt === null ? 'unknown' : 'verified', receivedAt,
        readReceipt: 'unknown', followUp: 'unknown', crmTransitionAuthorized: false, subscriptionAuthorized: false });
    }
    const cancelled = new Promise((_, reject) => attempt.addEventListener('abort', () => reject(new Error()), { once: true }));
    return await Promise.race([compare(), cancelled]);
  } catch {
    hold();
  } finally {
    clearTimeout(recipientTimer);
    budget?.close();
  }
}

module.exports = { reviewInitialReportReceipt };
