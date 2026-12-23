'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { createLaunchPendingReview } = require('../lib/launch-pending-review');
const { launchFixture, statementPair } = require('./helpers/launch-agreement');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { fixture } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-commercial-v2');
const { call, january } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const february = { startMs: january.endMs, endMs: Date.UTC(2026, 2, 1) };
const march = { startMs: february.endMs, endMs: Date.UTC(2026, 3, 1) };
const terms = fixture().plans.Launch;
const base = terms.monthlyBaseMinor, rate = fixture().voiceOverageMinorPerMinute;
const minutes = terms.includedVoiceMinutes + 7;
const usage = (name, count, at = january.startMs) => call(name, count * 60000, at + 60000);

function arrange(t, { database, ...options } = {}) {
  const db = database ?? new DatabaseSync(':memory:');
  if (!database) t.after(() => db.close());
  const f = launchFixture(options);
  const clock = { at: january.endMs + 100 };
  const config = { db, scope: f.scope, ...f.policy, now: () => clock.at, maxAgeMs: 1000 };
  const ledger = createMonthlyUsageLedger(db, f.scope);
  const compare = createLaunchPendingReview(config);
  const saved = createLaunchAgreementReview(config).accept(f.batch, f.acceptance, f.setup);
  assert.equal(saved.status, 'verified');
  const closed = f.month(january, { records: options.rows ?? [usage('prior', minutes)] });
  ledger.reviewMonth(closed);
  closed.observedAtMs = january.endMs;
  ledger.reviewMonth(closed);
  const following = f.month(february);
  following.observedAtMs = january.endMs + 1;
  const input = statementPair(closed, following, saved.agreementRef, {
    base, rate, excess: options.excess ?? 7, setup: f.setup.amountMinor });
  return { db, f, ledger, compare, input, config, saved, clock };
}

function nextRenewal({ f, ledger, saved, clock }) {
  const closed = f.month(february, { records: [usage('later', 1, february.startMs)] });
  const next = f.month(march);
  ledger.reviewMonth(closed);
  clock.at = february.endMs + 100;
  next.observedAtMs = february.endMs + 1;
  closed.observedAtMs = february.endMs;
  return statementPair(closed, next, saved.agreementRef, { base, rate, excess: 0, setup: 0 });
}

function off(r) {
  assert.equal(r.billingAuthority, false);
  assert.equal(r.postingCapability, false);
  assert.equal(r.automaticBilling, false);
  assert.equal(r.resubmit, false);
  assert.equal(r.chargeMinor, null);
  assert.equal(r.invoiceReview, 'pending');
  assert.equal(r.deliveryAttempted, false);
}

function held(r) {
  off(r);
  assert.equal(r.status, 'reconciliation_required');
  assert.equal(r.closedBasePlusUsageMinor, undefined);
}

function record(compare, input, review, duplicate = false) {
  const receipt = compare.recordDocuments(input, review.comparisonRevision);
  off(receipt);
  assert.equal(receipt.status, 'documents_recorded', receipt.reason);
  assert.equal(receipt.comparisonRevision, review.comparisonRevision);
  assert.equal(receipt.duplicate, duplicate);
}

test('initial and renewal bases stay separate from closed usage in both entry paths', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const setup = arrange(t, { entryKind });
    const { db, compare, ledger, input } = setup;
    db.exec('PRAGMA query_only=ON');
    const first = compare(input);
    off(first);
    assert.equal(first.status, 'synthetic_match', first.reason);
    assert.deepEqual(first.usagePeriod, january);
    assert.deepEqual(first.pendingBasePeriod, february);
    assert.equal(first.baseMinor, base);
    assert.equal(first.closedBasePlusUsageMinor, base + 7 * rate);
    assert.equal(first.pendingSubtotalMinor, base + 7 * rate);
    assert.equal(first.originalSetupMinor, 0);
    assert.deepEqual(compare(input), first);
    db.exec('PRAGMA query_only=OFF');
    record(compare, input, first);
    const b = nextRenewal(setup);
    held(compare(b));
    ledger.reviewMonth(b.closed);
    db.exec('PRAGMA query_only=ON');
    const result = compare(b);
    off(result);
    assert.equal(result.status, 'synthetic_match', result.reason);
    assert.equal(result.closedBasePlusUsageMinor, base);
    assert.equal(result.closedUsageMinor, 0);
    assert.equal(result.pendingSubtotalMinor, base);
    for (const reused of [input.initial, input.pending]) {
      const conflict = structuredClone(b);
      conflict.pending.invoiceKey = reused.invoiceKey;
      const rejected = compare(conflict);
      held(rejected);
      assert.equal(rejected.reason, 'document_conflict');
    }
    db.exec('PRAGMA query_only=OFF');
    record(compare, b, result);
    record(compare, b, result, true);
    b.initial = input.initial;
    held(compare(b));
  }
});

test('a preview alone cannot establish which document covered the next base', t => {
  const setup = arrange(t);
  const { db, compare, input, ledger } = setup;
  assert.equal(compare(input).status, 'synthetic_match');
  const b = nextRenewal(setup);
  ledger.reviewMonth(b.closed);
  db.exec('PRAGMA query_only=ON');
  const counts = db.prepare('SELECT COUNT(*) AS receipts, total_changes() AS writes FROM reviewed_invoice_documents');
  const before = counts.get();
  assert.equal(before.receipts, 0);
  const unresolved = compare(b);
  held(unresolved);
  assert.equal(unresolved.reason, 'prior_review_required');
  assert.deepEqual(counts.get(), before);
});

test('reopening the ledger preserves both identities and a comparison never changes their owner', t => {
  const path = join(tmpdir(), 'launch-pending-' + randomUUID() + '.sqlite');
  const database = new DatabaseSync(path);
  t.after(() => { if (database.isOpen) database.close(); unlinkSync(path); });
  const { input, compare, config } = arrange(t, { database });
  const review = compare(input);
  record(compare, input, review);
  database.close();
  const db = new DatabaseSync(path);
  try {
    const reopened = createLaunchPendingReview({ ...config, db });
    const counts = db.prepare('SELECT COUNT(*) AS receipts, total_changes() AS writes FROM reviewed_invoice_documents');
    const before = counts.get();
    assert.equal(before.receipts, 2);
    record(reopened, input, review, true);
    db.exec('PRAGMA query_only=ON');
    assert.deepEqual(reopened(input), review);
    for (const key of ['initial', 'pending']) {
      const replacement = structuredClone(input);
      replacement[key].invoiceKey = 'replacement';
      held(reopened(replacement));
    }
    assert.deepEqual(counts.get(), before);
  } finally { db.close(); }
});

test('locations in one organization cannot share an invoice, even with equal totals', t => {
  const first = arrange(t);
  const other = arrange(t, { database: first.db, tag: 'other', rows: [usage('other', minutes)] });
  const firstRead = first.compare(first.input), otherRead = other.compare(other.input);
  assert.equal(otherRead.status, 'synthetic_match');
  record(first.compare, first.input, firstRead);
  held(other.compare.recordDocuments(other.input, otherRead.comparisonRevision));
  for (const key of ['initial', 'pending']) {
    held(other.compare(other.input));
    other.input[key].invoiceKey += '_other';
  }
  // The same local line keys are legitimate on separate documents.
  record(other.compare, other.input, other.compare(other.input));
  assert.deepEqual(first.compare(first.input), firstRead);
  const independent = arrange(t, { database: first.db, tag: 'separate', rows: [usage('separate', minutes)],
    scope: { ...first.f.scope, billingOrganizationId: 'separate_organization' } });
  record(independent.compare, independent.input, independent.compare(independent.input));
});

test('a reviewed invoice can only receive the closed usage of its own location', t => {
  const setup = arrange(t);
  const { input, compare, ledger, db } = setup;
  record(compare, input, compare(input));
  const next = nextRenewal(setup);
  ledger.reviewMonth(next.closed);
  const observe = (batch, invoiceKey, sequence = 1, state = 'invoiced') => ledger.observeInvoice({
    scope: batch.snapshot.service.scope, period: batch.scenario.period, kind: 'voice',
    sourceKey: batch.scenario.records[0].callKey, subscriptionKey: batch.mapping.billingSubscriptionId,
    invoiceKey, billingCustomerId: batch.mapping.billingCustomerId, providerUsageKey: 'provider_item',
    sequence, state, version: 1, observedAtMs: batch.observedAtMs + sequence,
    complete: true, exactMatches: 1, readback: 'independent' });
  assert.deepEqual(observe(input.closed, input.initial.invoiceKey).holds, ['invoice_already_bound']);
  assert.deepEqual(observe(input.closed, 'unreviewed').holds, ['invoice_already_bound']);
  assert.deepEqual(observe(next.closed, input.pending.invoiceKey).holds, ['invoice_already_bound']);
  assert.deepEqual(ledger.reviewInitialBase(input.closed, 'unreviewed').holds, ['invoice_already_bound']);
  assert.deepEqual(ledger.reviewUnpostedMonth(next.closed, input.pending.invoiceKey).holds, ['invoice_already_bound']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_history').get().n, 0);
  assert.equal(observe(input.closed, input.pending.invoiceKey).duplicate, false);
  assert.equal(observe(input.closed, input.pending.invoiceKey).duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invoice_history').get().n, 1);
  setup.clock.at = january.endMs + 100;
  held(compare(input));
  assert.equal(observe(input.closed, input.pending.invoiceKey, 2, 'void_pending').state, 'void_pending');
  assert.equal(observe(input.closed, 'replacement', 3, 'corrected').state, 'corrected');
  assert.equal(observe(input.closed, 'replacement', 3, 'corrected').duplicate, true);
});

test('changed evidence, contention or a failed second insert cannot create a partial receipt', t => {
  const { compare, input, db, config, clock } = arrange(t);
  const review = compare(input);
  const receipts = db.prepare('SELECT COUNT(*) AS n FROM reviewed_invoice_documents');
  input.pending.lines[0].lineKey += '_new';
  const changed = compare.recordDocuments(input, review.comparisonRevision);
  held(changed);
  assert.equal(changed.reason, 'comparison_changed');
  const current = compare(input);
  let reads = 0;
  const expires = createLaunchPendingReview({ ...config, now: () => clock.at + (++reads > 2 ? 1000 : 0) });
  held(expires.recordDocuments(input, current.comparisonRevision));
  assert.equal(db.isTransaction, false);
  db.exec('BEGIN IMMEDIATE');
  held(compare.recordDocuments(input, current.comparisonRevision));
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  db.exec(`CREATE TEMP TRIGGER reject_renewal BEFORE INSERT ON reviewed_invoice_documents
    WHEN NEW.usage_month IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`);
  held(compare.recordDocuments(input, current.comparisonRevision));
  assert.equal(receipts.get().n, 0);
  db.exec('DROP TRIGGER reject_renewal');
  record(compare, input, current);
});

test('an approved setup is separate and appears exactly once, including an idle paid month', t => {
  const { compare, input } = arrange(t, { rows: [], excess: 0, policy: { includedBusinesses: 0 },
    setup: { decision: 'quoted', quoteRef: 'quote', amountMinor: 1234, kind: 'custom' } });
  const result = compare(input);
  assert.equal(result.status, 'synthetic_match', result.reason);
  assert.equal(result.originalSetupMinor, 1234);
  assert.equal(result.closedBasePlusUsageMinor, base);
  assert.equal(result.pendingSubtotalMinor, base);
  const setup = input.initial.lines.pop();
  input.initial.subtotalMinor -= 1234;
  held(compare(input));
  input.pending.lines.push(setup);
  input.pending.subtotalMinor += 1234;
  held(compare(input));
});

test('the same total cannot hide a different document, activation, period, rate, owner or dispatch setting', t => {
  const { compare, input } = arrange(t);
  for (const change of [
    x => { x.closed.snapshot.billing.subscription.termChangeAtMs = january.endMs; },
    x => { x.pending.usageRevision = 'c'.repeat(64); },
    x => { x.initial = null; }, x => { x.initial.complete = false; },
    x => { x.initial.invoiceKey = x.pending.invoiceKey; },
    x => { x.initial.lines[0].lineKey = x.pending.lines[0].lineKey; },
    x => { x.pending.usagePeriod = { ...february }; }, x => { x.pending.basePeriod = { ...january }; },
    x => { x.pending.lines[1].period = { ...february }; },
    x => { x.pending.lines[1].quantity = 1; x.pending.lines[1].rateMinor *= 7; },
    x => { x.pending.scope.locationKey = 'other'; }, x => { x.pending.activationReference = 'other'; },
    x => { x.pending.customerKey = 'other'; }, x => { x.pending.agreementRef = 'other'; },
    x => { x.pending.currency = 'other'; }, x => { x.pending.lines.push(x.pending.lines[0]); },
    x => { x.pending.automaticCollection = true; }, x => { x.initial.automaticDelivery = true; },
    x => { x.pending.source = 'write_response'; }, x => { x.pending.status = 'sent'; },
    x => { x.pending.lines[1].kind = 'setup'; }, x => { x.pending.lines[1].lineKey = 'bad key'; },
    x => { x.pending.subtotalMinor -= rate; x.pending.lines[1].quantity--; x.pending.lines[1].amountMinor -= rate; },
    x => { x.following.snapshot.service.startedAtMs++; }, x => { x.closed.snapshot.service.origin = 'demo'; },
    x => { x.closed.snapshot.billing.subscription.status = 'canceled'; },
    x => { x.pending.observedAtMs = january.endMs + 101; },
  ]) {
    const copy = structuredClone(input);
    change(copy);
    held(compare(copy));
  }
  assert.equal(compare(input).status, 'synthetic_match');
});

test('a retained cancellation outweighs an earlier active projection of the next period', t => {
  const { input, compare, ledger } = arrange(t);
  assert.equal(compare(input).status, 'synthetic_match');
  const stop = structuredClone(input.following);
  stop.observedAtMs = january.endMs + 60;
  Object.assign(stop.snapshot.billing.subscription, { status: 'canceled', cancellationAtMs: january.endMs + 50 });
  assert.equal(ledger.reviewMonth(stop).status, 'reconciliation_required');
  held(compare(input));
});

test('a pending base checks an existing next month without registering or advancing one', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const { db, compare, ledger, input } = arrange(t, { entryKind });
    const counts = db.prepare(`SELECT (SELECT COUNT(*) FROM usage_months) AS months,
      (SELECT COUNT(*) FROM allowance_owners) AS owners, total_changes() AS writes`);
    const original = counts.get();
    assert.equal(original.months, 1);
    assert.equal(original.owners, 1);
    db.exec('PRAGMA query_only=ON');
    const proposed = compare(input);
    assert.equal(proposed.status, 'synthetic_match', proposed.reason);
    assert.deepEqual(counts.get(), original);
    db.exec('PRAGMA query_only=OFF');
    assert.equal(ledger.reviewMonth(input.following).status, 'pending_invoice_review');
    const registered = counts.get();
    assert.equal(registered.months, 2);
    assert.equal(registered.owners, 2);
    db.exec('PRAGMA query_only=ON');
    assert.deepEqual(compare(input), proposed);
    assert.deepEqual(counts.get(), registered);
  }
});

test('a newer invoice read cannot override a conflicting renewal price in the ledger', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const { db, compare, ledger, input, config, saved } = arrange(t, { entryKind });
    const core = fixture();
    core.plans.Launch.monthlyBaseMinor += 100;
    core.plans.Launch.annualBaseMinor += 1080;
    const changed = launchFixture({ core, entryKind }).month(february);
    changed.observedAtMs = january.endMs + 60;
    changed.snapshot.billing.subscription.termChangeAtMs = january.endMs;
    const accepted = createLaunchAgreementReview(config);
    const observation = ledger.reviewMonth(changed);
    assert.equal(observation.status, 'pending_invoice_review');
    assert.equal(observation.chargeMinor, null);
    assert.equal(observation.billingAuthority, false);
    assert.equal(accepted.review(changed).status, 'reconciliation_required');
    assert.equal(accepted.review(input.following).agreementRef, saved.agreementRef);
    input.following.observedAtMs = input.pending.observedAtMs = january.endMs + 70;
    assert.ok(ledger.reviewMonth(input.following).holds.includes('month_binding_conflict'));
    db.exec('PRAGMA query_only=ON');
    held(compare(input));
  }
});

test('another subscription at the same site or a different bound configuration holds the next base', t => {
  for (const replacing of [true, false]) {
    const { db, f, compare, input } = arrange(t);
    const scope = replacing ? { ...f.scope, deploymentId: 'other_deployment', crmDealId: 'other_deal' }
      : { ...f.scope, configurationVersion: 'changed', configurationVersionId: 'alternate' };
    const other = launchFixture(replacing ? { scope, tag: 'other' } : { scope }).month(february);
    other.observedAtMs = input.following.observedAtMs;
    assert.equal(createMonthlyUsageLedger(db, scope).reviewMonth(other).status, 'pending_invoice_review');
    db.exec('PRAGMA query_only=ON');
    held(compare(input));
  }
});

test('a conflicting renewal allowance owner cannot be repaired by matching the closed month', t => {
  const { db, ledger, compare, input } = arrange(t);
  assert.equal(ledger.reviewMonth(input.following).status, 'pending_invoice_review');
  assert.equal(compare(input).status, 'synthetic_match');
  const changed = db.prepare(`UPDATE allowance_owners SET reference = ?
    WHERE month IN (SELECT month FROM usage_months WHERE start_ms = ?)`).run('other_reference', february.startMs);
  assert.equal(changed.changes, 1);
  db.exec('PRAGMA query_only=ON');
  assert.equal(ledger.reviewUnpostedMonth(input.closed, input.pending.invoiceKey).status, 'pending_invoice_review');
  held(compare(input));
});

test('a document replacement changes the comparison revision even if the usage is identical', t => {
  const { input, compare } = arrange(t);
  const first = compare(input);
  input.pending.lines.reverse();
  assert.deepEqual(compare(input), first);
  for (const change of [x => { x.initial.invoiceKey = 'replacement'; },
    x => { x.pending.lines[0].lineKey = 'replacement'; }]) {
    const altered = structuredClone(input);
    change(altered);
    const next = compare(altered);
    assert.equal(next.status, 'synthetic_match');
    assert.equal(next.usagePreviewRevision, first.usagePreviewRevision);
    assert.notEqual(next.comparisonRevision, first.comparisonRevision);
  }
});

test('two partial calls cannot disappear into a whole minute or into a setup line', t => {
  const rows = [usage('one', 0.5), usage('two', 0.5, january.startMs + 60000)];
  const { input, compare } = arrange(t, { rows, excess: 0 });
  held(compare(input));
});

test('a late correction shows the difference for review without changing a pending line', t => {
  const { f, ledger, compare, input } = arrange(t);
  const first = compare(input);
  assert.equal(first.status, 'synthetic_match');
  record(compare, input, first);
  const corrected = usage('prior', minutes - 2);
  corrected.version = 2;
  const changed = f.month(january, { records: [corrected] });
  changed.observedAtMs = january.endMs + 1;
  changed.scenario.snapshot.revision = changed.snapshot.voice.revision = 'c'.repeat(64);
  changed.corrections = [{ kind: 'voice', sourceKey: 'prior', previousVersion: 1, correctionKey: 'verified_edit' }];
  assert.equal(ledger.reviewMonth(changed).corrected, 1);
  held(compare(input));
  input.closed = changed;
  input.initial.observedAtMs++;
  const before = structuredClone(input);
  const r = compare(input);
  off(r);
  assert.equal(r.status, 'adjustment_review', r.reason);
  assert.equal(r.adjustmentPreviewMinor, -2 * rate);
  assert.equal(r.closedBasePlusUsageMinor, base + 5 * rate);
  assert.deepEqual(input, before);
  assert.deepEqual(compare(input), r);
  assert.notEqual(r.comparisonRevision, first.comparisonRevision);
  held(compare.recordDocuments(input, first.comparisonRevision));
  record(compare, input, r, true);
  // A correction flag cannot explain an unrelated, internally consistent amount.
  input.pending.lines[1].quantity++;
  input.pending.lines[1].amountMinor += rate;
  input.pending.subtotalMinor += rate;
  held(compare(input));
});

test('a lost reply, stale lookup or change during comparison cannot release a new preview', t => {
  const { config, db, ledger, compare, input, clock } = arrange(t);
  for (const change of [() => { clock.at += 1000; }, () => db.exec('INSERT INTO proof VALUES (1)'),
    () => { input.pending.automaticDelivery = true; }]) {
    let reads = 0;
    const verify = createLaunchPendingReview({ ...config, now() { if (reads++) change(); return clock.at; } });
    db.exec('CREATE TABLE IF NOT EXISTS proof (id INTEGER)');
    held(verify(input));
    clock.at = january.endMs + 100;
    input.pending.automaticDelivery = false;
  }
  const closed = input.closed;
  const lost = ledger.observeInvoice({ scope: config.scope, period: january, kind: 'voice', sourceKey: 'prior',
    subscriptionKey: closed.scenario.scope.subscriptionKey, sequence: 1, version: 1, state: 'lost_response',
    billingCustomerId: null, providerUsageKey: null, invoiceKey: null, complete: false, exactMatches: null,
    readback: null, observedAtMs: closed.observedAtMs });
  assert.equal(lost.state, 'lost_response');
  held(compare(input));
});
