'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { createCompanyInvoiceReview, createInvoicePostingReview } = require('../lib/noncharging-invoice-review');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { owner, month } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-billing-review');
const { input, call, january } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');
test.after(() => { assert.deepEqual(guard.blocked, []); guard.restore(); });

const end = january.endMs;
const mapping = { crmAccountId: owner.crmAccountId, billingCustomerId: 'synthetic_customer',
  booksOrganizationId: 'test_books', booksCustomerId: 'books_client',
  processorAccountKey: 'test_processor', processorCustomerKey: 'processor_client' };

function setup(t, minutes = 51, file = ':memory:') {
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const ledger = createMonthlyUsageLedger(db, owner);
  const scenario = input({ plan: 'Launch', voiceMinutes: minutes });
  scenario.smsRecords = [];
  if (!minutes) scenario.records = [];
  const batch = month(scenario);
  const options = { db, scope: { ...owner }, mapping: { ...mapping }, now: () => end + 1000, maxAgeMs: 1000 };
  function observe(invoiceKey, sequence = 1, state = 'invoiced', version = 1, index = 0) {
    const lost = state === 'lost_response';
    return ledger.observeInvoice({ scope: { ...owner }, period: { ...january }, kind: 'voice',
      sourceKey: batch.scenario.records[index].callKey, subscriptionKey: batch.mapping.billingSubscriptionId,
      sequence, state, version, invoiceKey, billingCustomerId: lost ? null : mapping.billingCustomerId,
      complete: !lost, exactMatches: lost ? null : 1, observedAtMs: end + sequence * 100,
      readback: lost ? null : 'independent', providerUsageKey: lost ? null : 'provider_' + index });
  }
  function seed() {
    assert.equal(ledger.reviewMonth(batch).added, batch.scenario.records.length);
    batch.observedAtMs = end + 400;
    assert.equal(ledger.reviewMonth(batch).added, 0);
  }
  const review = createInvoicePostingReview(options);
  return { batch, ledger, db, options, seed, observe, review };
}

// Deliberately different provider keys. All prices belong to the fictional
// commercial fixture. Tax is an observed comparison value only.
function records(batch, invoiceKey = 'inv_a', subtotalMinor = 10037, scope = owner, target = mapping) {
  const currency = 'USD', totalMinor = subtotalMinor + 3;
  const source = (accountKey, customerKey) => ({ accountKey, customerKey,
    observedAtMs: end + 500, complete: true, readback: 'independent' });
  const totals = { currency, subtotalMinor, taxMinor: 3, totalMinor, balanceMinor: 0, status: 'paid' };
  const charge = { chargeKey: 'payment_capture', currency, amountMinor: totalMinor };
  const payment = { ...charge, appliedMinor: totalMinor };
  const billing = source(scope.billingOrganizationId, target.billingCustomerId);
  const books = source(target.booksOrganizationId, target.booksCustomerId);
  const processor = source(target.processorAccountKey, target.processorCustomerKey);
  billing.voided = [];
  books.voided = [];
  billing.invoices = [{ ...totals, invoiceKey, customerKey: billing.customerKey,
    subscriptionKey: batch.mapping.billingSubscriptionId, period: { ...january } }];
  books.invoices = [{ ...totals, invoiceKey: 'books_a', customerKey: books.customerKey, billingInvoiceKey: invoiceKey }];
  processor.charges = [{ ...charge, customerKey: processor.customerKey, billingInvoiceKey: invoiceKey, status: 'captured' }];
  billing.payments = [{ ...payment, invoiceKey, paymentKey: 'billing_payment', customerKey: billing.customerKey }];
  books.payments = [{ ...payment, invoiceKey: 'books_a', paymentKey: 'books_payment',
    customerKey: books.customerKey, billingPaymentKey: 'billing_payment' }];
  books.postings = [{ postingKey: 'books_entry', invoiceKey: 'books_a', customerKey: books.customerKey,
    status: 'posted', currency, debitMinor: totalMinor, creditMinor: totalMinor }];
  return { scope: { ...scope }, period: { ...january }, billing, books, processor };
}

function check(result, reason) {
  assert.ok(Object.isFrozen(result));
  assert.equal(result.billingAuthority, false);
  assert.equal(result.postingCapability, false);
  assert.equal(result.automaticBilling, false);
  assert.equal(result.synchronizationAttempted, false);
  assert.equal(result.resubmit, false);
  assert.equal(result.chargeMinor, null);
  if (reason) {
    assert.equal(result.evidenceStatus, 'held');
    assert.equal(result.reason, reason);
    assert.equal(result.postingCount, undefined);
    return;
  }
  assert.equal(result.evidenceStatus, 'synthetic_match');
  assert.equal(result.invoiceReview, 'pending');
  assert.equal(result.invoiceCount, 1);
  assert.equal(result.chargeCount, 1);
  assert.equal(result.postingCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /synthetic_customer|inv_a|books_|processor_|payment_capture|10037/);
}

function replaced(batch, subtotal) {
  const next = records(batch, 'inv_b', subtotal);
  const original = { invoiceKey: 'inv_a', customerKey: mapping.billingCustomerId,
    currency: 'USD', status: 'void', appliedMinor: 0 };
  next.billing.voided.push(original);
  next.books.voided.push({ ...original, invoiceKey: 'books_prior', customerKey: mapping.booksCustomerId,
    billingInvoiceKey: 'inv_a', remainingReceivableMinor: 0, remainingSalesMinor: 0 });
  return next;
}

function pair(t, { replacement = false, file } = {}) {
  const first = setup(t, 51, file);
  const { db } = first;
  first.seed();
  assert.equal(first.observe('inv_a').state, 'invoiced');
  if (replacement) {
    assert.equal(first.observe('inv_a', 2, 'void_pending').state, 'void_pending');
    assert.equal(first.observe('inv_b', 3, 'corrected').state, 'corrected');
  }

  const scope = { ...owner, clientId: 'second_shop', locationKey: 'second_location', crmDealId: '10000005',
    crmAccountId: 'second_account', deploymentId: 'second_launch', configurationVersionId: 'second_version',
    configurationVersion: 'second_revision' };
  const target = { ...mapping, crmAccountId: scope.crmAccountId, billingCustomerId: 'other_customer',
    booksCustomerId: 'other_books', processorCustomerKey: 'other_processor' };
  const scenario = input({ plan: 'Launch', voiceMinutes: 51 });
  scenario.smsRecords = [];
  const subscriptionKey = 'another_subscription';
  for (const row of [scenario, ...scenario.records]) {
    row.scope = { accountKey: scope.crmAccountId, subscriptionKey, configurationVersion: scope.configurationVersion };
  }
  scenario.records[0].callKey = 'other_call';
  const batch = month(scenario, scope, target.billingCustomerId);
  const reference = 'independent_agreement';
  batch.mapping.subscriptionReference = reference;
  batch.snapshot.billing.subscription.referenceId = reference;
  batch.snapshot.billing.subscriptionPages[0].items[0].referenceId = reference;
  batch.snapshot.entry.evidenceKey = batch.snapshot.service.entryEvidenceKey = 'second_entry';
  const ledger = createMonthlyUsageLedger(db, scope);
  assert.equal(ledger.reviewMonth(batch).added, 1);
  batch.observedAtMs = end + 400;
  assert.equal(ledger.reviewMonth(batch).added, 0);
  assert.equal(ledger.observeInvoice({ scope, period: { ...january }, kind: 'voice',
    sourceKey: scenario.records[0].callKey, subscriptionKey, sequence: 1, state: 'invoiced', version: 1,
    invoiceKey: 'inv_c', billingCustomerId: target.billingCustomerId, complete: true, exactMatches: 1,
    observedAtMs: end + 100, readback: 'independent', providerUsageKey: 'other_item' }).state, 'invoiced');

  const evidence = records(batch, 'inv_c', 10037, scope, target);
  const { billing, books } = evidence;
  books.invoices[0].invoiceKey = books.postings[0].invoiceKey = books.payments[0].invoiceKey = 'books_b';
  billing.payments[0].paymentKey = books.payments[0].billingPaymentKey = 'second_application';
  books.payments[0].paymentKey = 'second_books_payment';
  books.postings[0].postingKey = 'second_journal';
  setCapture(evidence, 'second_capture');
  const companies = [{ scope: { ...owner }, mapping: { ...mapping } }, { scope, mapping: target }];
  const options = { db, companies, now: first.options.now, maxAgeMs: 1000 };
  const original = replacement ? replaced(first.batch) : records(first.batch);
  const packets = [{ batch: first.batch, evidence: original }, { batch, evidence }];
  db.exec('PRAGMA query_only = ON');
  return { options, packets };
}

function setCapture({ billing, books, processor }, key) {
  processor.charges[0].chargeKey = billing.payments[0].chargeKey = books.payments[0].chargeKey = key;
}

function changeOnRead(when, change) {
  let reads = 0;
  return () => {
    if (++reads === when) change();
    return end + 1000;
  };
}

test('separate invoice matches cannot count a single processor capture for two companies', t => {
  const { options, packets } = pair(t);
  setCapture(packets[1].evidence, 'payment_capture');
  // Each customer-scoped reader sees a consistent application in isolation.
  for (const [index, { batch, evidence }] of packets.entries()) {
    check(createInvoicePostingReview({ ...options, ...options.companies[index] })(batch, evidence));
  }
  check(createCompanyInvoiceReview(options)(packets), 'evidence_reused');
});

test('a fixed company review counts distinct evidence only once and leaves the ledger read-only', t => {
  const { options, packets } = pair(t);
  const review = createCompanyInvoiceReview(options);
  const { db } = options;
  const before = db.prepare('SELECT total_changes() AS n').get();
  for (const group of [packets, packets.slice().reverse(), structuredClone(packets)]) {
    const actual = review(group);
    assert.deepEqual(actual, { evidenceStatus: 'synthetic_match', invoiceReview: 'pending', companyCount: 2,
      invoiceCount: 2, postingCount: 2, chargeCount: 2, resubmit: false, chargeMinor: null, billingAuthority: false,
      postingCapability: false, automaticBilling: false, synchronizationAttempted: false });
    assert.ok(Object.isFrozen(actual));
  }
  assert.deepEqual(db.prepare('SELECT total_changes() AS n').get(), before);
  for (const group of [[], [packets[0]], [packets[0], packets[0]], [...packets, packets[1]], new Array(2)]) {
    check(review(group), 'company_set_incomplete');
  }
});

test('the shared comparison rejects reused invoice, payment and posting references even at equal values', t => {
  const { options, packets } = pair(t);
  const review = createCompanyInvoiceReview(options);
  for (const change of [
    ({ books }) => { books.payments[0].paymentKey = 'books_payment'; },
    ({ billing, books }) => { billing.payments[0].paymentKey = books.payments[0].billingPaymentKey = 'billing_payment'; },
    ({ books }) => { books.postings[0].postingKey = 'books_entry'; },
    ({ books }) => { books.invoices[0].invoiceKey = books.payments[0].invoiceKey = books.postings[0].invoiceKey = 'books_a'; },
  ]) {
    const other = structuredClone(packets);
    change(other[1].evidence);
    check(review(other), 'evidence_reused');
    assert.equal(review(packets).companyCount, 2);
  }
  const partial = structuredClone(packets);
  partial[1].evidence.books.complete = false;
  check(review(partial), 'independent_readback');
  const wrong = structuredClone(packets);
  wrong[1].batch = wrong[0].batch;
  check(review(wrong), 'scope_or_period');
});

test('the comparison pins both company targets and never combines results across a ledger change', t => {
  const { options, packets } = pair(t);
  assert.throws(() => createCompanyInvoiceReview({ ...options, companies: [options.companies[0]] }), TypeError);
  assert.throws(() => createCompanyInvoiceReview({ ...options, companies: Array(2).fill(options.companies[0]) }), TypeError);
  const review = createCompanyInvoiceReview(options);
  options.companies[1].mapping.booksCustomerId = 'replacement';
  assert.equal(review(packets).invoiceCount, 2);
  const switched = structuredClone(packets);
  switched[1].evidence.books.customerKey = 'replacement';
  check(review(switched), 'independent_readback');

  const { options: next, packets: fresh } = pair(t);
  next.db.exec('PRAGMA query_only = OFF; CREATE TABLE marker (id INTEGER)');
  assert.throws(() => createCompanyInvoiceReview(next), TypeError);
  next.db.exec('PRAGMA query_only = ON');
  const drift = createCompanyInvoiceReview({ ...next, now: changeOnRead(3, () => {
    next.db.exec('PRAGMA query_only = OFF; INSERT INTO marker VALUES (1); PRAGMA query_only = ON');
  }) });
  check(drift(fresh), 'ledger_changed');
});

test('a shared processor customer is held, while unrelated merchant accounts may reuse a key', t => {
  const { options, packets } = pair(t);
  const { processor } = packets[1].evidence;
  const target = options.companies[1].mapping;
  target.processorCustomerKey = processor.customerKey = processor.charges[0].customerKey = mapping.processorCustomerKey;
  check(createCompanyInvoiceReview(options)(packets), 'evidence_reused');
  target.processorAccountKey = processor.accountKey = 'other_merchant';
  setCapture(packets[1].evidence, 'payment_capture');
  assert.equal(createCompanyInvoiceReview(options)(packets).companyCount, 2);
});

test('a retired accounting document is never available for the next company', t => {
  const { options, packets } = pair(t, { replacement: true });
  const review = createCompanyInvoiceReview(options);
  assert.equal(review(packets).invoiceCount, 2);
  packets[0].evidence.books.voided[0].invoiceKey = 'books_b';
  check(review(packets), 'evidence_reused');
});

test('an expired group or a changed source cannot certify earlier observations', t => {
  const { options, packets } = pair(t);
  let reads = 0;
  const expires = createCompanyInvoiceReview({ ...options, now: () => end + (++reads === 6 ? 1401 : 1000) });
  check(expires(packets), 'independent_readback');
  for (const boundary of [1, 6]) {
    let calls = 0;
    const changed = createCompanyInvoiceReview({ ...options, now() {
      // A later read cannot repair drift observed at the start of this review.
      packets[0].evidence.books.complete = ++calls !== boundary;
      return end + 1000;
    } });
    check(changed(packets), 'independent_readback');
    packets[0].evidence.books.complete = true;
  }
});

test('a commit from another ledger connection invalidates individual and group comparisons', t => {
  const file = join(tmpdir(), 'company-review-' + randomUUID() + '.sqlite');
  const { options, packets } = pair(t, { file });
  const writer = new DatabaseSync(file);
  t.after(() => { writer.close(); unlinkSync(file); });
  writer.exec('CREATE TABLE marker (id INTEGER)');
  const commit = () => writer.exec('INSERT INTO marker VALUES (1)');
  const { batch, evidence } = packets[0];
  for (const boundary of [1, 2]) {
    const single = createInvoicePostingReview({ ...options, ...options.companies[0],
      now: changeOnRead(boundary, commit) });
    check(single(batch, evidence), 'ledger_changed');
    check(single(batch, evidence));
  }
  const review = createCompanyInvoiceReview({ ...options, now: changeOnRead(3, commit) });
  check(review(packets), 'ledger_changed');
  assert.equal(review(packets).companyCount, 2);
});

test('exact allowance and overage match one charge and one invoice posting without another effect', t => {
  for (const [minutes, subtotal] of [[50, 10000], [51, 10037]]) {
    const { seed, observe, batch, options, review, db } = setup(t, minutes);
    seed();
    const packet = records(batch, 'inv_a', subtotal);
    check(review(batch, packet), 'usage_unresolved');
    assert.equal(observe('inv_a').state, 'invoiced');
    const watermark = () => db.prepare('SELECT * FROM usage_snapshots ORDER BY kind').all();
    const before = watermark();
    check(review(batch, packet));
    check(createInvoicePostingReview(options)(batch, packet));
    assert.deepEqual(watermark(), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_history').get().n, 1);
    check(review(batch, records(batch, 'inv_a', subtotal + 1)), 'usage_unresolved');
    check(review(batch, records(batch, 'inv_b', subtotal)), 'usage_unresolved');
  }
});

test('a whole monthly total cannot clear unresolved partial calls on a recurring invoice', t => {
  for (const [minutes, subtotal] of [[0, 10000], [49, 10000], [50, 10037]]) {
    const { batch, ledger, db, seed, observe, review } = setup(t, minutes);
    const { scenario } = batch;
    scenario.records.push(call('first_part', 30000, january.startMs + 3600000),
      call('second_part', 30000, january.startMs + 3700000));
    Object.assign(batch, month(scenario));
    seed();
    scenario.records.forEach((_, i) => {
      assert.equal(observe('inv_a', 1, 'invoiced', 1, i).state, 'invoiced');
    });
    const before = ledger.reviewMonth(batch);
    assert.equal(before.monthlyVoice.durationMs, (minutes + 1) * 60000);
    assert.equal(before.monthlyVoice.basePlusVoiceMinor, subtotal);
    assert.equal(before.allowanceScenario.voice.overageMinor, null);
    db.exec('PRAGMA query_only = ON');
    const packet = records(batch, 'inv_a', subtotal);
    check(review(batch, packet), 'usage_unresolved');
    const held = ledger.reviewInvoicedMonth(batch, 'inv_a', []);
    assert.equal(held.status, 'reconciliation_required');
    assert.deepEqual(held.holds, ['fractional_voice_rounding_unresolved']);
    assert.equal(held.chargeMinor, null);
    db.exec('PRAGMA query_only = OFF');
    assert.deepEqual(ledger.reviewMonth(batch), before);
  }
});

test('a credit note cannot stand in for cash when both invoices show paid', t => {
  const { batch, seed, observe, review } = setup(t);
  seed();
  observe('inv_a');
  const packet = records(batch);
  check(review(batch, packet));
  packet.processor.charges[0].amountMinor -= 100;
  for (const source of [packet.billing, packet.books]) {
    source.payments[0].appliedMinor -= 100;
    source.payments[0].amountMinor -= 100;
  }
  check(review(batch, packet), 'payment_mismatch');
  packet.billing.creditNotes = [{ appliedMinor: 100 }];
  check(review(batch, packet), 'independent_readback');
});

test('usage after activation is retained but only a later month can match a recurring invoice', t => {
  for (const initial of [false, true]) {
    const { batch, seed, observe, review, ledger } = setup(t);
    // Put the entire call, including the carrier answer, after the month boundary.
    const [row] = batch.scenario.records;
    row.startMs += 60000;
    row.endMs += 60000;
    Object.assign(batch, month(batch.scenario));
    if (initial) batch.snapshot.service.startedAtMs = january.startMs;
    seed();
    assert.equal(observe('inv_a').state, 'invoiced');
    check(review(batch, records(batch)), initial ? 'usage_unresolved' : null);
    assert.equal(ledger.reviewMonth(batch).uniqueItems, 1);
  }
});

function recurringInvoice(batch) {
  const packet = records(batch, 'inv_a', 10000);
  const invoice = packet.billing.invoices[0];
  const { customerKey, subscriptionKey, invoiceKey, currency } = invoice;
  const { activationReference, termsVersion, policyReviewVersion } = batch.snapshot.service;
  // A second read of the subscription period identifies the renewal.
  // Do not invent an empty call or infer a plan line from a matching total.
  packet.renewal = { accountKey: packet.billing.accountKey, customerKey, observedAtMs: end + 600,
    complete: true, readback: 'independent', periods: [{ kind: 'renewal', customerKey, subscriptionKey, invoiceKey,
      activationReference, termsVersion, policyReviewVersion, period: { ...january } }] };
  invoice.lines = [{ lineKey: 'synthetic_plan_line', kind: 'recurring_base', subscriptionKey,
    period: { ...january }, currency, quantity: 1, amountMinor: invoice.subtotalMinor }];
  return packet;
}

function firstCycle(t, minutes = 0) {
  const { batch, db, options, ledger, seed, observe } = setup(t, minutes);
  for (const row of batch.scenario.records) {
    row.startMs += 60000;
    row.endMs += 60000;
  }
  Object.assign(batch, month(batch.scenario));
  batch.snapshot.service.startedAtMs = january.startMs;
  const packet = recurringInvoice(batch);
  const [invoice] = packet.billing.invoices;
  invoice.lines[0].kind = 'initial_base';
  const { customerKey, invoiceKey } = invoice;
  packet.initial = packet.renewal;
  delete packet.renewal;
  packet.initial.periods[0].kind = 'initial';
  packet.initial.autoCollect = false;
  packet.initial.dispatches = [{ customerKey, invoiceKey, messageKey: 'first_notice', recipientKey: 'office_a',
    status: 'sent', sentAtMs: january.startMs + 1 }];
  const review = createInvoicePostingReview({ ...options, initialRecipientKey: 'office_a' });
  return { batch, db, options, ledger, seed, observe, packet, review };
}

test('a changed first-invoice dispatch is held on the same review at either clock read', t => {
  for (const boundary of [1, 2]) {
    const { batch, db, options, seed, packet, review } = firstCycle(t);
    seed();
    db.exec('PRAGMA query_only = ON');
    const dispatch = packet.initial.dispatches[0];
    if (boundary === 1) dispatch.status = 'unknown';
    const compare = createInvoicePostingReview({ ...options, initialRecipientKey: 'office_a',
      now: changeOnRead(boundary, () => { dispatch.status = boundary === 1 ? 'sent' : 'unknown'; }) });
    check(compare(batch, packet), 'independent_readback');
    check(review(batch, packet), boundary === 1 ? null : 'initial_unresolved');
  }
});

test('a changed batch or local ledger cannot certify an otherwise matching renewal', t => {
  const { batch, db, options, seed, review } = setup(t, 0);
  seed();
  const packet = recurringInvoice(batch);
  db.exec('CREATE TABLE marker (id INTEGER)');
  for (const boundary of [1, 2]) {
    const copy = structuredClone(batch);
    const changed = createInvoicePostingReview({ ...options,
      now: changeOnRead(boundary, () => { copy.observedAtMs++; }) });
    check(changed(copy, packet), 'independent_readback');
    const committed = createInvoicePostingReview({ ...options,
      now: changeOnRead(boundary, () => db.exec('INSERT INTO marker VALUES (1)')) });
    check(committed(batch, packet), 'ledger_changed');
    check(review(batch, packet));
  }
  const started = createInvoicePostingReview({ ...options, now: changeOnRead(2, () => db.exec('BEGIN')) });
  check(started(batch, packet), 'ledger_changed');
  check(review(batch, packet), 'ledger_changed');
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  const changedMode = createInvoicePostingReview({ ...options,
    now: changeOnRead(2, () => db.exec('PRAGMA query_only = ON')) });
  check(changedMode(batch, packet), 'ledger_changed');
  check(review(batch, packet));
});

test('an initial plan charge is separate from usage even with an overage in the activation month', t => {
  for (const minutes of [0, 50.5, 51]) {
    const { batch, db, ledger, seed, review, packet } = firstCycle(t, minutes);
    seed();
    const prior = ledger.reviewMonth(batch);
    assert.equal(prior.uniqueItems, minutes ? 1 : 0);
    db.exec('PRAGMA query_only = ON');
    const result = review(batch, packet);
    check(result);
    assert.equal(result.basis, 'initial_base');
    assert.equal(result.dispatchCount, 1);
    assert.equal(result.usageItems, undefined);
    assert.equal(result.usageReview, 'separate');
    assert.doesNotMatch(JSON.stringify(result), /office_a|first_notice/);
    assert.deepEqual(review(batch, packet), result);
    db.exec('PRAGMA query_only = OFF');
    assert.deepEqual(ledger.reviewMonth(batch), prior);
  }
});

test('an initial invoice needs one independently confirmed dispatch to the pinned recipient', t => {
  const { batch, options, seed, packet, review } = firstCycle(t);
  seed();
  check(createInvoicePostingReview(options)(batch, packet), 'initial_unresolved');
  for (const change of [
    x => { x.autoCollect = true; },
    x => { x.periods[0].kind = 'renewal'; },
    x => { x.periods[0].activationReference = 'other'; },
    x => { x.dispatches = []; },
    x => { x.dispatches.push({ ...x.dispatches[0] }); },
    x => { x.dispatches[0].status = 'unknown'; },
    x => { x.dispatches[0].customerKey = 'other'; },
    x => { x.dispatches[0].invoiceKey = 'other'; },
    x => { x.dispatches[0].recipientKey = 'other'; },
    x => { x.dispatches[0].sentAtMs = january.startMs - 1; },
    x => { x.dispatches[0].sentAtMs = x.observedAtMs + 1; },
  ]) {
    const copy = structuredClone(packet);
    change(copy.initial);
    check(review(batch, copy), 'initial_unresolved');
  }
  const extra = structuredClone(packet);
  extra.renewal = packet.initial;
  check(review(batch, extra), 'scope_or_period');
  const line = structuredClone(packet);
  line.billing.invoices[0].lines[0].kind = 'recurring_base';
  check(review(batch, line), 'initial_unresolved');
  check(review(batch, packet));
});

test('the first plan invoice cannot be a renewal or an observed usage document', t => {
  const { batch, seed, packet, review, observe } = firstCycle(t, 51);
  seed();
  const renewal = structuredClone(batch);
  renewal.snapshot.service.startedAtMs--;
  check(review(renewal, packet), 'usage_unresolved');
  assert.equal(observe('inv_a').state, 'invoiced');
  check(review(batch, packet), 'usage_unresolved');
});

test('one exact recurring plan line can reconcile a confirmed empty month without creating usage', t => {
  const { seed, batch, db, review, options } = setup(t, 0);
  const packet = recurringInvoice(batch);
  check(review(batch, packet), 'scope_or_period');
  check(review({ ...batch, observedAtMs: end + 400 }, packet), 'usage_unresolved');
  seed();
  const again = createInvoicePostingReview(options);
  db.exec('PRAGMA query_only=ON');
  const count = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = count();
  for (const run of [review, again]) {
    const result = run(batch, packet);
    check(result);
    assert.equal(result.usageItems, 0);
    assert.equal(result.basis, 'recurring_base');
    assert.doesNotMatch(JSON.stringify(result), /plan_line|10000|synthetic_subscription/);
  }
  assert.equal(count(), before);
  for (const table of ['usage_history', 'invoice_history']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
  }
});

test('an empty month needs independent renewal evidence and a single unmodified base line', t => {
  const { seed, batch, review } = setup(t, 0);
  seed();
  for (const change of [
    p => { p.renewal.accountKey = 'another'; },
    p => { p.renewal.customerKey = 'another'; },
    p => { p.renewal.complete = false; },
    p => { p.renewal.observedAtMs = end + 399; },
    p => { p.renewal.observedAtMs = end + 1001; },
    p => { p.renewal.readback = 'cached'; },
    p => { p.renewal.periods = []; },
    p => { p.renewal.periods.push(p.renewal.periods[0]); },
    p => { delete p.billing.invoices[0].lines; },
    p => { p.billing.invoices[0].lines.push(p.billing.invoices[0].lines[0]); },
    p => {
      const old = replaced(batch, 10000);
      p.billing.voided = old.billing.voided;
      p.books.voided = old.books.voided;
      p.billing.voided[0].invoiceKey = p.books.voided[0].billingInvoiceKey = 'prior';
    },
  ]) {
    const packet = recurringInvoice(batch);
    change(packet);
    assert.equal(review(batch, packet).evidenceStatus, 'held');
  }
  for (const patch of [{ kind: 'initial' }, { invoiceKey: 'other' }, { subscriptionKey: 'other' },
    { activationReference: 'other' }, { termsVersion: 'other' }, { policyReviewVersion: 'other' },
    { period: { ...january, endMs: end - 1 } }, { customerKey: 'other' }, { priorInvoice: 'other' }]) {
    const packet = recurringInvoice(batch);
    Object.assign(packet.renewal.periods[0], patch);
    check(review(batch, packet), 'renewal_unresolved');
  }
  for (const patch of [{ kind: 'setup' }, { kind: 'usage' }, { amountMinor: 10001 }, { currency: 'other' },
    { subscriptionKey: 'other' }, { lineKey: '' }, { quantity: 2 }, { discountMinor: 1 },
    { period: { ...january, startMs: january.startMs + 1000 } }]) {
    const packet = recurringInvoice(batch);
    Object.assign(packet.billing.invoices[0].lines[0], patch);
    check(review(batch, packet), 'renewal_unresolved');
  }
});

test('recurring base evidence never substitutes for usage, a capture or an accounting entry', t => {
  const paid = setup(t, 50);
  paid.seed();
  paid.observe('inv_a');
  const packet = recurringInvoice(paid.batch);
  check(paid.review(paid.batch, packet), 'renewal_unresolved');
  const empty = setup(t, 0);
  empty.seed();
  const late = structuredClone(empty.batch);
  late.scenario.records = structuredClone(paid.batch.scenario.records);
  late.snapshot.voice.sessions = structuredClone(paid.batch.snapshot.voice.sessions);
  check(empty.review(late, packet), 'renewal_unresolved');
  const evidence = recurringInvoice(empty.batch);
  evidence.books.postings.length = 0;
  check(empty.review(empty.batch, evidence), 'posting_mismatch');
  const second = recurringInvoice(empty.batch);
  second.processor.charges.push(second.processor.charges[0]);
  check(empty.review(empty.batch, second), 'payment_mismatch');
});

test('every independent read needs one result for the fixed customer, even with matching totals', t => {
  const { batch, seed, observe, review } = setup(t);
  seed();
  observe('inv_a');
  for (const [source, rows, reason] of [
    ['billing', 'invoices', 'invoice_mismatch'], ['books', 'invoices', 'invoice_mismatch'],
    ['billing', 'payments', 'payment_mismatch'], ['books', 'payments', 'payment_mismatch'],
    ['processor', 'charges', 'payment_mismatch'], ['books', 'postings', 'posting_mismatch'],
  ]) {
    for (const change of [r => r.pop(), r => r.push({ ...r[0] }), r => { r[0].customerKey = 'another_customer'; }]) {
      const packet = records(batch);
      change(packet[source][rows]);
      check(review(batch, packet), reason);
    }
    for (const change of [{ readback: 'writer' }, { complete: false }, { observedAtMs: end + 399 },
      { observedAtMs: end + 1001 }, { customerKey: 'other' }, { accountKey: 'other' }]) {
      const packet = records(batch);
      Object.assign(packet[source], change);
      check(review(batch, packet), 'independent_readback');
    }
  }
  check(review(batch, records(batch)));
});

test('unposted, partial, cross-period, unmatched, duplicated and reversed evidence stay held', t => {
  const { options, review, batch, seed, observe } = setup(t);
  seed();
  observe('inv_a');
  for (const [source, rows, changes, reason] of [
    ['billing', 'invoices', [{ period: { ...january, startMs: end } }, { subscriptionKey: 'other' },
      { balanceMinor: 1 }, { taxMinor: -1 }, { totalMinor: 0 }, { status: 'void' }], 'invoice_mismatch'],
    ['books', 'invoices', [{ billingInvoiceKey: 'other' }, { currency: 'CAD' }, { subtotalMinor: 0 }], 'invoice_mismatch'],
    ['books', 'payments', [{ appliedMinor: 1 }, { invoiceKey: 'other' },
      { billingPaymentKey: 'other' }, { amountMinor: 0 }], 'payment_mismatch'],
    ['billing', 'payments', [{ currency: 'CAD' }, { chargeKey: 'other' }], 'payment_mismatch'],
    ['processor', 'charges', [{ status: 'refunded' }, { status: 'pending' },
      { amountMinor: '10040' }, { billingInvoiceKey: 'other' }], 'payment_mismatch'],
    ['books', 'postings', [{ status: 'draft' }, { status: 'void' }, { debitMinor: 1, creditMinor: 1 },
      { creditMinor: 2 }, { invoiceKey: 'other' }], 'posting_mismatch'],
  ]) {
    for (const patch of changes) {
      const evidence = records(batch);
      Object.assign(evidence[source][rows][0], patch);
      check(review(batch, evidence), reason);
    }
  }
  const evidence = records(batch);
  evidence.scope.clientId = 'other_company';
  check(review(batch, evidence), 'scope_or_period');
  assert.throws(() => createInvoicePostingReview({ ...options, scope: { ...owner, billingMode: 'live' } }));
  const late = createInvoicePostingReview({ ...options, now: () => end + 1500 });
  check(late(batch, records(batch)), 'scope_or_period');
});

test('lost responses and voided invoices require independent replacement evidence', t => {
  const { review, batch, seed, observe } = setup(t);
  seed();
  assert.equal(observe(null, 1, 'lost_response').status, 'reconciliation_required');
  check(review(batch, records(batch)), 'usage_unresolved');
  assert.equal(observe('inv_a', 2).state, 'invoiced');
  check(review(batch, records(batch)));
  assert.equal(observe('inv_a', 3, 'void_pending').state, 'void_pending');
  check(review(batch, records(batch)), 'usage_unresolved');
  assert.equal(observe('inv_b', 4, 'corrected').state, 'corrected');
  check(review(batch, records(batch)), 'usage_unresolved');
  check(review(batch, records(batch, 'inv_b')), 'usage_unresolved');
  const next = replaced(batch);
  const incomplete = structuredClone(next);
  incomplete.books.voided = [];
  check(review(batch, incomplete), 'prior_invoice_unresolved');
  check(review(batch, next));
  for (const patch of [{ appliedMinor: 1 }, { remainingReceivableMinor: 1 }, { remainingSalesMinor: 1 },
    { invoiceKey: 'books_a' }, { status: 'paid' }, { customerKey: 'other' }, { billingInvoiceKey: 'other' }]) {
    const changed = structuredClone(next);
    Object.assign(changed.books.voided[0], patch);
    check(review(batch, changed), 'prior_invoice_unresolved');
  }
  next.billing.voided[0].invoiceKey = 'unrelated';
  next.books.voided[0].billingInvoiceKey = 'unrelated';
  check(review(batch, next), 'usage_unresolved');
});

test('a corrected amount after service ends requires the recorded end and the replacement version', t => {
  const { review, ledger, batch, observe, db } = setup(t);
  assert.equal(ledger.reviewMonth(batch).added, 1);
  assert.equal(observe('inv_a').state, 'invoiced');
  batch.observedAtMs = end + 110;
  assert.equal(ledger.reviewMonth(batch).added, 0);
  check(review(batch, records(batch)));
  const closed = structuredClone(batch);
  closed.observedAtMs = end + 120;
  Object.assign(closed.snapshot.billing.subscription, { status: 'canceled', cancellationAtMs: end });
  check(review(closed, records(closed)), 'usage_unresolved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activation_ends').get().n, 0);
  assert.equal(ledger.reviewMonth(closed).added, 0);
  check(review(closed, records(closed)));
  const corrected = structuredClone(closed.scenario);
  corrected.records[0] = { ...call('synthetic_call', 52 * 60000), version: 2 };
  corrected.snapshot.revision = 'c'.repeat(64);
  const amendment = month(corrected);
  amendment.snapshot.billing.subscription = closed.snapshot.billing.subscription;
  amendment.corrections = [{ kind: 'voice', sourceKey: 'synthetic_call', previousVersion: 1,
    correctionKey: 'evidenced_change' }];
  amendment.observedAtMs = end + 180;
  check(review(amendment, replaced(amendment, 10074)), 'usage_unresolved');
  assert.equal(ledger.reviewMonth(amendment).corrected, 1);
  check(review(amendment, records(amendment)), 'usage_unresolved');
  assert.equal(observe('inv_a', 2, 'void_pending').state, 'void_pending');
  assert.equal(observe('inv_b', 3, 'corrected', 2).state, 'corrected');
  amendment.observedAtMs = end + 400;
  assert.equal(ledger.reviewMonth(amendment).corrected, 0);
  check(review(amendment, replaced(amendment)), 'usage_unresolved');
  check(review(amendment, replaced(amendment, 10074)));
  check(review(closed, records(closed)), 'usage_unresolved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activation_ends').get().n, 1);
});

test('the comparison uses a fixed target and runs with all SQLite writes disabled', t => {
  const { review, batch, observe, seed, db, options } = setup(t);
  seed();
  observe('inv_a');
  db.exec('PRAGMA query_only = ON');
  const original = records(batch);
  const before = structuredClone({ batch, original });
  options.scope.crmAccountId = 'other_company';
  options.mapping.booksCustomerId = 'other_books_customer';
  check(review(batch, original));
  const other = records(batch);
  other.books.customerKey = options.mapping.booksCustomerId;
  for (const rows of [other.books.invoices, other.books.payments, other.books.postings]) {
    rows[0].customerKey = other.books.customerKey;
  }
  check(review(batch, other), 'independent_readback');
  assert.deepEqual({ batch, original }, before);
  assert.equal(db.isTransaction, false);
});

test('a complete usage month must link every line to one original invoice', t => {
  for (const key of ['inv_a', 'inv_b', null]) {
    const { seed, batch, review, observe } = setup(t, 50);
    batch.scenario.records.push(call('extra', 60000, january.startMs + 3600000));
    Object.assign(batch, month(batch.scenario));
    seed();
    observe('inv_a');
    if (key) observe(key, 1, 'invoiced', 1, 1);
    check(review(batch, records(batch)), key === 'inv_a' ? null : 'usage_unresolved');
  }
});

test('advancing only the batch time does not turn pre-close usage into final evidence', t => {
  const { db, review, ledger, batch, observe } = setup(t);
  assert.equal(ledger.reviewMonth(batch).added, 1);
  assert.equal(observe('inv_a').state, 'invoiced');
  batch.observedAtMs = end + 400;
  const packet = records(batch);
  check(review(batch, packet), 'usage_unresolved');
  assert.equal(db.prepare('SELECT MAX(observed_ms) AS seen FROM usage_snapshots').get().seen, end - 1);
  assert.equal(ledger.reviewMonth(batch).added, 0);
  check(review(batch, packet));
});

test('usage cannot certify a base-only invoice, a new snapshot or a mid-cycle cancellation', t => {
  const zero = setup(t, 0);
  zero.seed();
  check(zero.review(zero.batch, records(zero.batch, 'inv_a', 10000)), 'usage_unresolved');
  const { review, seed, batch, observe, db } = setup(t);
  seed();
  observe('inv_a');
  const changed = structuredClone(batch);
  changed.scenario.snapshot.revision = 'd'.repeat(64);
  changed.snapshot.voice.revision = changed.scenario.snapshot.revision;
  check(review(changed, records(changed)), 'usage_unresolved');
  const canceled = structuredClone(batch);
  canceled.snapshot.billing.subscription.status = 'canceled';
  canceled.snapshot.billing.subscription.cancellationAtMs = end - 5000;
  check(review(canceled, records(canceled)), 'usage_unresolved');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activation_ends').get().n, 0);
  check(review(batch, records(batch)));
});
