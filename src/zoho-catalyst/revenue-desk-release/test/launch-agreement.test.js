'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { unlinkSync } = require('node:fs');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { launchFixture } = require('./helpers/launch-agreement');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { fixture } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-commercial-v2');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const february = { startMs: Date.UTC(2026, 1, 1), endMs: Date.UTC(2026, 2, 1) };
const terms = fixture().plans.Launch;
const full = { decision: 'standard_fee', amountMinor: terms.setupMinor };
const guardFor = (db, f) => createLaunchAgreementReview({ db, scope: f.scope, ...f.policy });
const accept = (db, f) => guardFor(db, f).accept(f.batch, f.acceptance, f.setup);

function database(t, file = ':memory:') {
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  return db;
}

function offline(result) {
  assert.equal(result.providerApproval, 'unverified');
  assert.equal(result.setupEligibility, 'independent_history_required');
  assert.equal(result.billingAuthority, false);
  assert.equal(result.postingCapability, false);
  assert.equal(result.automaticBilling, false);
  assert.equal(result.chargeMinor, null);
}

function hold(result) {
  offline(result);
  assert.equal(result.status, 'reconciliation_required');
  assert.equal(result.agreementRef, undefined);
}

test('an active accepted Launch agreement follows the original company, entry, allowance and service period', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const db = database(t), f = launchFixture({ entryKind });
    const guard = guardFor(db, f);
    hold(guard.review(f.batch));
    const first = accept(db, f);
    offline(first);
    assert.equal(first.status, 'verified');
    assert.equal(first.duplicate, false);
    assert.equal(first.setupMinor, 0);
    assert.equal(first.baseMinor, terms.monthlyBaseMinor);
    assert.equal(first.includedVoiceMinutes, terms.includedVoiceMinutes);
    assert.equal(first.voiceOverageMinorPerMinute, fixture().voiceOverageMinorPerMinute);
    assert.ok(Object.isFrozen(first) && Object.isFrozen(first.period));
    assert.deepEqual(accept(db, f), { ...first, duplicate: true });
    const saved = db.prepare('SELECT * FROM launch_agreements').get();
    const { scopeVersion, termsVersion, ...basis } = JSON.parse(saved.accepted_terms);
    assert.match(scopeVersion, /^policy-v1:/);
    assert.equal(termsVersion, f.acceptance.termsVersion);
    assert.deepEqual(basis, { origin: entryKind, plan: 'Launch', frequency: 'monthly', currency: 'USD',
      baseChargeMinor: first.baseMinor, includedVoiceMinutes: first.includedVoiceMinutes,
      voiceOverageMinorPerMinute: first.voiceOverageMinorPerMinute, policyReviewVersion: first.policyReviewVersion,
      acceptedAtMs: f.acceptance.acceptedAtMs, startedAtMs: f.acceptance.startMs,
      firstPeriodEndMs: f.batch.scenario.period.endMs });
    assert.equal(saved.setup_kind, 'standard');
    assert.equal(saved.setup_decision, 'included');
    assert.equal(saved.amount, 0);
    for (const field of ['location', 'pair', 'decision', 'line', 'business', 'deployment', 'paid_acceptance']) assert.match(saved[field], /^[a-f0-9]{64}$/);
    for (const value of [f.setup.pairRef, f.setup.lineRef, f.scope.crmAccountId, f.acceptance.paidAcceptanceId]) {
      assert.ok(!Object.values(saved).includes(value));
    }
    const ledger = createMonthlyUsageLedger(db, f.scope);
    assert.equal(ledger.reviewMonth(f.batch).uniqueItems, 0);
    const next = f.month(february);
    assert.equal(ledger.reviewMonth(next).uniqueItems, 0);
    db.exec('PRAGMA query_only=ON');
    const renewal = guardFor(db, f).review(next);
    assert.equal(renewal.agreementRef, first.agreementRef);
    assert.equal(renewal.initial, false);
    assert.deepEqual(renewal.period, february);
    assert.deepEqual(db.prepare('SELECT * FROM launch_agreements').all(), [saved]);
    hold(guard.accept(next, f.acceptance, f.setup));
  }
});

test('two connections cannot both take the final setup and replay never creates another award', t => {
  const path = join(tmpdir(), 'launch-agreement-' + randomUUID() + '.sqlite');
  const first = new DatabaseSync(path), second = new DatabaseSync(path);
  t.after(() => { first.close(); second.close(); unlinkSync(path); });
  const one = launchFixture(), two = launchFixture({ tag: 'two' }), three = launchFixture({ tag: 'next' });
  assert.equal(accept(first, one).setupMinor, 0);
  const competitor = guardFor(second, three);
  first.exec('BEGIN IMMEDIATE');
  try { hold(competitor.accept(three.batch, three.acceptance, three.setup)); }
  finally { first.exec('ROLLBACK'); }
  assert.equal(accept(first, two).setupMinor, 0);
  assert.equal(accept(second, two).duplicate, true);
  hold(accept(second, three));
  const approved = launchFixture({ tag: 'next', setup: { ...full, decisionRef: 'fee_decision' } });
  const last = accept(second, approved);
  assert.equal(last.setupMinor, terms.setupMinor);
  assert.equal(last.baseMinor, terms.monthlyBaseMinor);
  assert.equal(guardFor(first, approved).review(approved.month(february)).setupMinor, 0);
  assert.equal(first.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 3);
  const reopened = new DatabaseSync(path);
  try {
    assert.equal(accept(reopened, approved).agreementRef, last.agreementRef);
    hold(accept(reopened, launchFixture({ tag: 'more', policy: { includedBusinesses: 7 } })));
    hold(accept(reopened, launchFixture({ tag: 'more', policy: { policyRef: 'replacement' } })));
  } finally { reopened.close(); }
});

test('only an independent paid acceptance can own one activation and the following months', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const db = database(t), f = launchFixture({ entryKind });
    const service = f.batch.snapshot.service;
    const original = service.paidAcceptanceId;
    for (const key of [service.entryEvidenceKey, service.activationReference, service.subscriptionKey,
      f.setup.decisionRef, undefined]) {
      f.acceptance.paidAcceptanceId = service.paidAcceptanceId = key;
      hold(accept(db, f));
    }
    service.paidAcceptanceId = original;
    hold(accept(db, f));
    f.acceptance.paidAcceptanceId = original;
    const first = accept(db, f);
    assert.equal(first.status, 'verified');
    const next = f.month(february);
    next.snapshot.service.paidAcceptanceId = 'different';
    hold(guardFor(db, f).review(next));
    next.snapshot.service.paidAcceptanceId = original;
    assert.equal(guardFor(db, f).review(next).agreementRef, first.agreementRef);
    const other = launchFixture({ entryKind, tag: 'other' });
    other.acceptance.paidAcceptanceId = other.batch.snapshot.service.paidAcceptanceId = original;
    hold(accept(db, other));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
  }
});

function setEntry(f, reference) {
  f.batch.snapshot.entry.evidenceKey = reference;
  f.batch.snapshot.service.entryEvidenceKey = reference;
  f.acceptance.entryEvidenceKey = reference;
  if (f.batch.snapshot.reviewedTest) f.batch.snapshot.reviewedTest.evidenceKey = reference;
}

test('a live or unreviewed test cannot reserve setup, even with a matching paid acceptance', t => {
  const db = database(t);
  const make = () => launchFixture({ entryKind: 'reviewed_free_test' });
  const original = make(), { entry, crm } = original.batch.snapshot;
  for (const change of [
    { Test_Status: 'Live' }, { Test_Status: 'Rolled Back' }, { Test_End_At: null },
    { Results_Review_At: null }, { Results_Review_At: '2029-01-01T00:00:00Z' },
    { Results_Review_At: new Date(entry.reviewedAtMs + 1).toISOString() },
    { Test_End_At: crm.deal.Results_Review_At },
  ]) {
    const f = make();
    Object.assign(f.batch.snapshot.crm.deal, change);
    hold(accept(db, f));
  }
  for (const field of ['Test_Status', 'Test_End_At', 'Results_Review_At']) {
    const f = make();
    delete f.batch.snapshot.crm.deal[field];
    hold(accept(db, f));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  crm.deal.Results_Review_At = new Date(entry.reviewedAtMs).toISOString();
  assert.equal(accept(db, original).status, 'verified');
  const next = original.month(february);
  next.snapshot.crm.deal.Test_Status = 'Live';
  hold(guardFor(db, original).review(next));
});

test('direct qualification cannot bypass a test already recorded on the same Deal', t => {
  const db = database(t);
  const direct = () => launchFixture({ entryKind: 'direct_paid' });
  const empty = { Test_Status: 'Not Started', Test_Start_At: null, Test_End_At: null, Results_Review_At: null };
  for (const patch of [{ Test_Status: 'Live' }, { Test_Status: 'Completed' }, { Test_Status: 'Rolled Back' },
    ...['Test_Start_At', 'Test_End_At', 'Results_Review_At'].map(k => ({ [k]: '2025-12-08T21:10:00Z' }))]) {
    const f = direct();
    Object.assign(f.batch.snapshot.crm.deal, empty, patch);
    hold(accept(db, f));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const f = direct();
  Object.assign(f.batch.snapshot.crm.deal, empty);
  assert.equal(accept(db, f).status, 'verified');
});

test('the same restored test and attended review must precede each new conversion', t => {
  const db = database(t);
  const make = tag => launchFixture({ entryKind: 'reviewed_free_test', tag });
  const original = make('first');
  const { reviewedTest: proof } = original.batch.snapshot;
  const missing = make('first');
  delete missing.batch.snapshot.reviewedTest;
  hold(accept(db, missing));
  for (const patch of [
    { source: 'proposal' }, { testRef: proof.closeoutRef }, { closeoutRef: null }, { clientId: 'other' },
    { crmAccountId: 'other' }, { crmDealId: 'other' }, { locationKey: 'other' }, { billingOrganizationId: 'other' },
    { evidenceKey: 'other' }, { completedAtMs: proof.completedAtMs - 1 }, { verifiedAtMs: proof.completedAtMs },
    { verifiedAtMs: proof.reviewedAtMs + 1 }, { reviewedAtMs: proof.reviewedAtMs - 1 }, { extra: true },
  ]) {
    const other = make('first');
    Object.assign(other.batch.snapshot.reviewedTest, patch);
    hold(accept(db, other));
  }
  const direct = launchFixture({ tag: 'first' });
  direct.batch.snapshot.reviewedTest = proof;
  hold(accept(db, direct));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  assert.equal(accept(db, original).status, 'verified');
  for (const field of ['testRef', 'closeoutRef']) {
    const reused = make('second');
    reused.batch.snapshot.reviewedTest[field] = proof[field];
    hold(accept(db, reused));
    const drift = make('first');
    drift.batch.snapshot.reviewedTest[field] = 'e'.repeat(64);
    hold(accept(db, drift));
    const directReuse = launchFixture({ tag: 'second' });
    setEntry(directReuse, proof[field]);
    hold(accept(db, directReuse));
  }
  const changed = original.month(february);
  changed.snapshot.reviewedTest.verifiedAtMs++;
  hold(guardFor(db, original).review(changed));
  assert.equal(accept(db, make('second')).setupMinor, 0);
  assert.equal(accept(db, original).duplicate, true);
});

test('one Results Review or qualification cannot supply another location or a second origin', t => {
  for (const entryKind of ['reviewed_free_test', 'direct_paid']) {
    const db = database(t);
    const original = launchFixture({ tag: 'first', entryKind });
    const first = accept(db, original);
    const ref = original.acceptance.entryEvidenceKey;
    const otherLocation = { ...original.scope, locationKey: 'second', crmDealId: 'second_deal', deploymentId: 'second' };
    for (const other of [
      launchFixture({ tag: 'second', entryKind }),
      launchFixture({ tag: 'second', entryKind, scope: otherLocation, setup: full }),
      launchFixture({ tag: 'second', entryKind: entryKind === 'direct_paid' ? 'reviewed_free_test' : 'direct_paid' }),
    ]) {
      setEntry(other, ref);
      hold(accept(db, other));
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
    assert.equal(accept(db, original).duplicate, true);
    assert.equal(guardFor(db, original).review(original.month(february)).agreementRef, first.agreementRef);
    assert.equal(accept(db, launchFixture({ tag: 'second', entryKind })).setupMinor, 0);
    const separate = launchFixture({ tag: 'first', entryKind,
      scope: { ...original.scope, billingOrganizationId: 'independent_org' } });
    assert.equal(accept(db, separate).status, 'verified');
  }
});

test('entry evidence stays separate from setup, acceptance and service start decisions', t => {
  const db = database(t), first = launchFixture({ tag: 'first' });
  assert.equal(accept(db, first).status, 'verified');
  const next = launchFixture({ tag: 'second' });
  for (const f of [first, next]) {
    for (const ref of [f.setup.decisionRef, f.acceptance.paidAcceptanceId, f.batch.snapshot.service.activationReference]) {
      setEntry(next, ref);
      hold(accept(db, next));
    }
  }
  const reuse = launchFixture({ tag: 'second' });
  reuse.batch.snapshot.service.paidAcceptanceId = reuse.acceptance.paidAcceptanceId = first.acceptance.entryEvidenceKey;
  hold(accept(db, reuse));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
});

test('a deployment or billing customer claimed by a different owner cannot consume a setup', t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const db = database(t);
    const one = launchFixture({ entryKind }), two = launchFixture({ entryKind, tag: 'two' });
    const accepted = accept(db, one);
    assert.equal(accepted.status, 'verified');
    assert.equal(createMonthlyUsageLedger(db, one.scope).reviewMonth(one.batch).uniqueItems, 0);
    const secondSite = { locationKey: 'other_site', crmDealId: 'other_deal', deploymentId: 'other_deployment' };
    for (const scope of [
      { ...two.scope, deploymentId: one.scope.deploymentId },
      { ...one.scope, ...secondSite, clientId: two.scope.clientId }
    ]) {
      const conflicting = launchFixture({ entryKind, scope, tag: 'conflict',
        setup: scope.crmAccountId === one.scope.crmAccountId ? full : {} });
      hold(accept(db, conflicting));
      assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
    }
    assert.equal(accept(db, two).setupMinor, 0);
    assert.equal(createMonthlyUsageLedger(db, two.scope).reviewMonth(two.batch).uniqueItems, 0);
    assert.equal(guardFor(db, one).review(one.month(february)).agreementRef, accepted.agreementRef);
  }
});

test('a late decision cannot displace an included setup or turn an earlier one into a fee', t => {
  const db = database(t), policy = { includedBusinesses: 1 };
  const awarded = launchFixture({ tag: 'award', firstPeriod: february, policy });
  const first = accept(db, awarded);
  assert.equal(first.setupMinor, 0);
  for (const setup of [{}, full, { decision: 'quoted', quoteRef: 'other_quote', amountMinor: 900 }]) {
    const late = launchFixture({ tag: 'late', policy, setup });
    late.batch.observedAtMs = february.endMs;
    const result = accept(db, late);
    hold(result);
    assert.deepEqual(result.holds, ['setup_order_unverified']);
  }
  assert.deepEqual(accept(db, awarded), { ...first, duplicate: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
  // A separate custom quote cannot displace any standard award.
  const custom = launchFixture({ tag: 'custom', policy, setup: {
    kind: 'custom', decision: 'quoted', quoteRef: 'custom_quote', amountMinor: 900 } });
  assert.equal(accept(db, custom).setupMinor, 900);
  const later = launchFixture({ tag: 'later', policy, firstPeriod: {
    startMs: february.endMs, endMs: Date.UTC(2026, 3, 1) }, setup: full });
  assert.equal(accept(db, later).setupMinor, terms.setupMinor);
  assert.equal(accept(db, awarded).agreementRef, first.agreementRef);
});

test('an inconsistent inclusion marker cannot replay an agreement or release another setup slot', t => {
  const policy = { includedBusinesses: 1 };
  const quote = { kind: 'custom', decision: 'quoted', quoteRef: 'custom_quote', amountMinor: 900 };
  for (const [setup, marker] of [[{}, () => null], [{}, row => row.client], [quote, row => row.business]]) {
    const db = database(t);
    const first = launchFixture({ tag: 'first', policy, setup });
    const saved = accept(db, first);
    assert.equal(saved.status, 'verified');
    const row = db.prepare('SELECT * FROM launch_agreements').get();
    db.prepare('UPDATE launch_agreements SET included_for=?').run(marker(row));
    hold(guardFor(db, first).review(first.batch));
    hold(guardFor(db, first).review(first.month(february)));
    hold(accept(db, first));
    for (const decision of [{}, full]) {
      const next = launchFixture({ tag: 'next', firstPeriod: february, policy, setup: decision });
      const result = accept(db, next);
      hold(result);
      assert.deepEqual(result.holds, ['setup_history_unverified']);
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
    db.prepare('UPDATE launch_agreements SET included_for=?').run(row.included_for);
    assert.deepEqual(accept(db, first), { ...saved, duplicate: true });
  }
});

test('an internally consistent marker cannot move a retained award to another business', t => {
  const db = database(t), f = launchFixture();
  assert.equal(accept(db, f).status, 'verified');
  db.exec('UPDATE launch_agreements SET business=client, included_for=client');
  hold(guardFor(db, f).review(f.month(february)));
  hold(accept(db, f));
  hold(accept(db, launchFixture({ tag: 'later' })));
});

test('changed accepted terms or setup details stop renewal and further setup awards', t => {
  const db = database(t), f = launchFixture();
  assert.equal(accept(db, f).status, 'verified');
  const row = db.prepare('SELECT * FROM launch_agreements').get();
  for (const [field, value] of Object.entries({
    accepted_terms: JSON.stringify({ ...JSON.parse(row.accepted_terms), baseChargeMinor: row.amount }),
    pair: row.line, setup_decision: 'quoted', setup_kind: 'custom', decision_ms: row.decision_ms - 1,
    entry_evidence: row.paid_acceptance
  })) {
    const update = db.prepare(`UPDATE launch_agreements SET ${field}=?`);
    update.run(value);
    hold(guardFor(db, f).review(f.month(february)));
    hold(accept(db, f));
    hold(accept(db, launchFixture({ tag: 'later' })));
    update.run(row[field]);
  }
  assert.equal(guardFor(db, f).review(f.month(february)).agreementRef, row.agreement);
  db.exec('ALTER TABLE launch_agreements DROP COLUMN pair');
  hold(accept(db, f));
  hold(accept(db, launchFixture({ tag: 'later' })));
});

test('an earlier detailed agreement replays without inventing evidence for another entry', t => {
  const db = database(t);
  const f = launchFixture({ entryKind: 'reviewed_free_test' });
  assert.equal(accept(db, f).status, 'verified');
  const row = db.prepare('SELECT * FROM launch_agreements').get();
  const fields = ['subscription', 'organization', 'policy', 'business', 'client', 'customer',
    'location', 'activation', 'reference', 'deal', 'decision', 'line', 'quote', 'included_for',
    'binding', 'approval', 'amount', 'observed_ms', 'decision_ms', 'accepted_terms', 'setup_kind',
    'setup_decision', 'pair', 'deployment', 'paid_acceptance'];
  const prior = createHash('sha256').update(JSON.stringify(['launch-agreement-v3',
    ...fields.map(name => row[name])])).digest('hex');
  db.exec(`ALTER TABLE launch_agreements RENAME TO source_fixture;
    CREATE TABLE launch_agreements AS SELECT ${fields.join(',')},agreement FROM source_fixture;`);
  db.prepare('UPDATE launch_agreements SET agreement=?').run(prior);
  const history = db.prepare('SELECT * FROM launch_agreements').all();
  const next = f.month(february);
  for (const { snapshot } of [f.batch, next]) {
    delete snapshot.reviewedTest;
    for (const name of ['Test_Status', 'Test_End_At', 'Results_Review_At']) delete snapshot.crm.deal[name];
  }
  assert.equal(guardFor(db, f).review(next).agreementRef, prior);
  assert.equal(accept(db, f).agreementRef, prior);
  next.snapshot.crm.deal.Test_Status = 'Live';
  hold(guardFor(db, f).review(next));
  const noEvidence = accept(db, launchFixture({ tag: 'another' }));
  hold(noEvidence);
  assert.deepEqual(noEvidence.holds, ['setup_history_unverified']);
  assert.deepEqual(db.prepare('SELECT * FROM launch_agreements').all(), history);
});

test('prior receipt formats remain readable and cannot allocate another setup', t => {
  for (const timed of [false, true]) {
    const db = database(t), f = launchFixture();
    assert.equal(accept(db, f).status, 'verified');
    const row = db.prepare('SELECT * FROM launch_agreements').get();
    const facts = [row.binding, row.approval, row.policy, row.amount];
    if (timed) facts.push(row.decision_ms);
    const previous = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
    db.exec(`ALTER TABLE launch_agreements RENAME TO source_fixture;
      CREATE TABLE launch_agreements AS SELECT subscription, organization, policy, business, client, customer,
        location, activation, reference, deal, decision, line, quote, included_for, binding, approval, amount,
        observed_ms, agreement${timed ? ', decision_ms' : ''} FROM source_fixture;`);
    db.prepare('UPDATE launch_agreements SET agreement=?').run(previous);
    delete f.acceptance.paidAcceptanceId;
    delete f.batch.snapshot.service.paidAcceptanceId;
    const following = f.month(february);
    delete following.snapshot.service.paidAcceptanceId;
    assert.equal(guardFor(db, f).review(following).agreementRef, previous);
    assert.equal(accept(db, f).agreementRef, previous);
    const next = accept(db, launchFixture({ tag: 'later' }));
    hold(next);
    assert.deepEqual(next.holds, ['setup_history_unverified']);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
    db.exec('UPDATE launch_agreements SET included_for=NULL');
    hold(guardFor(db, f).review(f.month(february)));
    hold(accept(db, f));
  }
});

test('another site for the same business cannot reset eligibility or consume the next business slot', t => {
  const db = database(t), f = launchFixture();
  const first = accept(db, f);
  const scope = { ...f.scope, locationKey: 'other_site', crmDealId: 'second_deal', deploymentId: 'other_deployment' };
  const other = launchFixture({ tag: 'other', scope });
  hold(accept(db, other));
  const paid = launchFixture({ tag: 'other', scope, setup: full });
  assert.equal(accept(db, paid).setupMinor, terms.setupMinor);
  assert.equal(accept(db, launchFixture({ tag: 'new' })).setupMinor, 0);
  const changed = launchFixture({ scope: { ...f.scope, configurationVersion: 'new_coverage',
    configurationVersionId: 'new_schedule' } });
  assert.equal(guardFor(db, changed).review(changed.month(february)).agreementRef, first.agreementRef);
  hold(accept(db, changed));
  hold(accept(db, launchFixture({ scope, tag: 'other', setup: { ...full, lineRef: f.setup.lineRef } })));
});

test('a supported standard installation and a separately accepted custom quote have distinct evidence', t => {
  const db = database(t);
  for (const setup of [{ supported: false }, { status: 'pending' }, { amountMinor: 1 },
    { businessRef: 'wrong' }, { lineRef: null }, { pairRef: null }, { policyRef: 'other' },
    { approvedAtMs: february.startMs }, { kind: 'custom' }, { kind: 'custom', ...full },
    { kind: 'custom', decision: 'quoted', amountMinor: 4700 }, { secondLine: 'extra' }]) {
    hold(accept(db, launchFixture({ setup })));
  }
  const quote = { kind: 'custom', supported: false, decision: 'quoted', amountMinor: 4700, quoteRef: 'custom_quote' };
  const custom = launchFixture({ setup: quote });
  assert.equal(accept(db, custom).setupMinor, quote.amountMinor);
  hold(accept(db, launchFixture({ setup: { ...quote, amountMinor: 4800 } })));
  hold(accept(db, launchFixture({ setup: quote, tag: 'another' })));
  assert.equal(accept(db, launchFixture({ tag: 'another' })).setupMinor, 0);
});

test('an unchanged decision reference cannot authorize different setup terms before the first save', t => {
  const db = database(t);
  const setup = { kind: 'custom', supported: false, decision: 'quoted', amountMinor: 4700, quoteRef: 'quoted_work' };
  for (const change of [
    f => { f.setup.amountMinor++; }, f => { f.setup.quoteRef = 'another_quote'; },
    f => { f.setup.lineRef = 'another_line'; }, f => { f.setup.pairRef = 'another_pair'; },
    f => { delete f.acceptance.setupDecision; }, f => { f.acceptance.setupDecision = f.setup; },
  ]) {
    const f = launchFixture({ setup });
    change(f);
    hold(accept(db, f));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const approved = launchFixture({ setup });
  assert.equal(accept(db, approved).duplicate, false);
  assert.equal(accept(db, approved).duplicate, true);
});

test('an included setup needs no later fee assumption and a missing later fee stays unresolved', t => {
  const db = database(t), core = fixture();
  core.plans.Launch.setupMinor = 0;
  const policy = { includedBusinesses: 1 };
  const first = accept(db, launchFixture({ core, policy }));
  assert.equal(first.status, 'verified');
  assert.equal(first.setupMinor, 0);
  const second = { tag: 'after', core, policy };
  hold(accept(db, launchFixture({ ...second, setup: { decision: 'standard_fee', amountMinor: 0 } })));
  assert.equal(accept(db, launchFixture({ ...second, setup: {
    decision: 'quoted', quoteRef: 'verified_quote', amountMinor: 5100 } })).setupMinor, 5100);
});

test('only exact approved activation and setup evidence can occupy a slot', t => {
  const db = database(t);
  for (const alter of [
    f => { f.acceptance.status = 'draft'; }, f => { f.acceptance.setupDecisionRef = 'other'; },
    f => { f.acceptance.startMs++; }, f => { f.acceptance.termsVersion = 'different'; },
    f => { delete f.acceptance.paidAcceptanceId; }, f => { delete f.batch.snapshot.service.paidAcceptanceId; },
    f => { f.batch.snapshot.billing.subscription.paidAcceptanceId = 'different'; },
    f => { f.batch.snapshot.entry.approvedAtMs = february.startMs; },
    f => { f.batch.snapshot.billing.subscription.activationReference = null; },
    f => { f.batch.snapshot.billing.subscription.periodReadback = 'proposed'; },
    f => { f.batch.snapshot.billing.subscription.period = f.batch.scenario.period; },
    f => { f.batch.snapshot.billing.subscription.period = f.batch.mapping.allowancePeriod; },
    f => { f.batch.snapshot.billing.subscription.scope = { ...f.scope, locationKey: 'elsewhere' }; },
    f => { f.batch.snapshot.billing.subscriptionPages[0].items[0].deploymentId = 'elsewhere'; },
    f => { f.batch.snapshot.billing.subscriptionPages[0].items[0] = f.batch.snapshot.billing.subscription; },
    f => { delete f.batch.mapping.allowancePeriod; }, f => { f.batch.snapshot.billing.subscription.period.endMs--; },
    f => { f.batch.snapshot.billing.subscription.status = 'inactive'; },
    f => { f.batch.snapshot.billing.subscriptionPages[0].items[0].status = 'canceled'; },
    f => { f.batch.snapshot.billing.subscriptionPages[0].items[0].period = february; },
    f => { f.batch.snapshot.crm.account.id = 'other'; }, f => { f.batch.snapshot.billing.customerPages = []; },
    f => { f.batch.scenario.scenarioBasis = 'live'; }, f => { f.batch.scenario.policy.rounding = null; },
  ]) {
    const f = launchFixture();
    alter(f);
    hold(accept(db, f));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const f = launchFixture();
  assert.equal(accept(db, f).duplicate, false);
  f.batch.observedAtMs--;
  hold(accept(db, f));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 1);
});

test('an exact lookup cannot override conflicting ownership on another page or in customer detail', t => {
  const db = database(t), f = launchFixture();
  const reader = guardFor(db, f);
  function anotherPage(pages, patch) {
    pages[0].hasMorePage = true;
    pages.push({ page: 2, hasMorePage: false, items: [{ ...pages[0].items[0], ...patch }] });
  }
  const conflicts = [
    b => { b.customer = { ...b.customer, billingOrganizationId: 'other' }; },
    b => { b.customer = { ...b.customer, scope: { ...f.scope, locationKey: 'other' } }; },
    b => { b.customerPages[0].items[0] = { ...b.customer, scope: { ...f.scope, clientId: 'other' } }; },
    b => anotherPage(b.customerPages, { crmAccountId: 'other' }),
    b => anotherPage(b.subscriptionPages, { referenceId: 'other' }),
    b => anotherPage(b.subscriptionPages, { referenceId: 'other', customerId: 'other' }),
  ];
  for (const change of conflicts) {
    const batch = structuredClone(f.batch);
    change(batch.snapshot.billing);
    hold(reader.accept(batch, f.acceptance, f.setup));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const accepted = reader.accept(f.batch, f.acceptance, f.setup);
  assert.equal(accepted.status, 'verified');
  db.exec('PRAGMA query_only=ON');
  for (const change of conflicts) {
    const next = f.month(february);
    change(next.snapshot.billing);
    hold(reader.review(next));
  }
  const next = f.month(february);
  const { customerPages, subscriptionPages } = next.snapshot.billing;
  anotherPage(customerPages, { crmAccountId: f.scope.crmAccountId + '_suffix', customerId: 'other', clientId: 'other' });
  anotherPage(subscriptionPages, { subscriptionId: 'other', referenceId: next.mapping.subscriptionReference + '_suffix' });
  assert.equal(reader.review(next).agreementRef, accepted.agreementRef);
});

test('published subscription facts must match on detail, exact hits and renewal, even if both reads agree', t => {
  const db = database(t), f = launchFixture();
  const reader = guardFor(db, f);
  const conflicts = [
    { plan: 'Growth' }, { frequency: 'annual' }, { billingFrequency: 'annual' }, { currency: 'EUR' },
    { trial: true }, { isTrial: true }, { engagementType: 'free_test' }, { termsVersion: 'other' },
    { policyReviewVersion: 'other' }, { monthlyBaseMinor: terms.monthlyBaseMinor + 1 },
    { includedVoiceMinutes: terms.includedVoiceMinutes + 1 }, { setupMinor: terms.setupMinor },
    { voiceOverageMinorPerMinute: fixture().voiceOverageMinorPerMinute + 1 },
    { billingSubscriptionId: 'other' }, { subscriptionKey: 'other' }, { futureTerms: 'unknown' },
  ];
  const selectors = [b => [b.subscription], b => [b.subscriptionPages[0].items[0]],
    b => [b.subscription, b.subscriptionPages[0].items[0]]];
  function conflicting(batch, inspect) {
    for (const change of conflicts) {
      for (const select of selectors) {
        const copy = structuredClone(batch);
        for (const row of select(copy.snapshot.billing)) Object.assign(row, change);
        hold(inspect(copy));
      }
    }
  }
  conflicting(f.batch, batch => reader.accept(batch, f.acceptance, f.setup));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  const matching = { plan: 'Launch', frequency: 'monthly', currency: 'USD', engagementType: 'paid_service',
    trial: false, termsVersion: f.acceptance.termsVersion, policyReviewVersion: f.acceptance.policyReviewVersion,
    monthlyBaseMinor: terms.monthlyBaseMinor, includedVoiceMinutes: terms.includedVoiceMinutes, setupMinor: 0 };
  const billing = f.batch.snapshot.billing;
  Object.assign(billing.subscription, matching);
  Object.assign(billing.subscriptionPages[0].items[0], matching);
  const first = accept(db, f);
  assert.equal(first.status, 'verified');
  conflicting(f.batch, batch => reader.accept(batch, f.acceptance, f.setup));
  conflicting(f.month(february), batch => reader.review(batch));
  assert.deepEqual(accept(db, f), { ...first, duplicate: true });
  const next = f.month(february);
  const pages = next.snapshot.billing.subscriptionPages;
  pages[0].hasMorePage = true;
  const hit = pages[0].items[0];
  pages[0].items[0] = { ...hit, referenceId: hit.referenceId + '_another', subscriptionId: 'another', trial: true };
  pages.push({ page: 2, hasMorePage: false, items: [{ ...hit, ...matching }] });
  assert.equal(reader.review(next).agreementRef, first.agreementRef);
  pages[1].items[0].currency = 'EUR';
  hold(reader.review(next));
});

test('a contradictory normalized envelope cannot be rescued by a valid subscription', t => {
  const db = database(t), f = launchFixture({ entryKind: 'reviewed_free_test' });
  const reader = guardFor(db, f);
  for (const select of [b => b.scenario, b => b.mapping, b => b.snapshot, b => b.snapshot.service,
    b => b.snapshot.crm.deal, b => b.snapshot.billing, b => b.snapshot.billing.customer,
    b => b.snapshot.billing.customerPages[0].items[0]]) {
    const batch = structuredClone(f.batch);
    select(batch).engagementType = 'free_test';
    hold(reader.accept(batch, f.acceptance, f.setup));
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_agreements').get().n, 0);
  assert.equal(accept(db, f).status, 'verified');
});

test('another owner, service start or entry cannot reuse the accepted subscription', t => {
  const db = database(t), f = launchFixture();
  const result = accept(db, f);
  assert.equal(result.status, 'verified');
  for (const other of [
    launchFixture({ firstPeriod: february }),
    launchFixture({ entryKind: 'reviewed_free_test' }),
    launchFixture({ scope: { ...f.scope, deploymentId: 'other_deployment' } }),
    launchFixture({ scope: { ...f.scope, locationKey: 'other_site' } }),
    launchFixture({ tag: 'other', scenario: { scope: { subscriptionKey: f.batch.scenario.scope.subscriptionKey } } }),
  ]) {
    hold(accept(db, other));
    hold(guardFor(db, other).review(other.batch));
  }
  // Completed service can still be reconciled, but a late canceled
  // subscription cannot allocate a fresh installation.
  f.batch.observedAtMs = february.startMs;
  Object.assign(f.batch.snapshot.billing.subscription, { status: 'canceled', cancellationAtMs: february.startMs });
  assert.equal(guardFor(db, f).review(f.batch).agreementRef, result.agreementRef);
  hold(accept(database(t), f));
});

test('even internally consistent replacement month terms cannot replace the original acceptance', t => {
  const db = database(t), f = launchFixture();
  const saved = accept(db, f);
  assert.equal(saved.status, 'verified');
  const reader = guardFor(db, f);
  for (const edit of [
    core => { core.plans.Launch.setupMinor++; }, core => { core.plans.Launch.includedVoiceMinutes++; },
    core => { core.voiceOverageMinorPerMinute++; },
    core => { core.plans.Launch.monthlyBaseMinor += 100; core.plans.Launch.annualBaseMinor += 1080; },
    core => { core.policyVersions.usageLimits = 'policy-v1:' + 'c'.repeat(64); },
  ]) {
    const core = fixture();
    edit(core);
    hold(reader.review(launchFixture({ core }).month(february)));
  }
  for (const overrides of [{ plan: 'Growth' }, { plan: 'Scale' }, { frequency: 'annual' },
    { policy: { ...f.batch.scenario.policy, rounding: 'different' } }]) hold(reader.review(f.month(february, overrides)));
  const changed = f.month(february);
  changed.snapshot.service.acceptedAtMs--;
  hold(reader.review(changed));
  assert.equal(reader.review(f.month(february)).agreementRef, saved.agreementRef);
});

test('confirmed UTC anniversaries clamp in February and recover the original day in March', t => {
  const db = database(t), firstPeriod = { startMs: Date.UTC(2028, 0, 31), endMs: Date.UTC(2028, 1, 29) };
  const f = launchFixture({ firstPeriod });
  const reader = guardFor(db, f);
  const saved = accept(db, f);
  assert.equal(saved.status, 'verified');
  const row = db.prepare('SELECT accepted_terms FROM launch_agreements').get();
  assert.equal(JSON.parse(row.accepted_terms).firstPeriodEndMs, firstPeriod.endMs);
  const next = { startMs: firstPeriod.endMs, endMs: Date.UTC(2028, 2, 31) };
  assert.equal(reader.review(f.month(next)).agreementRef, saved.agreementRef);
  for (const period of [{ ...next, startMs: next.startMs + 1 }, { ...next, endMs: Date.UTC(2028, 2, 29) },
    { ...next, endMs: next.endMs - 1 }, { ...next, startMs: next.startMs + 86400000 }]) {
    hold(reader.review(f.month(period)));
  }
  const canceled = f.month(next);
  Object.assign(canceled.snapshot.billing.subscription, { status: 'canceled', cancellationAtMs: next.endMs - 1 });
  hold(reader.review(canceled));
  const revised = f.month(next);
  revised.snapshot.billing.subscription.termChangeAtMs = next.startMs;
  hold(reader.review(revised));
});
