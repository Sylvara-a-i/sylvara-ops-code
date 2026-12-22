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
const RESEND_ACCESS = 'report-resend-receipt-access-v1';
const RESEND_ARRIVAL = 'report-resend-inbox-observation-v1';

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

function checkInitial(delivery) {
  const { provider, ...dispatch } = validState(delivery.state);
  requireProof(dispatch.phase === 'provider_accepted' && dispatch.mode === 'initial'
    && dispatch.createdAt === dispatch.confirmBy && dispatch.createdAt <= provider.acceptedAt
    && same(delivery.origin.state, { ...dispatch, phase: 'dispatch_started' }));
}

// The controller rotates the claim token at confirmation and retains
// that exact dispatch identity on acceptance.
function checkResend(delivery, initial) {
  checkInitial(initial);
  const prior = initial.state, confirmation = validState(delivery.origin.state);
  const { provider, ...dispatch } = delivery.state;
  const { snapshot, createdAt, confirmBy } = dispatch;
  requireProof(dispatch.mode === 'resend' && same(prior.snapshot.binding, snapshot.binding)
    && prior.snapshot.nativeRelationshipEvidenceSha256 === snapshot.nativeRelationshipEvidenceSha256
    && prior.provider.acceptedAt <= createdAt
    && prior.provider.messageReferenceDigest !== provider.messageReferenceDigest
    && createdAt < confirmBy && confirmBy === Math.min(createdAt + 900000, snapshot.recipient.expiresAt)
    && new Set([prior.claimToken, confirmation.claimToken, dispatch.claimToken]).size === 3
    && same(confirmation, { ...dispatch, phase: 'confirmation', claimToken: confirmation.claimToken })
    && same(delivery.previous.state, { ...dispatch, phase: 'dispatch_started' }));
}

// Only the selected operation's one upload and receipt can establish the attachment.
function checkDelivery(rows, snapshot, selected, now) {
  const [delivery, claim, uploaded, initial] = rows;
  const state = validState(delivery.state);
  const { provider } = state;
  const { binding, recipient, report } = snapshot;
  const { operationKey, senderDigest, messageReferenceDigest } = selected;
  const start = claim.state;
  const { acceptedAt, fileId, ...rest } = uploaded.state;
  projection(start);
  projection(uploaded.state);
  if (initial) checkResend(delivery, initial);
  else checkInitial(delivery);
  requireProof(state.phase === 'provider_accepted' && same(state.snapshot, snapshot)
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

function matchArrival(facts, snapshot, selected, uploadedAt, resend) {
  const observations = facts.approval;
  requireProof(Array.isArray(observations) && observations.length <= 1);
  if (!observations.length) return null;
  const [{ receivedAt, receiptDigest }] = observations;
  // A recovered send acknowledgment may post after inbox arrival. The
  // independently stored upload receipt necessarily precedes the send.
  const expected = { status: 'received', operationKey: selected.operationKey,
    senderDigest: selected.senderDigest, recipientAddressDigest: sha(snapshot.recipient.address),
    documentSha256: snapshot.report.summary.documentSha256, recipientCount: 1, attachmentCount: 1, receivedAt };
  if (resend) {
    // The recipient reader hashes its own message and the canonical observation
    // without receiptDigest. Identical attachments can belong to separate sends.
    const { inboxMessageDigest } = observations[0];
    requireProof(hash(inboxMessageDigest) && inboxMessageDigest !== selected.messageReferenceDigest);
    Object.assign(expected, { inboxMessageDigest, messageReferenceDigest: selected.messageReferenceDigest });
    requireProof(receiptDigest === sha(canonicalJson(expected)));
  }
  requireProof(Number.isSafeInteger(receivedAt) && receivedAt >= uploadedAt && receivedAt <= facts.observedAt
    && hash(receiptDigest) && receiptDigest !== selected.messageReferenceDigest
    && same(observations[0], { ...expected, receiptDigest }));
  return receivedAt;
}

/** Private, read-only Development comparison. No inbox search, sender,
 * recovery command, CRM transition or customer-facing endpoint. */
async function reviewReportReceipt(options, resend) {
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
      // Two passes, two queries per key. A resend adds the initial operation
      // and a second signed inbox check. Snapshot and storage retain their own budgets.
      source_read: resend ? 6 : 5, report_run_read: resend ? 16 : 12, analytics_read: 0, workdrive_read: 0,
      checkpoint_write: 0, workdrive_write: 0, report_run_write: 0,
    } });
    const attempt = budget.signal;
    function active() {
      budget.assertActive();
      return last;
    }
    async function access(stage) {
      const facts = await readSignedReview(resend ? RESEND_ACCESS : ACCESS, stage, readAccess, accessKey, budget, active);
      requireProof(same(facts.approval, selected));
      active();
    }
    async function inspect() {
      active();
      budget.consume('source_read');
      const raw = await readSnapshot({ dealId: selected.dealId, signal: attempt });
      const snapshot = validateSnapshot(raw, active());
      const initialKey = initialDeliveryKey(snapshot);
      requireProof(snapshot.binding.dealId === selected.dealId
        && (resend ? initialKey !== selected.operationKey : initialKey === selected.operationKey)
        && sha(canonicalJson(snapshot)) === selected.snapshotDigest);
      if (snapshot.recipient.expiresAt < expiresAt) {
        expiresAt = snapshot.recipient.expiresAt;
        // Interrupt a pending private read even when its adapter is stalled.
        recipientTimer = setTimeout(budget.close, Math.min(duration, expiresAt - active()));
      }
      const { claim, receipt } = attachmentKeys(selected);
      const targets = [[selected.operationKey, resend ? 3 : 2], [claim, 1], [receipt, 1]];
      if (resend) targets.push([initialKey, 2]);
      const rows = [], ids = [];
      for (const [key, version] of targets) {
        active();
        const row = structuredClone(await get(key, { signal: attempt, budget, includeOrigin: version > 1 }));
        requireProof(row?.key === key && row.storageRevision === REPORT_SUCCESSOR_REVISION
          && row.version === version);
        ids.push(row.rowId);
        if (version > 1) ids.push(row.origin?.rowId);
        if (version === 3) ids.push(row.previous?.rowId);
        rows.push(row);
      }
      requireProof(ids.every(id => typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id))
        && new Set(ids).size === ids.length);
      checkDelivery(rows, snapshot, selected, active());
      return { snapshot, rows };
    }
    async function compare() {
      active();
      await access('open');
      const before = await inspect();
      const { snapshot, rows } = before;
      active();
      const arrival = await readSignedReview(resend ? RESEND_ARRIVAL : ARRIVAL, 'inbox', readReceipt, receiptKey, budget, active);
      const receivedAt = matchArrival(arrival, snapshot, selected, rows[2].state.acceptedAt, resend);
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
      if (resend) {
        const fresh = await readSignedReview(RESEND_ARRIVAL, 'inbox-recheck', readReceipt, receiptKey, budget, active);
        requireProof(same(fresh.approval, arrival.approval));
      }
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

// The entry point fixes the permitted operation and signature purposes.
const reviewInitialReportReceipt = options => reviewReportReceipt(options, false);
const reviewConfirmedResendReceipt = options => reviewReportReceipt(options, true);
module.exports = { reviewInitialReportReceipt, reviewConfirmedResendReceipt };
