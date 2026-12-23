'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { createLaunchPendingReview } = require('../lib/launch-pending-review');
const { reviewOfficeShift, reviewMonthlyPerformance } = require('../lib/managed-office-review');
const { launchFixture, statementPair } = require('./helpers/launch-agreement');
const { locationFixture } = require('./helpers/launch-setup');
const { officeFixture, THURSDAY } = require('./helpers/office-follow-through');
const { createMonthlyUsageLedger } = require('../../crm-billing-orchestrator/tools/monthly-usage-ledger');
const { owner } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-billing-review');
const { fixture } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-commercial-v2');
const { call } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-usage-allowance');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const january = { startMs: Date.UTC(2027, 0, 1), endMs: Date.UTC(2027, 1, 1) };
const february = { startMs: january.endMs, endMs: Date.UTC(2027, 2, 1) };
const minute = 60000;

async function arrange(t, { entryKind = 'direct_paid', setup, scope, late = false, pastEndMs = null } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = january.startMs;
  const now = () => at;
  const site = locationFixture({ now });
  const { binding, locationId, mainRef, pairingId } = site.site;
  const f = launchFixture({ firstPeriod: january, entryKind,
    scope: { ...owner, clientId: binding.companyId, locationKey: locationId,
      configurationVersion: binding.configurationVersion, ...scope },
    setup: { lineRef: mainRef, pairRef: pairingId, ...setup } });
  const config = { db, scope: f.scope, ...f.policy, now, maxAgeMs: 1000 };
  const ledger = createMonthlyUsageLedger(db, f.scope);
  const compare = createLaunchPendingReview(config);
  f.batch.observedAtMs = at;
  const saved = createLaunchAgreementReview(config).accept(f.batch, f.acceptance, f.setup);
  assert.equal(saved.status, 'verified');
  site.accept();
  site.release.activationReference = f.batch.snapshot.service.activationReference;

  // The AI begins after the notice. On the repeat, its session closes
  // after the handoff while the human leg continues for three minutes.
  const spamAt = pastEndMs === null ? THURSDAY + 20 * minute : january.endMs - 65000;
  const closed = f.month(january, { records: [call('drain', minute, THURSDAY + 5000),
    call('repeat', 2 * minute, THURSDAY + 10 * minute + 5000),
    call('spam', minute, spamAt + 5000)] });
  const spam = closed.snapshot.voice.sessions[2];
  spam.carrierEndedAtMs += pastEndMs ?? 0;
  const repeat = closed.snapshot.voice.sessions[1];
  repeat.handoffAtMs = repeat.closedAtMs;
  repeat.closedAtMs += 1000;
  repeat.carrierEndedAtMs += 3 * minute;
  if (!late) ledger.reviewMonth(closed);
  closed.observedAtMs = january.endMs + (pastEndMs ?? 0);
  assert.equal(ledger.reviewMonth(closed).status, 'pending_invoice_review');
  const following = f.month(february);
  following.observedAtMs = closed.observedAtMs + 1;
  const input = statementPair(closed, following, saved.agreementRef,
    { base: fixture().plans.Launch.monthlyBaseMinor, excess: 0, setup: 0 });
  db.exec('PRAGMA query_only=ON');
  at = january.endMs + 100;
  assert.equal(compare(input).status, late ? 'adjustment_review' : 'synthetic_match');

  // Supply whole calls independently of the usage rows, in another order.
  const plan = await site.verify();
  const office = officeFixture({ scope: plan.scope, now });
  const request = { dueAt: THURSDAY + 60 * minute };
  Object.assign(office.source, { startAt: january.startMs, endAt: january.endMs, lineRef: mainRef,
    scheduleRef: plan.coverage.routeRef, calls: [
      office.call('spam', 'likely_spam', {}, { connectedAt: spamAt, connectedMs: 65000 + (pastEndMs ?? 0) }),
      office.call('drain', 'service_request', request, { connectedAt: THURSDAY, connectedMs: 65000 }),
      office.call('repeat', 'service_request', request,
        { connectedAt: THURSDAY + 10 * minute, connectedMs: 305000 }),
    ] });
  async function report() {
    const { scope, periodId, startAt, endAt } = office.source;
    const shift = await reviewOfficeShift(await site.verify(), await office.snapshot());
    return reviewMonthlyPerformance({ shift, period: { scope, periodId, startAt, endAt,
      reportDestinationId: plan.reportDestinationId } });
  }
  return { site, input, compare, report, source: office.source, advance(ms) { at += ms; } };
}

function held(result) {
  assert.equal(result.status, 'reconciliation_required');
  assert.equal(result.billingAuthority, false);
  assert.equal(result.deliveryAttempted, false);
  assert.equal(result.officeRevision, undefined);
}

test('both paid origins match distinct carrier calls to AI usage without charging the notice or human leg', async t => {
  for (const entryKind of ['direct_paid', 'reviewed_free_test']) {
    const { input, compare, report } = await arrange(t, { entryKind });
    const current = await report();
    const s = current.summary;
    assert.deepEqual([s.eligibleRequests, s.repeatCalls, s.likelySpamCalls, s.connectedMs], [1, 1, 1, 435000]);
    const expected = { ...compare(input), officeRevision: current.revision, connectedCalls: 3, connectedAiMs: 4 * minute };
    assert.deepEqual(await compare.withOffice(input, current), expected);
    assert.deepEqual(await compare.withOffice(input, current), expected);
    held(await compare.withOffice(input, { ...current }));
  }
});

test('matching totals cannot hide exchanged call keys, shifted intervals, missing calls or another period', async t => {
  const { input, compare, report, source } = await arrange(t);
  const [spam, drain, repeat] = source.calls;
  const prior = await report();
  [drain.callId, repeat.callId] = [repeat.callId, drain.callId];
  const exchanged = await report();
  assert.deepEqual(exchanged.summary, prior.summary);
  held(await compare.withOffice(input, exchanged));
  [drain.callId, repeat.callId] = [repeat.callId, drain.callId];
  drain.connectedMs--;
  repeat.connectedMs++;
  held(await compare.withOffice(input, await report()));
  drain.connectedMs++;
  repeat.connectedMs--;
  spam.connectedAt++;
  held(await compare.withOffice(input, await report()));
  spam.connectedAt--;
  source.startAt++;
  held(await compare.withOffice(input, await report()));
  source.startAt--;
  source.calls.shift();
  held(await compare.withOffice(input, await report()));
});

test('the AI interval can settle while the carrier call crosses the reporting boundary', async t => {
  for (const pastEndMs of [0, 1]) {
    const { input, compare, report } = await arrange(t, { late: true, pastEndMs });
    const original = compare(input);
    const result = await compare.withOffice(input, await report());
    if (pastEndMs) held(result);
    else {
      assert.equal(result.status, 'adjustment_review');
      assert.equal(result.connectedAiMs, 4 * minute);
    }
    assert.deepEqual(compare(input), original);
  }
});

test('the accepted line, calendar pair, owner and paid activation must match a current installation', async t => {
  for (const options of [{ setup: { lineRef: 'a'.repeat(64) } }, { setup: { pairRef: 'other-pair' } },
    { scope: { clientId: 'other-company' } }, { scope: { locationKey: 'other-office' } },
    { scope: { configurationVersion: 'other-version' } }]) {
    const { input, compare, report } = await arrange(t, options);
    held(await compare.withOffice(input, await report()));
  }
  const { site, input, compare, report } = await arrange(t);
  site.release.activationReference = 'another-installation';
  held(await compare.withOffice(input, await report()));
});

test('an approval withdrawal or changed office evidence invalidates an earlier comparison at equal totals', async t => {
  const { site, input, compare, report, source } = await arrange(t);
  const original = await report();
  source.calls[1].evidenceId = 'replacement-source';
  const refreshed = await report();
  assert.deepEqual(original.summary, refreshed.summary);
  held(await compare.withOffice(input, original));
  assert.equal((await compare.withOffice(input, refreshed)).officeRevision, refreshed.revision);
  site.approval.decision = 'withdrawn';
  held(await compare.withOffice(input, refreshed));
});

test('an office match cannot clear a late adjustment or an existing invoice hold', async t => {
  const { input, compare, report } = await arrange(t, { late: true });
  const current = await report();
  assert.equal((await compare.withOffice(input, current)).status, 'adjustment_review');
  input.pending.automaticDelivery = true;
  const original = compare(input);
  held(original);
  assert.deepEqual(await compare.withOffice(input, current), original);
});

test('an identical session replay neither consumes a second call nor hides a conflicting receipt', async t => {
  const { input, compare, report } = await arrange(t);
  const current = await report();
  const expected = await compare.withOffice(input, current);
  assert.equal(expected.status, 'synthetic_match');
  const { sessions } = input.closed.snapshot.voice;
  const replay = structuredClone(sessions[1]);
  sessions.push(replay);
  assert.deepEqual(await compare.withOffice(input, current), expected);
  replay.sessionKey = 'conflicting-receipt';
  held(await compare.withOffice(input, current));
});

test('the pending document and freshness deadline remain pinned through the independent office read', async t => {
  const { site, input, compare, report, advance } = await arrange(t);
  const read = site.readers.readApproval;
  let duringRead;
  site.readers.readApproval = (...args) => {
    const change = duringRead;
    duringRead = null;
    change?.();
    return read(...args);
  };
  const current = await report();
  duringRead = () => { input.pending.invoiceKey = 'replacement-invoice'; };
  held(await compare.withOffice(input, current));
  // The replacement is valid on a fresh pass, never during the original read.
  assert.equal((await compare.withOffice(input, current)).status, 'synthetic_match');
  duringRead = () => advance(900); // 100 ms old at entry, exactly 1000 ms at completion.
  held(await compare.withOffice(input, current));
  assert.equal(duringRead, null);
});
