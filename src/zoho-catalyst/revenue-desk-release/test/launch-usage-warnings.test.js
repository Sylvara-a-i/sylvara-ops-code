'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { unlinkSync } = require('node:fs');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchUsageWarnings } = require('../lib/launch-usage-warnings');
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { launchFixture } = require('./helpers/launch-agreement');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { fixture } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-commercial-v2');
const { call, january } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const minute = 60000, hour = 60 * minute;
const february = { startMs: january.endMs, endMs: Date.UTC(2026, 2, 1) };
const terms = fixture().plans.Launch;
const included = terms.includedVoiceMinutes * minute;
const threshold = 6200; // Fictional policy, unrelated to any customer agreement.
const approaching = included * threshold / 10000;
const count = db => db.prepare('SELECT COUNT(*) n FROM launch_warning_previews').get().n;

function setup(t, f = launchFixture(), external) {
  const db = external ?? new DatabaseSync(':memory:');
  if (!external) t.after(() => db.close());
  const clock = { at: january.startMs + 10 * hour };
  const options = { db, scope: f.scope, ...f.policy, now: () => clock.at, maxAgeMs: 5000,
    warningPolicy: { status: 'reviewed', policyReviewVersion: f.acceptance.policyReviewVersion,
      approachingBasisPoints: threshold } };
  const preview = createLaunchUsageWarnings(options);
  const agreement = createLaunchAgreementReview(options);
  f.batch.observedAtMs = january.startMs + 1;
  function accept() {
    assert.equal(agreement.accept(f.batch, f.acceptance, f.setup).status, 'verified');
  }
  let revision = 0;
  function read(parts, period = january, version = 1) {
    const prefix = f.scope.locationKey + '_' + period.startMs + '_';
    const records = parts.map((ms, i) => ({ ...call(prefix + i, ms, period.startMs + (i + 1) * hour), version }));
    const snapshot = { revision: (++revision).toString(16).padStart(64, '0'), complete: true };
    const batch = f.month(period, { records, snapshot });
    batch.observedAtMs = clock.at = period.startMs + 10 * hour + revision;
    if (version > 1) batch.corrections = [{ kind: 'voice', sourceKey: records[0].callKey,
      previousVersion: version - 1, correctionKey: 'correct_' + version }];
    return batch;
  }
  return { db, read, clock, options, accept, preview };
}

function check(row, status = 'reconciliation_required', level = null) {
  assert.ok(Object.isFrozen(row));
  assert.deepEqual(row, { billingAuthority: false, postingCapability: false, synchronizationAttempted: false,
    chargeMinor: null, automaticBilling: false, deliveryAttempted: false, providerApproval: 'unverified', status, level });
}

test('exact milliseconds can cross each level once, without projecting a rounded charge', t => {
  const { db, read, accept, preview } = setup(t);
  accept();
  const parts = [approaching - 1];
  check(preview(read(parts)), 'below');
  parts.push(1);
  const approachingBatch = read(parts);
  check(preview(approachingBatch), 'preview', 'approaching');
  check(preview(approachingBatch), 'suppressed');
  parts.push(included - approaching);
  check(preview(read(parts)), 'preview', 'reached');
  parts.push(1);
  const passed = read(parts);
  check(preview(passed), 'preview', 'passed');
  passed.snapshot.service.coverageMode = 'AlwaysOn';
  passed.scenario.records.push(structuredClone(passed.scenario.records[0]));
  check(preview(passed), 'suppressed');
  assert.equal(count(db), 3);
  check(preview(read([approaching], february)), 'preview', 'approaching');
  assert.equal(count(db), 4);
});

test('a corrected drop, re-entry and restart cannot replay or backfill an escalation', t => {
  const file = join(tmpdir(), 'launch-warnings-' + randomUUID() + '.sqlite');
  const first = new DatabaseSync(file);
  const { read, accept, preview, options } = setup(t, launchFixture(), first);
  try {
    accept();
    check(preview(read([included + 1])), 'preview', 'passed');
    check(preview(read([minute], january, 2)), 'below');
  } finally { first.close(); }
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); unlinkSync(file); });
  const resumed = createLaunchUsageWarnings({ ...options, db });
  check(resumed(read([approaching], january, 3)), 'suppressed');
  check(resumed(read([included + minute], january, 4)), 'suppressed');
  assert.equal(count(db), 1);
});

test('the same business has separate allowances for independently enrolled locations', t => {
  const original = launchFixture();
  const one = setup(t, original);
  one.accept();
  const second = launchFixture({ tag: 'other', scope: { ...original.scope, locationKey: 'another_site',
    deploymentId: 'other_deployment', crmDealId: 'other_deal' },
  setup: { decision: 'standard_fee', amountMinor: terms.setupMinor } });
  const two = setup(t, second, one.db);
  two.accept();
  check(one.preview(one.read([included])), 'preview', 'reached');
  check(two.preview(two.read([included])), 'preview', 'reached');
  assert.equal(count(one.db), 2);
});

test('a different deployment cannot claim the original warning before the enrolled office', t => {
  const f = launchFixture();
  const original = setup(t, f);
  original.accept();
  const other = setup(t, launchFixture({ scope: { ...f.scope, deploymentId: 'different_deployment' } }), original.db);
  check(other.preview(other.read([included])));
  assert.equal(count(original.db), 0);
  check(original.preview(original.read([included])), 'preview', 'reached');
  check(original.preview(original.read([included])), 'suppressed');
  assert.equal(count(original.db), 1);
});

test('refuse unbound, incomplete, conflicting, expired or future evidence without consuming a preview', t => {
  const { db, read, accept, preview, clock, options } = setup(t);
  check(preview(read([included])));
  accept();
  for (const edit of [
    b => { b.snapshot.service.termsVersion = 'replacement'; },
    b => { b.snapshot.billing.subscription.periodReadback = 'proposed'; },
    b => { b.snapshot.billing.subscription.scope = { ...b.snapshot.billing.scope, locationKey: 'other_site' }; },
    b => { b.snapshot.billing.subscription.period = b.scenario.period; },
    b => { b.scenario.snapshot.complete = false; }, b => { b.snapshot.voice.complete = false; },
    b => { b.snapshot.voice.sessions[0].finalUsageVerified = false; },
    b => { b.scenario.records[0].durationMs = null; }, b => { b.snapshot.voice.sessions = []; },
    b => { b.observedAtMs++; }, b => { b.observedAtMs -= options.maxAgeMs; },
    b => { b.observedAtMs = clock.at = january.endMs; },
  ]) {
    const batch = read([included]);
    edit(batch);
    check(preview(batch));
  }
  const valid = read([included]);
  assert.equal(count(db), 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM launch_warning_policy').get().n, 0);
  check(preview(valid), 'preview', 'reached');
  const stale = structuredClone(valid);
  stale.observedAtMs--;
  check(preview(stale));
});

test('reviewed thresholds are required, immutable and tied to the accepted version', t => {
  const { options, accept, read, preview } = setup(t);
  const withPolicy = changes => createLaunchUsageWarnings({ ...options,
    warningPolicy: { ...options.warningPolicy, ...changes } });
  for (const edit of [{ status: 'draft' }, { recipient: null }, { approachingBasisPoints: 0 },
    { approachingBasisPoints: 10000 }, { approachingBasisPoints: 1.1 }]) assert.throws(() => withPolicy(edit));
  accept();
  const batch = read([approaching]);
  check(withPolicy({ policyReviewVersion: 'different' })(batch));
  check(preview(batch), 'preview', 'approaching');
  check(withPolicy({ approachingBasisPoints: threshold - 1 })(read([approaching], february)));
});

test('a delayed or changed final review and unsettled invoice state cannot authorize a preview', t => {
  const { options, db, accept, read, preview, clock } = setup(t);
  accept();
  const batch = read([included + 1]);
  for (const mutate of [() => { clock.at += options.maxAgeMs; }, () => { batch.snapshot.voice.complete = false; }]) {
    clock.at = batch.observedAtMs;
    let reads = 0;
    const delayed = createLaunchUsageWarnings({ ...options, now() {
      if (++reads === 2) mutate();
      return clock.at;
    } });
    check(delayed(batch));
  }
  batch.snapshot.voice.complete = true;
  const ledger = createMonthlyUsageLedger(db, options.scope);
  const lost = ledger.observeInvoice({ scope: options.scope, period: january, kind: 'voice',
    sourceKey: batch.scenario.records[0].callKey, subscriptionKey: batch.mapping.billingSubscriptionId,
    sequence: 1, version: 1, state: 'lost_response', providerUsageKey: null, invoiceKey: null, complete: false,
    billingCustomerId: null, exactMatches: null, readback: null, observedAtMs: ++clock.at });
  assert.equal(lost.state, 'lost_response');
  batch.observedAtMs = clock.at;
  check(preview(batch));
  assert.equal(count(db), 0);
});
