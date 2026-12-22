'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { validReviewOwner, evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');

const disabled = Object.freeze({ billingAuthority: false, postingCapability: false, automaticBilling: false,
  synchronizationAttempted: false, resubmit: false, chargeMinor: null });

function held(reason) {
  return Object.freeze({ ...disabled, evidenceStatus: 'held', reason });
}

function exact(record, fields) {
  if (!record || Object.getPrototypeOf(record) !== Object.prototype
    || Reflect.ownKeys(record).length !== fields.length) return false;
  const entries = Object.getOwnPropertyDescriptors(record);
  return fields.every(key => entries[key]?.enumerable && Object.hasOwn(entries[key], 'value'));
}

// The independent readers must enumerate the whole scoped result. Never pick
// the first matching invoice, payment or ledger entry out of a larger set.
function one(rows, customerKey) {
  return Array.isArray(rows) && rows.length === 1 && Object.hasOwn(rows, 0)
    && rows[0]?.customerKey === customerKey ? rows[0] : null;
}

// A replacement does not erase the earlier document. Consult both void
// histories and the residual amounts on the independent accounting report.
function priorInvoices(billing, books, invoice, recorded) {
  if (!Array.isArray(billing.voided) || !Array.isArray(books.voided)
    || billing.voided.length !== books.voided.length) return null;
  const fields = ['invoiceKey', 'customerKey', 'currency', 'status', 'appliedMinor'];
  const cleared = (row, source) => row.customerKey === source.customerKey && row.currency === invoice.currency
    && row.status === 'void' && row.appliedMinor === 0 && evidenceKey(row.invoiceKey);
  const earlier = new Set();
  for (const row of billing.voided) {
    if (!exact(row, fields) || !cleared(row, billing) || row.invoiceKey === invoice.invoiceKey
      || earlier.has(row.invoiceKey)) return null;
    earlier.add(row.invoiceKey);
  }
  const documents = new Set([recorded.invoiceKey]);
  const keys = [];
  for (const row of books.voided) {
    if (!exact(row, [...fields, 'billingInvoiceKey', 'remainingReceivableMinor', 'remainingSalesMinor'])
      || !cleared(row, books) || documents.has(row.invoiceKey) || !earlier.delete(row.billingInvoiceKey)
      || row.remainingReceivableMinor !== 0 || row.remainingSalesMinor !== 0) return null;
    documents.add(row.invoiceKey);
    keys.push(row.billingInvoiceKey);
  }
  return keys;
}

/**
 * Compare normalized synthetic evidence for one fully paid monthly voice
 * invoice. Only the existing local usage ledger can persist review state.
 * No credentials, provider readers, financial actions or posting authority.
 */
function createInvoicePostingReview({ db, scope, mapping, now, maxAgeMs }) {
  const fields = ['crmAccountId', 'billingCustomerId', 'booksOrganizationId', 'booksCustomerId',
    'processorAccountKey', 'processorCustomerKey'];
  if (!validReviewOwner(scope) || !exact(mapping, fields) || mapping.crmAccountId !== scope.crmAccountId
    || !fields.every(key => evidenceKey(mapping[key])) || typeof now !== 'function'
    || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new TypeError('Fixed synthetic test scope required');
  const owner = Object.freeze({ ...scope });
  const target = Object.freeze({ ...mapping });
  const ledger = createMonthlyUsageLedger(db, owner);

  function compare(batch, evidence) {
    const at = now();
    if (!timestamp(at) || batch?.scenario?.scenarioBasis !== 'synthetic'
      || !timestamp(batch.observedAtMs) || batch.observedAtMs > at || at - batch.observedAtMs > maxAgeMs
      || !same(batch.snapshot?.service?.scope, owner) || batch.mapping?.billingCustomerId !== target.billingCustomerId
      || !exact(evidence, ['scope', 'period', 'billing', 'books', 'processor'])
      || !same(evidence.scope, owner) || !same(evidence.period, batch.scenario.period)) return held('scope_or_period');

    const { billing, books, processor } = evidence;
    const fresh = (source, account, customer, rows) => exact(source,
      ['accountKey', 'customerKey', 'observedAtMs', 'complete', 'readback', ...rows])
      && source.accountKey === account && source.customerKey === customer
      && source.complete === true && source.readback === 'independent'
      && timestamp(source.observedAtMs) && source.observedAtMs >= batch.observedAtMs && source.observedAtMs <= at;
    if (!fresh(billing, owner.billingOrganizationId, target.billingCustomerId, ['invoices', 'payments', 'voided'])
      || !fresh(books, target.booksOrganizationId, target.booksCustomerId, ['invoices', 'payments', 'postings', 'voided'])
      || !fresh(processor, target.processorAccountKey, target.processorCustomerKey, ['charges'])) {
      return held('independent_readback');
    }

    const invoice = one(billing.invoices, target.billingCustomerId);
    const recorded = one(books.invoices, target.booksCustomerId);
    const totals = ['currency', 'subtotalMinor', 'taxMinor', 'totalMinor', 'balanceMinor', 'status'];
    if (!exact(invoice, ['invoiceKey', 'customerKey', 'subscriptionKey', 'period', ...totals]) || !evidenceKey(invoice.invoiceKey)
      || invoice.subscriptionKey !== batch.mapping.billingSubscriptionId || !same(invoice.period, evidence.period)
      || invoice.status !== 'paid' || invoice.balanceMinor !== 0
      || !Number.isSafeInteger(invoice.subtotalMinor) || invoice.subtotalMinor <= 0
      || !Number.isSafeInteger(invoice.taxMinor) || invoice.taxMinor < 0
      || !Number.isSafeInteger(invoice.totalMinor) || invoice.totalMinor !== invoice.subtotalMinor + invoice.taxMinor
      || !exact(recorded, ['invoiceKey', 'customerKey', 'billingInvoiceKey', ...totals]) || !evidenceKey(recorded.invoiceKey)
      || recorded.billingInvoiceKey !== invoice.invoiceKey || !totals.every(k => recorded[k] === invoice[k])) {
      return held('invoice_mismatch');
    }

    // An invoice label or a second synchronized view does not prove a
    // charge. Compare the processor capture and the exact applications.
    const charge = one(processor.charges, target.processorCustomerKey);
    const payment = one(billing.payments, target.billingCustomerId);
    const applied = one(books.payments, target.booksCustomerId);
    const paid = (row, invoiceKey, extra) => exact(row,
      ['paymentKey', 'customerKey', 'invoiceKey', 'chargeKey', 'currency', 'amountMinor', 'appliedMinor', ...extra])
      && evidenceKey(row.paymentKey) && row.invoiceKey === invoiceKey && row.chargeKey === charge.chargeKey
      && row.currency === invoice.currency && row.amountMinor === invoice.totalMinor && row.appliedMinor === row.amountMinor;
    if (!exact(charge, ['chargeKey', 'customerKey', 'billingInvoiceKey', 'currency', 'amountMinor', 'status'])
      || !evidenceKey(charge.chargeKey) || charge.status !== 'captured' || charge.billingInvoiceKey !== invoice.invoiceKey
      || charge.currency !== invoice.currency || charge.amountMinor !== invoice.totalMinor
      || !paid(payment, invoice.invoiceKey, []) || !paid(applied, recorded.invoiceKey, ['billingPaymentKey'])
      || applied.billingPaymentKey !== payment.paymentKey) return held('payment_mismatch');

    // A posting here is the complete journal for the invoice, not one
    // journal line or the separate payment entry. No GL policy is inferred.
    const posting = one(books.postings, target.booksCustomerId);
    if (!exact(posting, ['postingKey', 'customerKey', 'invoiceKey', 'status', 'currency', 'debitMinor', 'creditMinor'])
      || !evidenceKey(posting.postingKey) || posting.invoiceKey !== recorded.invoiceKey || posting.status !== 'posted'
      || posting.currency !== invoice.currency || posting.debitMinor !== invoice.totalMinor
      || posting.creditMinor !== posting.debitMinor) return held('posting_mismatch');

    // Only supported recurring voice amounts can be compared. Never
    // allocate taxes, infer a partial period or round individual sessions.
    if (batch.scenario.smsRecords?.length !== 0) return held('usage_unresolved');
    const voided = priorInvoices(billing, books, invoice, recorded);
    if (!voided) return held('prior_invoice_unresolved');
    const month = ledger.reviewInvoicedMonth(batch, invoice.invoiceKey, voided);
    if (month.status !== 'pending_invoice_review' || month.currency !== invoice.currency
      || month.monthlyVoice.basePlusVoiceMinor !== invoice.subtotalMinor) return held('usage_unresolved');
    const finished = now();
    if (!timestamp(finished) || finished < at || finished - batch.observedAtMs > maxAgeMs) {
      return held('independent_readback');
    }
    return Object.freeze({ ...disabled, evidenceStatus: 'synthetic_match', invoiceReview: month.invoiceReview,
      usageItems: month.uniqueItems, invoiceCount: 1, chargeCount: 1, postingCount: 1 });
  }

  return function review(batch, evidence) {
    try { return compare(batch, evidence); }
    catch { return held('review_unavailable'); }
  };
}

module.exports = { createInvoicePostingReview };
