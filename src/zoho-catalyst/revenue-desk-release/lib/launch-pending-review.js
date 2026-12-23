'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { disabled, exact, records, requireEvidence: check, Hold } = require('./carrier-evidence');
const { createLaunchAgreementReview } = require('./launch-agreement');

const manual = { ...disabled, automaticBilling: false, paidExecutionEligible: false, providerApproval: 'unverified',
  invoiceReview: 'pending', resubmit: false, deliveryAttempted: false };
const held = reason => Object.freeze({ ...manual, status: 'reconciliation_required', reason });
const money = amount => Number.isSafeInteger(amount) && amount >= 0 && !Object.is(amount, -0);

function itemize(source, agreement, batch, initial, refs, at, maxAgeMs) {
  const status = initial ? 'original_base' : 'pending_preview';
  const { mapping } = batch;
  check(exact(source, ['source', 'scope', 'status', 'complete', 'observedAtMs', 'invoiceKey', 'customerKey',
    'subscriptionKey', 'activationReference', 'agreementRef', 'basePeriod', 'usagePeriod', 'usageRevision', 'currency',
    'subtotalMinor', 'lines', 'automaticCollection', 'automaticDelivery'])
    && source.source === 'independent_readback' && source.status === status && source.complete === true
    && same(source.scope, batch.snapshot.service.scope) && source.agreementRef === agreement.agreementRef
    && source.customerKey === mapping.billingCustomerId && source.subscriptionKey === mapping.billingSubscriptionId
    && source.activationReference === mapping.activationReference && source.currency === 'USD'
    && source.automaticCollection === false && source.automaticDelivery === false
    && source.basePeriod !== batch.scenario.period && same(source.basePeriod, agreement.period)
    && timestamp(source.observedAtMs) && batch.observedAtMs <= source.observedAtMs
    && source.observedAtMs <= at && at - source.observedAtMs < maxAgeMs, 'document_unverified');
  const unique = key => {
    check(evidenceKey(key) && !refs.has(key), 'document_conflict');
    refs.add(key);
  };
  unique(source.invoiceKey);
  let total = 0;
  const items = new Map();
  for (const row of records(source.lines, 2)) {
    check(exact(row, ['lineKey', 'kind', 'period', 'quantity', 'rateMinor', 'amountMinor'])
      && !items.has(row.kind) && money(row.quantity) && row.quantity > 0 && money(row.rateMinor)
      && row.rateMinor > 0 && money(row.amountMinor) && row.amountMinor === row.quantity * row.rateMinor,
    'line_unverified');
    unique(row.lineKey);
    items.set(row.kind, row);
    total += row.amountMinor;
  }
  const base = items.get('base');
  check(money(total) && source.subtotalMinor === total && base?.quantity === 1
    && base.amountMinor === agreement.baseMinor && same(base.period, agreement.period), 'base_unverified');
  if (initial) {
    const setup = items.get('setup');
    check(source.usagePeriod === null && source.usageRevision === null && items.size === (agreement.setupMinor ? 2 : 1)
      && (!agreement.setupMinor || (setup?.quantity === 1 && setup.amountMinor === agreement.setupMinor
        && same(setup.period, agreement.period))), 'setup_unverified');
    return;
  }
  const voice = items.get('voice');
  check(!agreement.initial && agreement.setupMinor === 0 && (items.size === 1
    || (voice && same(voice.period, source.usagePeriod) && voice.rateMinor === agreement.voiceOverageMinorPerMinute)),
  'pending_usage_unverified');
  return voice?.amountMinor ?? 0;
}

/**
 * Synthetic comparison only. This model separates an initial base from a
 * following pending base and prior-period usage. It does not establish a
 * provider's timing or permissions. Record the exact closed snapshot with
 * reviewMonth before comparing. No reservation, posting or delivery here.
 */
function createLaunchPendingReview(options) {
  const { db, scope, now, maxAgeMs } = options;
  if (typeof now !== 'function' || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) {
    throw new TypeError('Bounded synthetic invoice read required.');
  }
  const terms = createLaunchAgreementReview(options);
  const ledger = createMonthlyUsageLedger(db, scope);
  const version = db.prepare('SELECT total_changes() AS localWrites, data_version AS externalWrites FROM pragma_data_version');

  return function compare(input) {
    try {
      check(!db.isTransaction && exact(input, ['closed', 'following', 'initial', 'pending']), 'evidence_unavailable');
      const at = now(), before = version.get();
      const pinned = structuredClone(input);
      const { closed, following, initial, pending } = input;
      const prior = terms.review(closed), next = terms.review(following);
      check(prior.status === 'verified' && next.status === 'verified' && prior.agreementRef === next.agreementRef
        && prior.initial === (initial !== null) && prior.period.endMs === next.period.startMs
        && closed.observedAtMs >= prior.period.endMs && closed.observedAtMs <= following.observedAtMs
        && timestamp(at) && at - closed.observedAtMs < maxAgeMs && at < next.period.endMs
        && closed.snapshot.billing.subscription.status === 'active'
        && closed.snapshot.billing.subscription.termChangeAtMs === following.snapshot.billing.subscription.termChangeAtMs
        && following.snapshot.billing.subscription.status === 'active', 'agreement_unverified');

      const refs = new Set();
      if (prior.initial) {
        itemize(initial, prior, closed, true, refs, at, maxAgeMs);
        const first = ledger.reviewInitialBase(closed, initial.invoiceKey);
        check(first.status === 'pending_invoice_review' && first.baseMinor === prior.baseMinor
          && first.usageReview === 'separate', 'initial_unverified');
      }
      const listed = itemize(pending, next, following, false, refs, at, maxAgeMs);
      check(same(pending.usagePeriod, prior.period) && pending.usagePeriod !== closed.scenario.period,
        'pending_usage_unverified');
      const month = ledger.reviewUnpostedMonth(closed, pending.invoiceKey,
        { revision: pending.usageRevision, overageMinor: listed }, following);
      const voice = month.allowanceScenario?.voice;
      check(month.status === 'pending_invoice_review' && month.currency === 'USD'
        && same(month.period, prior.period) && voice?.holds.length === 0 && money(voice.overageMinor)
        && voice.includedUnits === prior.includedVoiceMinutes && voice.rateMinor === prior.voiceOverageMinorPerMinute
        && month.monthlyVoice.basePlusVoiceMinor === prior.baseMinor + voice.overageMinor,
      'usage_unverified');
      // Check again after the final clock read. A competing correction, a
      // changed document or an expired permission makes this preview stale.
      const end = now();
      check(timestamp(end) && end >= at && end - closed.observedAtMs < maxAgeMs && end < next.period.endMs
        && same(input, pinned) && same(before, version.get()), 'evidence_changed');
      const deltaMinor = voice.overageMinor - listed;
      const adjustment = month.holds.includes('late_usage_review') || month.holds.includes('usage_correction_review');
      if (deltaMinor && !adjustment) return held('unexplained_usage');
      // A document can change identity without changing any totals.
      // Keep the comparison revision independent of read times and line order.
      const document = row => row && [row.invoiceKey, row.status, row.subtotalMinor, row.usageRevision,
        row.lines.map(line => [line.lineKey, line.kind, line.quantity, line.rateMinor,
          line.period.startMs, line.period.endMs]).sort(([a], [b]) => a < b ? -1 : 1)];
      const comparisonRevision = createHash('sha256').update(JSON.stringify(['pending-voice/1', prior.agreementRef,
        month.previewRevision, document(initial), document(pending)])).digest('hex');
      return Object.freeze({ ...manual, status: adjustment ? 'adjustment_review' : 'synthetic_match',
        usagePeriod: prior.period, pendingBasePeriod: next.period, baseMinor: prior.baseMinor,
        originalSetupMinor: prior.setupMinor, excessMinutes: month.monthlyVoice.excessMinutes,
        closedUsageMinor: voice.overageMinor, closedBasePlusUsageMinor: month.monthlyVoice.basePlusVoiceMinor,
        pendingSubtotalMinor: pending.subtotalMinor, adjustmentPreviewMinor: deltaMinor,
        usagePreviewRevision: month.previewRevision, comparisonRevision });
    } catch (error) { return held(error instanceof Hold ? error.message : 'evidence_unavailable'); }
  };
}

module.exports = { createLaunchPendingReview };
