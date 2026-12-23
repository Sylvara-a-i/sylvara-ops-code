'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { createLaunchAgreementReview } = require('./launch-agreement');
const { disabled, exact } = require('./carrier-evidence');

const levels = [null, 'approaching', 'reached', 'passed'];
const result = (status, level = null) => Object.freeze({ ...disabled, automaticBilling: false,
  deliveryAttempted: false, providerApproval: 'unverified', status, level });
const held = result('reconciliation_required');

function levelFor(durationMs, minutes, basisPoints) {
  const used = BigInt(durationMs), allowance = BigInt(minutes) * 60000n;
  if (used > allowance) return 3;
  if (used === allowance) return 2;
  return used * 10000n >= allowance * BigInt(basisPoints) ? 1 : 0;
}

// Exact connected time may be known before a fractional billing rule exists.
// An invoice dispute, missing endpoint or incomplete read cannot use this exception.
function verifiedTime(month, agreement) {
  const voice = month.allowanceScenario?.voice;
  const duration = month.monthlyVoice?.durationMs;
  if (!voice || !same(month.period, agreement.period) || !Number.isSafeInteger(duration) || duration < 0
    || duration !== voice.knownDurationMsSubtotal || voice.includedUnits !== agreement.includedVoiceMinutes
    || voice.rateMinor !== agreement.voiceOverageMinorPerMinute || month.invoiceItems.unobserved !== month.uniqueItems
    || month.allowanceScenario.holds.some(reason => reason !== 'fractional_voice_rounding_unresolved')) return false;
  return month.status === 'pending_invoice_review' || (month.status === 'reconciliation_required'
    && month.monthlyVoice.minutes === null && voice.holds.includes('fractional_voice_rounding_unresolved'));
}

/** Offline preview only. The caller supplies the reviewed synthetic threshold
 * for the exact accepted policy. No address, message, charge or send exists. */
function createLaunchUsageWarnings({ db, scope, policyRef, includedBusinesses, periodRule,
  warningPolicy, now, maxAgeMs }) {
  if (!exact(warningPolicy, ['status', 'policyReviewVersion', 'approachingBasisPoints'])
    || warningPolicy.status !== 'reviewed' || typeof warningPolicy.policyReviewVersion !== 'string'
    || !Number.isSafeInteger(warningPolicy.approachingBasisPoints) || warningPolicy.approachingBasisPoints <= 0
    || warningPolicy.approachingBasisPoints >= 10000 || typeof now !== 'function'
    || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new TypeError('Synthetic warning policy required.');
  const { policyReviewVersion, approachingBasisPoints } = warningPolicy;
  const agreements = createLaunchAgreementReview({ db, scope, policyRef, includedBusinesses, periodRule });
  const ledger = createMonthlyUsageLedger(db, scope);
  db.exec(`CREATE TABLE IF NOT EXISTS launch_warning_policy (
      agreement TEXT PRIMARY KEY NOT NULL, threshold INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS launch_warning_previews (
      agreement TEXT NOT NULL, period_start INTEGER NOT NULL, level INTEGER NOT NULL,
      observed_ms INTEGER NOT NULL, revision TEXT NOT NULL,
      PRIMARY KEY (agreement, period_start, level)
    ) STRICT`);
  const version = db.prepare('SELECT total_changes() AS localWrites, data_version AS externalWrites FROM pragma_data_version');
  const policy = db.prepare('SELECT threshold FROM launch_warning_policy WHERE agreement=?');

  return function preview(batch) {
    let locked = false;
    try {
      const at = now(), before = version.get();
      const saved = agreements.review(batch);
      const { agreementRef, period, includedVoiceMinutes } = saved;
      const observed = batch.observedAtMs;
      if (saved.status !== 'verified' || saved.policyReviewVersion !== policyReviewVersion
        || includedVoiceMinutes <= 0 || !timestamp(at) || observed > at || at - observed >= maxAgeMs
        || at >= period.endMs || batch.scenario.smsRecords.length || db.isTransaction) return held;
      const prior = policy.get(agreementRef);
      if (prior && prior.threshold !== approachingBasisPoints) return held;
      const pinned = structuredClone(batch);
      const month = ledger.reviewMonth(batch);
      if (!verifiedTime(month, saved)) return held;
      const stage = levelFor(month.monthlyVoice.durationMs, includedVoiceMinutes, approachingBasisPoints);
      // The ledger runs its own transaction. Reject another writer's change
      // between the two reads and this claim, even if the total is unchanged.
      const after = version.get();
      db.exec('BEGIN IMMEDIATE');
      locked = true;
      const finished = now();
      if (!timestamp(finished) || finished < at || finished >= period.endMs || finished - observed >= maxAgeMs
        || before.externalWrites !== after.externalWrites || !same(after, version.get()) || !same(batch, pinned)) return held;
      if (!prior) db.prepare('INSERT INTO launch_warning_policy VALUES (?,?)').run(agreementRef, approachingBasisPoints);
      // The agreement pins the original business, site and subscription.
      // Corrections cannot reset a level or backfill a lower warning.
      const { highest } = db.prepare(`SELECT MAX(level) AS highest FROM launch_warning_previews
        WHERE agreement=? AND period_start=?`).get(agreementRef, period.startMs);
      const create = stage > (highest ?? 0);
      if (create) db.prepare('INSERT INTO launch_warning_previews VALUES (?,?,?,?,?)')
        .run(agreementRef, period.startMs, stage, observed, month.previewRevision);
      db.exec('COMMIT');
      return create ? result('preview', levels[stage]) : result(stage ? 'suppressed' : 'below');
    } catch { return held; }
    finally { if (locked && db.isTransaction) db.exec('ROLLBACK'); }
  };
}

module.exports = { createLaunchUsageWarnings };
