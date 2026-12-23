'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { createMonthlyUsageLedger, invoiceDocumentKeys } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { disabled, exact, records, requireEvidence: check, Hold } = require('./carrier-evidence');
const { createLaunchAgreementReview } = require('./launch-agreement');
const { compareMonthlyCalls } = require('./managed-office-review');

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
 * reviewMonth before comparing. Comparison is read-only. Explicitly retain
 * the reviewed document identities before advancing to another renewal.
 */
function createLaunchPendingReview(options) {
  const { db, scope, now, maxAgeMs } = options;
  if (typeof now !== 'function' || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) {
    throw new TypeError('Bounded synthetic invoice read required.');
  }
  const terms = createLaunchAgreementReview(options);
  const ledger = createMonthlyUsageLedger(db, scope);
  const version = db.prepare('SELECT total_changes() AS localWrites, data_version AS externalWrites FROM pragma_data_version');
  const previous = db.prepare(`SELECT renewal.owner FROM reviewed_invoice_documents renewal
    JOIN reviewed_invoice_documents earlier ON earlier.base_month=renewal.usage_month
    AND earlier.owner=renewal.owner WHERE renewal.base_month=?`);
  const owners = db.prepare(`SELECT * FROM reviewed_invoice_documents
    WHERE invoice=? OR base_month=? OR usage_month=? LIMIT 2`);

  function unrecordedDocuments(initial, pending) {
    const renewal = invoiceDocumentKeys(pending);
    if (!initial) {
      // The previous review must have identified this month's base. Missing
      // history cannot prove the same invoice was not used for an earlier fee.
      const prior = previous.get(renewal.usage);
      check(prior?.owner === renewal.owner, 'prior_review_required');
    }
    const documents = initial ? [invoiceDocumentKeys(initial), renewal] : [renewal];
    let matches = 0;
    for (const { invoice, base, usage, owner } of documents) {
      const rows = owners.all(invoice, base, usage);
      if (!rows.length) continue;
      const [row] = rows;
      check(rows.length === 1 && row.invoice === invoice && row.base_month === base
        && row.usage_month === usage && row.owner === owner, 'document_conflict');
      matches++;
    }
    // The original and first renewal are always retained together.
    check(!matches || matches === documents.length, 'document_history_incomplete');
    return matches ? [] : documents;
  }

  function inspect(input) {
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
      if (prior.initial) itemize(initial, prior, closed, true, refs, at, maxAgeMs);
      const listed = itemize(pending, next, following, false, refs, at, maxAgeMs);
      check(same(pending.usagePeriod, prior.period) && pending.usagePeriod !== closed.scenario.period,
        'pending_usage_unverified');
      const documents = unrecordedDocuments(initial, pending);
      if (prior.initial) {
        const first = ledger.reviewInitialBase(closed, initial.invoiceKey);
        check(first.status === 'pending_invoice_review' && first.baseMinor === prior.baseMinor
          && first.usageReview === 'separate', 'initial_unverified');
      }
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
      check(!deltaMinor || adjustment, 'unexplained_usage');
      // A document can change identity without changing any totals.
      // Keep the comparison revision independent of read times and line order.
      const document = row => row && [row.invoiceKey, row.status, row.subtotalMinor, row.usageRevision,
        row.lines.map(line => [line.lineKey, line.kind, line.quantity, line.rateMinor,
          line.period.startMs, line.period.endMs]).sort(([a], [b]) => a < b ? -1 : 1)];
      const comparisonRevision = createHash('sha256').update(JSON.stringify(['pending-voice/1', prior.agreementRef,
        month.previewRevision, document(initial), document(pending)])).digest('hex');
      const reviewed = Object.freeze({ ...manual, status: adjustment ? 'adjustment_review' : 'synthetic_match',
        usagePeriod: prior.period, pendingBasePeriod: next.period, baseMinor: prior.baseMinor,
        originalSetupMinor: prior.setupMinor, excessMinutes: month.monthlyVoice.excessMinutes,
        closedUsageMinor: voice.overageMinor, closedBasePlusUsageMinor: month.monthlyVoice.basePlusVoiceMinor,
        pendingSubtotalMinor: pending.subtotalMinor, adjustmentPreviewMinor: deltaMinor,
        usagePreviewRevision: month.previewRevision, comparisonRevision });
      return { reviewed, before, pinned, end, documents, durationMs: month.monthlyVoice.durationMs };
    } catch (error) { return { reviewed: held(error instanceof Hold ? error.message : 'evidence_unavailable') }; }
  }

  const compare = input => inspect(input).reviewed;

  // Compare the closed service period, never the following invoice's
  // base month. The office receives no prices or billing identifiers.
  async function withOffice(input, report) {
    const { reviewed, pinned, before, end, durationMs } = inspect(input);
    if (!pinned) return reviewed;
    try {
      const joined = await compareMonthlyCalls(report, pinned.closed);
      const agreement = terms.reviewInstallation(pinned.closed, joined.setup);
      check(agreement.status === 'verified' && agreement.agreementRef === pinned.pending.agreementRef
        && joined.connectedAiMs === durationMs, 'office_usage_unverified');
      // An independent office read can outlive either permission, an
      // allowance correction or the document snapshot used for pricing.
      const at = now();
      check(timestamp(at) && at >= end && at >= report.summary.asOf && at < joined.until
        && at - pinned.closed.observedAtMs < maxAgeMs && at < reviewed.pendingBasePeriod.endMs
        && !db.isTransaction && same(input, pinned) && same(before, version.get()), 'evidence_changed');
      return Object.freeze({ ...reviewed, officeRevision: report.revision,
        connectedCalls: joined.connectedCalls, connectedAiMs: joined.connectedAiMs });
    } catch (error) { return held(error instanceof Hold ? error.message : 'office_usage_unverified'); }
  }

  // A separate local receipt binds identity, never the price or entitlement.
  // Valid corrections can change the comparison revision on that same invoice.
  function recordDocuments(input, comparisonRevision) {
    let locked = false;
    try {
      const { reviewed, before, pinned, end, documents } = inspect(input);
      if (reviewed.status === 'reconciliation_required') return reviewed;
      check(reviewed.comparisonRevision === comparisonRevision, 'comparison_changed');
      db.exec('BEGIN IMMEDIATE');
      locked = true;
      const at = now();
      check(timestamp(at) && at >= end && at - pinned.closed.observedAtMs < maxAgeMs
        && at < reviewed.pendingBasePeriod.endMs && same(input, pinned) && same(before, version.get()), 'evidence_changed');
      const insert = db.prepare(`INSERT INTO reviewed_invoice_documents
        (invoice, base_month, usage_month, owner) VALUES (?,?,?,?)`);
      for (const { invoice, base, usage, owner } of documents) {
        check(insert.run(invoice, base, usage, owner).changes === 1, 'document_history_incomplete');
      }
      check(!unrecordedDocuments(pinned.initial, pinned.pending).length, 'document_history_incomplete');
      db.exec('COMMIT');
      locked = false;
      return Object.freeze({ ...manual, status: 'documents_recorded', duplicate: !documents.length, comparisonRevision });
    } catch (error) { return held(error instanceof Hold ? error.message : 'receipt_unavailable'); }
    finally { if (locked && db.isTransaction) db.exec('ROLLBACK'); }
  }
  return Object.freeze(Object.assign(compare, { withOffice, recordDocuments }));
}

module.exports = { createLaunchPendingReview };
