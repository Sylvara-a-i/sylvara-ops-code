'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { verifyPilotIntake, reviewPilotStaging } = require('../lib/pilot-intake');
const { isPilotActivation, reviewPilotActivation } = require('../lib/pilot-activation');
const { rehearsal } = require('./helpers/pilot-activation');
const { proposal, ref, answering } = require('./helpers/pilot-coverage');
const { coverage_policy: policy } = require('../../../../docs/product/free-revenue-leak-test-release-contract.json').release_acceptance;

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

function example(input = proposal()) {
  const f = rehearsal(input);
  const { operatorRef, reportRef, noticeRef } = f.context;
  const { intake, signed, verified } = f.record;
  const record = structuredClone({ intake, signed, verified });
  const reviewedAt = f.record.staged.stagedAt - 1;
  const context = { operatorRef, reportRef, noticeRef, readStartedAt: reviewedAt - 100, reviewedAt };
  record.intake.permission.observedAt = reviewedAt - 50;
  return { f, record, context, check: () => reviewPilotStaging(f.plan, record, context) };
}

test('future approval can be checked before inactive staging without fabricating the first start', () => {
  const { f, record, context, check } = example();
  const { intake, signed, verified } = record;
  const { window } = intake.confirmation;
  assert.ok(context.reviewedAt < window.from);
  assert.equal(verifyPilotIntake(f.plan, intake, signed, verified, context.reviewedAt), false);
  const before = structuredClone(record);
  const result = check();
  assert.deepEqual(result, { status: 'intake_matched', routeRef: f.plan.routeRef,
    reviewedAt: context.reviewedAt, window, liveAuthority: false });
  assert.deepEqual(record, before);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.window));
  assert.notEqual(result.window, window);
  assert.equal(isPilotActivation(result, f.plan), false);
  assert.equal(reviewPilotActivation(f.plan, record, f.context), null);
  assert.ok(f.review());
});

test('staging permission cannot be reused as the fresh check at activation', () => {
  const { f, record } = example();
  const permission = f.record.intake.permission;
  permission.observedAt = record.intake.permission.observedAt;
  assert.equal(f.review(), null);
  permission.observedAt = f.start - 300001;
  assert.equal(f.review(), null);
  permission.observedAt = f.start - 300000;
  assert.ok(f.review());
});

for (const [mode, priorities] of Object.entries(policy.choices)) for (const priority of priorities) {
  test('inactive review keeps the exact signed priority for ' + mode + ' / ' + priority, () => {
    const input = proposal(mode);
    input.answering = answering(mode, priority, 'either', 'busy');
    const { f, record, check } = example(input);
    assert.equal(check().routeRef, f.plan.routeRef);
    for (const row of [record.intake.confirmation, record.intake.submission]) {
      row.choice.priority = priority === 'first' ? 'team_first' : 'sylvara_first';
    }
    assert.equal(check(), null);
  });
}

test('the independent permission read must fall within this bounded review', () => {
  const { record, context, check } = example();
  const { permission } = record.intake;
  context.readStartedAt = context.reviewedAt - 300000;
  permission.observedAt = context.readStartedAt;
  assert.ok(check());
  context.readStartedAt--;
  assert.equal(check(), null);
  context.readStartedAt += 2;
  assert.equal(check(), null);
  permission.observedAt = context.reviewedAt;
  assert.ok(check());
  permission.observedAt++;
  assert.equal(check(), null);
});

test('permission and the signed shop window must still overlap, with exclusive ends', () => {
  const { record, context, check } = example();
  const { permission, confirmation, submission } = record.intake;
  const { from, until } = confirmation.window;
  permission.validUntil = from;
  assert.equal(check(), null);
  permission.validUntil++;
  assert.ok(check());
  function reviewAt(t) {
    context.readStartedAt = permission.observedAt = context.reviewedAt = t;
    return check();
  }
  assert.ok(reviewAt(from));
  assert.equal(reviewAt(from + 1), null);
  permission.validUntil = until + 1;
  assert.ok(reviewAt(until - 1));
  assert.equal(reviewAt(until), null);
  confirmation.window.until = submission.window.until = from;
  assert.equal(reviewAt(from - 1), null);
});

test('a copied plan, foreign record, historical receipt or mismatched audience cannot stage', () => {
  const { f, record, context } = example();
  const review = (r, c = context) => reviewPilotStaging(f.plan, r, c);
  assert.equal(reviewPilotStaging(structuredClone(f.plan), record, context), null);
  assert.equal(review(f.record), null);
  assert.equal(review(record, f.context), null);
  const other = proposal();
  other.scope.companyId = 'other-shop';
  assert.equal(review(example(other).record), null);
  for (const field of ['operatorRef', 'noticeRef', 'reportRef']) {
    assert.equal(review(record, { ...context, [field]: ref(88) }), null);
  }
  for (const change of [
    i => { i.permission.status = 'revoked'; }, i => { i.permission.signerRef = ref(88); },
    i => { i.confirmation.source = 'tablet_suggestion'; }, i => { i.submission.source = 'form_2'; },
    i => { i.creation.signatureAtCreation = false; }, i => { i.submission.window.from--; },
    i => { i.submission.choice = i.confirmation.choice; }, i => { i.submission.setup.followUp.ownerId = 'other'; },
  ]) {
    const copy = structuredClone(record);
    change(copy.intake);
    assert.equal(review(copy), null, String(change));
  }
});

test('reject malformed staging inputs without using computed evidence or exposing secrets', () => {
  const { f, record, context, check } = example();
  for (const bad of [null, [], 0, {}, undefined, true, 'not a time', NaN, Infinity, 1.5]) {
    assert.equal(reviewPilotStaging(f.plan, bad, context), null);
    assert.equal(reviewPilotStaging(f.plan, record, bad), null);
    assert.equal(reviewPilotStaging(f.plan, record, { ...context, reviewedAt: bad }), null);
    assert.equal(reviewPilotStaging(f.plan, record, { ...context, readStartedAt: bad }), null);
  }
  let read = false;
  Object.defineProperty(record.intake.permission, 'observedAt', { get() { read = true; return context.reviewedAt; } });
  assert.equal(check(), null);
  assert.equal(read, false);
});
