'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { verifyPilotIntake, reviewPilotStaging } = require('../lib/pilot-intake');
const { customTestWeek } = require('../lib/pilot-plan');
const { isPilotActivation, reviewPilotActivation } = require('../lib/pilot-activation');
const { rehearsal } = require('./helpers/pilot-activation');
const { proposal, ref, answering } = require('./helpers/pilot-coverage');
const { coverage_policy: policy } = require('../../../../docs/product/free-revenue-leak-test-release-contract.json').release_acceptance;

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

function example(input = proposal(), reviseChoice) {
  const f = rehearsal(input, undefined, reviseChoice);
  const { operatorRef, reportRef, noticeRef, expectedIssue } = f.context;
  const { intake, signed, verified } = f.record;
  const record = structuredClone({ intake, signed, verified });
  const reviewedAt = f.record.staged.stagedAt - 1;
  const context = { operatorRef, reportRef, noticeRef, expectedIssue, readStartedAt: reviewedAt - 100, reviewedAt };
  record.intake.issuance.observedAt = reviewedAt - 60;
  record.intake.permission.observedAt = reviewedAt - 50;
  return { f, record, context, check: () => reviewPilotStaging(f.plan, record, context) };
}

test('future approval can be checked before inactive staging without fabricating the first start', () => {
  const { f, record, context, check } = example();
  const { intake, signed, verified } = record;
  const { window } = intake.confirmation;
  assert.ok(context.reviewedAt < window.from);
  assert.equal(verifyPilotIntake(f.plan, intake, signed, verified, context.reviewedAt, context.expectedIssue), false);
  const before = structuredClone(record);
  const result = check();
  assert.deepEqual(result, { status: 'intake_matched', routeRef: f.plan.routeRef,
    reviewedAt: context.reviewedAt, window, liveAuthority: false,
    operatorSummary: { schedule: 'After hours + overflow', priority: 'sylvara_first',
      staff: { trigger: 'no_answer', ring: '20 seconds' }, onCall: null, custom: null, warning: null,
      ownerRole: 'Dispatcher', backupRole: 'Office manager', due: 'Within 30 staffed minutes',
      notify: true, fallback: 'Person, then voicemail', timeZone: 'America/Chicago',
      permissionExpiresAt: intake.permission.validUntil, permissionEndsInsideWindow: false } });
  assert.deepEqual(record, before);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.window));
  assert.notEqual(result.window, window);
  assert.equal(isPilotActivation(result, f.plan), false);
  assert.equal(isPilotActivation(result.operatorSummary, f.plan), false);
  assert.equal(reviewPilotActivation(f.plan, record, f.context), null);
  assert.ok(f.review());
});

test('matching edits to both valid start windows cannot change the original signed scope', () => {
  const { record, check } = example();
  assert.ok(check());
  for (const row of [record.intake.confirmation, record.intake.submission]) {
    row.window.from += 60000;
    row.window.until += 60000;
  }
  assert.equal(check(), null);
});

test('staging needs the host-pinned issue and a fresh, independent read at both boundaries', () => {
  const { f, record, context, check } = example();
  const { issuance } = record.intake;
  for (const change of [
    c => { delete c.expectedIssue; }, c => { c.expectedIssue.issuanceRef = ref(98); },
    c => { c.expectedIssue.form.formRef = ref(98); }, c => { c.expectedIssue.form.formRevision = ref(98); },
    c => { c.expectedIssue.draftRef = ref(98); }, c => { c.expectedIssue = issuance; },
  ]) {
    const copy = structuredClone(context);
    change(copy);
    assert.equal(reviewPilotStaging(f.plan, record, copy), null, String(change));
  }
  issuance.observedAt = context.readStartedAt - 1;
  assert.equal(check(), null);
  issuance.observedAt++;
  assert.ok(check());
  issuance.observedAt = context.reviewedAt + 1;
  assert.equal(check(), null);
  issuance.observedAt--;
  assert.ok(check());
  f.record.intake.issuance.observedAt = issuance.observedAt;
  assert.equal(f.review(), null);
  f.record.intake.issuance.observedAt = f.start - 300001;
  assert.equal(f.review(), null);
  f.record.intake.issuance.observedAt++;
  assert.ok(f.review());
  f.record.intake.issuance.observedAt = f.start + 1;
  assert.equal(f.review(), null);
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
    const { routeRef, operatorSummary: summary } = check();
    assert.equal(routeRef, f.plan.routeRef);
    const { choice } = record.intake.submission;
    for (const key of ['schedule', 'priority', 'staff', 'onCall', 'custom', 'warning', 'due', 'notify', 'fallback']) {
      assert.deepEqual(summary[key], choice[key]);
    }
    assert.ok(Object.isFrozen(summary));
    for (const key of ['staff', 'onCall', 'custom']) {
      if (!summary[key]) continue;
      assert.ok(Object.isFrozen(summary[key]));
      assert.notEqual(summary[key], choice[key]);
      assert.notEqual(summary[key], record.intake.confirmation.choice[key]);
    }
    for (const row of [record.intake.confirmation, record.intake.submission]) {
      row.choice.priority = priority === 'first' ? 'team_first' : 'sylvara_first';
    }
    assert.equal(check(), null);
  });
}

test('the operator can distinguish two timers without receiving staff, line or recipient identities', () => {
  const input = proposal();
  input.answering = answering(input.coverageMode, 'unanswered', 'either', 'no_answer');
  input.answering.onCall.ringSeconds = 25;
  Object.assign(input.followUp, { deadline: 'staffed_60', fallback: 'human', voicemailRef: null });
  const { record, check } = example(input, choice => { choice.backup.role = 'Dispatcher'; });
  const { confirmation, submission } = record.intake;
  const { operatorSummary: summary } = check();
  assert.deepEqual(summary.staff, { trigger: 'either', ring: '20 seconds' });
  assert.deepEqual(summary.onCall, { trigger: 'no_answer', ring: '25 seconds' });
  assert.equal(summary.ownerRole, 'Dispatcher');
  assert.equal(summary.backupRole, 'Dispatcher');
  assert.equal(summary.due, 'Within one staffed hour');
  assert.equal(summary.fallback, 'A person');
  assert.doesNotMatch(JSON.stringify(summary), /[a-f0-9]{64}|"primary"|"backup"|"id"|shop-A|location-A/);
  submission.choice.backup.role = 'Owner';
  assert.equal(check(), null);
  assert.equal(summary.backupRole, 'Dispatcher');
  submission.choice.backup.role = confirmation.choice.backup.role = 'Unverified';
  assert.equal(check(), null);
});

test('overnight start days, alert choice and deadline remain detached from the signed inputs', () => {
  const input = proposal('CustomHours');
  input.customHours.weeklyHours = customTestWeek(['Sunday', 'Monday'], '22:00', '01:00');
  Object.assign(input.followUp, { deadline: 'next_opening', inboxRef: null, fallback: 'voicemail', humanRef: null });
  const { record, check } = example(input, choice => {
    choice.custom = { days: ['Sun', 'Mon'], from: '22:00', until: '01:00' };
  });
  const { confirmation, submission } = record.intake;
  const { operatorSummary: summary } = check();
  assert.deepEqual(summary.custom, submission.choice.custom);
  assert.ok(Object.isFrozen(summary.custom.days));
  assert.equal(summary.due, 'Next opening');
  assert.equal(summary.notify, false);
  assert.equal(summary.fallback, 'Voicemail');
  confirmation.choice.custom.days.pop();
  submission.choice.custom.days.shift();
  assert.equal(check(), null);
  assert.deepEqual(summary.custom.days, ['Sun', 'Mon']);
});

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
  const partial = check();
  assert.deepEqual(partial.window, confirmation.window);
  assert.equal(partial.operatorSummary.permissionExpiresAt, from + 1);
  assert.equal(partial.operatorSummary.permissionEndsInsideWindow, true);
  assert.equal(partial.liveAuthority, false);
  function reviewAt(t) {
    context.readStartedAt = permission.observedAt = record.intake.issuance.observedAt = context.reviewedAt = t;
    return check();
  }
  assert.ok(reviewAt(from));
  assert.equal(reviewAt(from + 1), null);
  permission.validUntil = until;
  assert.equal(check().operatorSummary.permissionEndsInsideWindow, false);
  permission.validUntil = until + 1;
  assert.equal(check().operatorSummary.permissionExpiresAt, until + 1);
  assert.equal(partial.operatorSummary.permissionExpiresAt, from + 1);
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
    i => { i.confirmation.choice.due = i.submission.choice.due = 'Within one staffed hour'; },
    i => { i.confirmation.choice.notify = i.submission.choice.notify = false; },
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
