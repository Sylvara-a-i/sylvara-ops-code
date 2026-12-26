'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { validReviewOwner, evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');

const disabled = Object.freeze({ billingAuthority: false, postingCapability: false, automaticBilling: false,
  synchronizationAttempted: false, resubmit: false, chargeMinor: null });

function held(reason) {
  return Object.freeze({ ...disabled, evidenceStatus: 'held', reason });
}

// Each ledger read runs its own transaction. Check writes on this handle,
// commits by other handles and changes to the connection's read-only mode.
function ledgerVersion(db) {
  return db.prepare('SELECT total_changes() AS localWrites, data_version AS externalWrites, '
    + 'query_only AS readOnly FROM pragma_data_version, pragma_query_only');
}

// Pin the evidence before the first clock read. A change at either end of
// the comparison invalidates the result, even when every amount matches.
function watchReview(db, version, input, before = version.get()) {
  const snapshot = structuredClone(input);
  function drift() {
    if (!same(snapshot, input)) return held('independent_readback');
    if (db.isTransaction || !same(before, version.get())) return held('ledger_changed');
    return null;
  }
  return { snapshot, drift };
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

// An idle month has no usage item that can own an invoice link. Require
// an independent renewal-period lookup and the complete invoice line set.
// An exact period and a single plan line must agree across independent
// reads. A matching subtotal alone cannot identify the first invoice.
function exactBase(batch, source, invoice, kind) {
  const period = one(source.periods, invoice.customerKey);
  const service = batch.snapshot.service;
  if (!exact(period, ['kind', 'customerKey', 'subscriptionKey', 'invoiceKey', 'period',
    'activationReference', 'termsVersion', 'policyReviewVersion'])
    || period.kind !== kind || period.invoiceKey !== invoice.invoiceKey
    || period.subscriptionKey !== invoice.subscriptionKey || !same(period.period, invoice.period)
    || period.activationReference !== service.activationReference || period.termsVersion !== service.termsVersion
    || period.policyReviewVersion !== service.policyReviewVersion
    || !Array.isArray(invoice.lines) || invoice.lines.length !== 1 || !Object.hasOwn(invoice.lines, 0)) return false;
  const [line] = invoice.lines;
  return exact(line, ['lineKey', 'kind', 'subscriptionKey', 'period', 'currency', 'quantity', 'amountMinor'])
    && evidenceKey(line.lineKey) && line.kind === (kind === 'initial' ? 'initial_base' : 'recurring_base')
    && line.quantity === 1
    && line.subscriptionKey === invoice.subscriptionKey && same(line.period, invoice.period)
    && line.currency === invoice.currency && line.amountMinor === invoice.subtotalMinor;
}

// Automatic dispatch and auto-collection are different effects. An
// observed send is neither a mailbox receipt nor authority for a retry.
function initialDispatch(source, invoice, recipientKey) {
  const dispatch = one(source.dispatches, invoice.customerKey);
  return source.autoCollect === false && evidenceKey(recipientKey)
    && exact(dispatch, ['customerKey', 'invoiceKey', 'messageKey', 'recipientKey', 'status', 'sentAtMs'])
    && dispatch.invoiceKey === invoice.invoiceKey && evidenceKey(dispatch.messageKey)
    && dispatch.recipientKey === recipientKey && dispatch.status === 'sent'
    && timestamp(dispatch.sentAtMs) && dispatch.sentAtMs >= invoice.period.startMs
    && dispatch.sentAtMs < invoice.period.endMs && dispatch.sentAtMs <= source.observedAtMs;
}

/**
 * Compare normalized synthetic evidence for one fully paid monthly voice
 * invoice. Only the existing local usage ledger can persist review state.
 * No credentials, provider readers, financial actions or posting authority.
 */
function createInvoicePostingReview({ db, scope, mapping, now, maxAgeMs, initialRecipientKey }) {
  const fields = ['crmAccountId', 'billingCustomerId', 'booksOrganizationId', 'booksCustomerId',
    'processorAccountKey', 'processorCustomerKey'];
  if (!validReviewOwner(scope) || !exact(mapping, fields) || mapping.crmAccountId !== scope.crmAccountId
    || !fields.every(key => evidenceKey(mapping[key])) || typeof now !== 'function'
    || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1) throw new TypeError('Fixed synthetic test scope required');
  const owner = Object.freeze({ ...scope });
  const target = Object.freeze({ ...mapping });
  const ledger = createMonthlyUsageLedger(db, owner);
  const version = ledgerVersion(db);

  function compare(batch, evidence) {
    if (db.isTransaction) return held('ledger_changed');
    const { drift } = watchReview(db, version, { batch, evidence });
    const at = now();
    const changed = drift();
    if (changed) return changed;
    const initial = Object.hasOwn(evidence ?? {}, 'initial');
    const baseOnly = initial || Object.hasOwn(evidence ?? {}, 'renewal');
    const baseFields = initial ? ['initial'] : baseOnly ? ['renewal'] : [];
    if (!timestamp(at) || batch?.scenario?.scenarioBasis !== 'synthetic'
      || !timestamp(batch.observedAtMs) || batch.observedAtMs > at || at - batch.observedAtMs > maxAgeMs
      || !same(batch.snapshot?.service?.scope, owner) || batch.mapping?.billingCustomerId !== target.billingCustomerId
      || !exact(evidence, ['scope', 'period', 'billing', 'books', 'processor', ...baseFields])
      || !same(evidence.scope, owner) || !same(evidence.period, batch.scenario.period)) return held('scope_or_period');

    const { billing, books, processor, renewal } = evidence;
    const fresh = (source, account, customer, rows) => exact(source,
      ['accountKey', 'customerKey', 'observedAtMs', 'complete', 'readback', ...rows])
      && source.accountKey === account && source.customerKey === customer
      && source.complete === true && source.readback === 'independent'
      && timestamp(source.observedAtMs) && source.observedAtMs >= batch.observedAtMs && source.observedAtMs <= at;
    if (!fresh(billing, owner.billingOrganizationId, target.billingCustomerId, ['invoices', 'payments', 'voided'])
      || !fresh(books, target.booksOrganizationId, target.booksCustomerId, ['invoices', 'payments', 'postings', 'voided'])
      || !fresh(processor, target.processorAccountKey, target.processorCustomerKey, ['charges'])
      || (baseOnly && !fresh(initial ? evidence.initial : renewal, owner.billingOrganizationId, target.billingCustomerId,
        initial ? ['periods', 'autoCollect', 'dispatches'] : ['periods']))) {
      return held('independent_readback');
    }

    const invoice = one(billing.invoices, target.billingCustomerId);
    const recorded = one(books.invoices, target.booksCustomerId);
    const totals = ['currency', 'subtotalMinor', 'taxMinor', 'totalMinor', 'balanceMinor', 'status'];
    if (!exact(invoice, ['invoiceKey', 'customerKey', 'subscriptionKey', 'period', ...totals, ...(baseOnly ? ['lines'] : [])])
      || !evidenceKey(invoice.invoiceKey)
      || invoice.subscriptionKey !== batch.mapping.billingSubscriptionId || !same(invoice.period, evidence.period)
      || invoice.status !== 'paid' || invoice.balanceMinor !== 0
      || !Number.isSafeInteger(invoice.subtotalMinor) || invoice.subtotalMinor <= 0
      || !Number.isSafeInteger(invoice.taxMinor) || invoice.taxMinor < 0
      || !Number.isSafeInteger(invoice.totalMinor) || invoice.totalMinor !== invoice.subtotalMinor + invoice.taxMinor
      || !exact(recorded, ['invoiceKey', 'customerKey', 'billingInvoiceKey', ...totals]) || !evidenceKey(recorded.invoiceKey)
      || recorded.billingInvoiceKey !== invoice.invoiceKey || !totals.every(k => recorded[k] === invoice[k])) {
      return held('invoice_mismatch');
    }
    if (initial) {
      if (!exactBase(batch, evidence.initial, invoice, 'initial')
        || !initialDispatch(evidence.initial, invoice, initialRecipientKey)) return held('initial_unresolved');
    } else if (baseOnly && (batch.scenario.records?.length !== 0 || batch.scenario.smsRecords?.length !== 0
      || !exactBase(batch, renewal, invoice, 'renewal'))) return held('renewal_unresolved');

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
    if (!voided || (baseOnly && voided.length)) return held('prior_invoice_unresolved');
    const month = initial ? ledger.reviewInitialBase(batch, invoice.invoiceKey)
      : baseOnly ? ledger.reviewEmptyMonth(batch, invoice.invoiceKey)
        : ledger.reviewInvoicedMonth(batch, invoice.invoiceKey, voided);
    if (month.status !== 'pending_invoice_review' || month.currency !== invoice.currency
      || (initial ? month.baseMinor : month.monthlyVoice.basePlusVoiceMinor) !== invoice.subtotalMinor) {
      return held('usage_unresolved');
    }
    const finished = now();
    const stale = drift();
    if (stale) return stale;
    if (!timestamp(finished) || finished < at || finished - batch.observedAtMs > maxAgeMs) {
      return held('independent_readback');
    }
    const basis = initial ? { basis: 'initial_base', dispatchCount: 1, usageReview: month.usageReview }
      : { ...(baseOnly ? { basis: 'recurring_base' } : {}), usageItems: month.uniqueItems };
    return Object.freeze({ ...disabled, evidenceStatus: 'synthetic_match', invoiceReview: month.invoiceReview,
      ...basis, invoiceCount: 1, chargeCount: 1, postingCount: 1 });
  }

  return function review(batch, evidence) {
    try { return compare(batch, evidence); }
    catch { return held('review_unavailable'); }
  };
}

// A source identifier belongs to a provider account and a record type.
// References to the same payment on the other side of a sync are expected.
function reserveEvidence(used, { billing, books, processor, initial }) {
  function claim(provider, source, kind, key) {
    const identity = JSON.stringify([provider, source.accountKey, kind, key]);
    if (used.has(identity)) return false;
    used.add(identity);
    return true;
  }
  for (const [provider, source] of [['billing', billing], ['books', books]]) {
    if (!claim(provider, source, 'customer', source.customerKey)
      || !claim(provider, source, 'payment', source.payments[0].paymentKey)
      || !claim(provider, source, 'invoice', source.invoices[0].invoiceKey)
      || !source.voided.every(row => claim(provider, source, 'invoice', row.invoiceKey))) return false;
  }
  return claim('billing', billing, 'subscription', billing.invoices[0].subscriptionKey)
    && (!initial || claim('billing', billing, 'dispatch', initial.dispatches[0].messageKey))
    && claim('books', books, 'posting', books.postings[0].postingKey)
    && claim('processor', processor, 'customer', processor.customerKey)
    && claim('processor', processor, 'capture', processor.charges[0].chargeKey);
}

/**
 * Review one existing monthly invoice per fixed Development company together.
 * A partial match has no count. This comparison creates no durable claims.
 */
function createCompanyInvoiceReview({ db, companies, now, maxAgeMs }) {
  const version = ledgerVersion(db);
  if (version.get().readOnly !== 1 || !Array.isArray(companies) || companies.length < 2) {
    throw new TypeError('Read-only ledger and fixed companies required');
  }
  const reviewers = new Map();
  const accounts = new Set();
  for (const { scope, mapping, initialRecipientKey } of companies) {
    const review = createInvoicePostingReview({ db, scope, mapping, initialRecipientKey, now, maxAgeMs });
    if (reviewers.has(scope.clientId) || accounts.has(scope.crmAccountId)) {
      throw new TypeError('Distinct Development companies required');
    }
    reviewers.set(scope.clientId, review);
    accounts.add(scope.crmAccountId);
  }
  const count = reviewers.size;

  return function reviewCompanies(packets) {
    try {
      if (!Array.isArray(packets) || packets.length !== count) return held('company_set_incomplete');
      const before = version.get();
      if (!before.readOnly || db.isTransaction) return held('ledger_changed');
      const { snapshot, drift } = watchReview(db, version, packets, before);
      const pending = new Map(reviewers);
      const used = new Set();
      const started = now();
      const changed = drift();
      if (changed) return changed;
      let oldest = started;
      for (const packet of snapshot) {
        const client = packet?.evidence?.scope?.clientId;
        const review = pending.get(client);
        if (!review || !exact(packet, ['batch', 'evidence'])) return held('company_set_incomplete');
        pending.delete(client);
        const result = review(packet.batch, packet.evidence);
        if (result.evidenceStatus !== 'synthetic_match') return result;
        if (!reserveEvidence(used, packet.evidence)) return held('evidence_reused');
        oldest = Math.min(oldest, packet.batch.observedAtMs);
      }
      const finished = now();
      const stale = drift();
      if (stale) return stale;
      if (!timestamp(started) || !timestamp(finished) || finished < started || finished - oldest > maxAgeMs) {
        return held('independent_readback');
      }
      return Object.freeze({ ...disabled, evidenceStatus: 'synthetic_match', invoiceReview: 'pending',
        companyCount: count, invoiceCount: count, chargeCount: count, postingCount: count });
    } catch { return held('review_unavailable'); }
  };
}

module.exports = { createInvoicePostingReview, createCompanyInvoiceReview };
