'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { reviewOfficeShift, reviewBackupChange } = require('../lib/managed-office-review');
const { locationFixture } = require('./helpers/launch-setup');
const { officeFixture, THURSDAY } = require('./helpers/office-follow-through');

const minute = 60000;
function scenario(companyId = 'first-company') {
  let at = THURSDAY + 24 * 60 * minute;
  const now = () => at;
  const site = locationFixture({ now, companyId });
  async function queue(id) {
    const plan = await site.verify();
    const office = officeFixture({ now, scope: plan.scope, requestId: id, periodId: 'period-' + id });
    Object.assign(office.source, { lineRef: plan.coverage.mainRef, scheduleRef: plan.coverage.routeRef });
    const call = office.source.calls[0];
    call.callId = 'call-' + id;
    call.evidenceId = 'evidence-' + id;
    call.details.issueRef = 'issue-' + id;
    call.details.dueAt = call.connectedAt + plan.dueMinutes * minute;
    call.details.backupAt = Math.min(call.details.dueAt, call.connectedAt + plan.backupMinutes * minute);
    const inspect = async () => reviewOfficeShift(await site.verify(), await office.snapshot());
    const backup = () => office.adjust({ action: 'claim', actorId: plan.backupOwnerId });
    return { plan, office, inspect, call, backup };
  }
  return { site, queue, now, advance(minutes) { at += minutes * minute; } };
}

async function managedCase({ flaggedRehearsal = false, trialMinutes, receiptMinutes, claimDelay = 1 } = {}) {
  const f = scenario();
  const friday = await f.queue('drain');
  f.advance(65);
  const missed = await friday.inspect();
  f.advance(1);
  friday.backup();
  friday.office.adjust({ action: 'close', actorId: friday.plan.backupOwnerId });
  const resolved = await friday.inspect();
  f.advance(1);
  assert.equal((await f.site.choose(1)).view.message, 'saved');
  assert.equal(await f.site.verify(), null);
  f.site.accept();
  f.advance(6);
  const trial = await f.queue('rehearsal');
  if (flaggedRehearsal) trial.office.source.calls.push(trial.office.call('practice-only', 'likely_spam'));
  if (trialMinutes) trial.call.details.backupAt = trial.call.connectedAt + trialMinutes * minute;
  f.advance(5);
  const retest = await trial.inspect();
  f.advance(claimDelay);
  trial.backup();
  if (receiptMinutes) trial.call.details.backupAt = trial.call.connectedAt + receiptMinutes * minute;
  const acknowledged = await trial.inspect();
  f.advance(3 * 24 * 60);
  const monday = await f.queue('monday');
  const evidence = { missed, resolved, retest, acknowledged, requestId: 'drain', trialRequestId: 'rehearsal' };
  return { f, friday, trial, monday, evidence };
}

test('the backup claims a missed Friday task, then receives a controlled earlier handoff under a new decision', async () => {
  const { f, monday, evidence } = await managedCase();
  assert.equal(evidence.missed.summary.overdue, 1);
  assert.equal(evidence.resolved.summary.closedWithoutBooking, 1);
  assert.deepEqual(evidence.resolved.attention, []);
  assert.equal(evidence.retest.attention[0].reviewer, 'supervisor');
  assert.equal(evidence.retest.attention[0].flags.includes('overdue'), false);
  assert.equal(evidence.acknowledged.attention.length, 0);
  monday.office.adjust({ action: 'claim' });
  monday.office.adjust({ action: 'close' });
  f.advance(60);
  const result = await reviewBackupChange({ ...evidence, next: await monday.inspect() });
  assert.equal(result.finding, 'unclaimed_at_deadline');
  assert.deepEqual(result.change, { priorMinutes: 45, backupMinutes: 10 });
  assert.equal(result.retest, 'backup_claimed_before_deadline');
  assert.equal(result.recurrence, 'none_in_reviewed_requests');
  assert.equal(result.summary.connectedCalls, 1);
  assert.equal(result.summary.closedWithoutBooking, 1);
  assert.equal(result.summary.paidJobs, null);
  assert.equal(result.summary.collections, null);
  assert.equal(result.deliveryAuthorized, false);
  assert.equal(result.nextStep, 'continue_business_day_review');
  assert.ok(Object.isFrozen(result));
  for (const token of ['supervisor', 'contact-one', 'rehearsal', 'dispatcher']) {
    assert.equal(JSON.stringify(result).includes(token), false);
  }
});

test('a short observation cannot prove success and a late claim cannot erase recurrence', async () => {
  const { f, monday, evidence } = await managedCase();
  const review = async () => reviewBackupChange({ ...evidence, next: await monday.inspect() });
  assert.equal((await review()).recurrence, 'insufficient_evidence');
  f.advance(60);
  assert.equal((await review()).recurrence, 'repeated');
  monday.backup();
  monday.office.adjust({ action: 'close', actorId: 'supervisor' });
  const result = await review();
  assert.equal(result.summary.overdue, 0);
  assert.equal(result.recurrence, 'repeated');
  assert.equal(result.nextStep, 'investigate_with_office');
});

test('a late staff booking cannot hide a missed deadline while an on-time claim or booking counts', async () => {
  for (const scenario of ['on_time', 'late', 'claimed_first']) {
    const { f, monday, evidence } = await managedCase();
    if (scenario === 'claimed_first') monday.office.adjust({ action: 'claim' });
    if (scenario !== 'on_time') f.advance(60);
    monday.office.adjust({ action: 'office_booking', source: 'customer_crm', appointmentRef: 'friday-open' });
    if (scenario === 'on_time') f.advance(60);
    const result = await reviewBackupChange({ ...evidence, next: await monday.inspect() });
    assert.equal(result.summary.bookedByOffice, 1);
    assert.equal(result.reviewed, 1);
    assert.equal(result.missedAgain, Number(scenario === 'late'));
    assert.equal(result.recurrence, scenario === 'late' ? 'repeated' : 'none_in_reviewed_requests');
  }
});

test('a flagged rehearsal call cannot enter the owner period without a request', async () => {
  const { f, monday, evidence } = await managedCase({ flaggedRehearsal: true });
  f.advance(60);
  const review = async () => reviewBackupChange({ ...evidence, next: await monday.inspect() });
  assert.equal((await review()).summary.connectedCalls, 1);
  monday.office.source.calls.push(monday.office.call('practice-only', 'likely_spam'));
  await assert.rejects(review(), /Managed office evidence/);
});

test('an older receipt cannot clear the new assignment, reopened work or a repeat after closure', async () => {
  for (const change of ['assign', 'reopen', 'repeat']) {
    const { f, monday, evidence } = await managedCase();
    const { office, call } = monday;
    office.adjust({ action: 'claim' });
    f.advance(2);
    if (change === 'assign') {
      office.adjust({ action: 'assign', ownerId: 'next-shift', backupOwnerId: monday.plan.backupOwnerId,
        dueAt: call.details.dueAt });
    } else {
      office.adjust({ action: 'close' });
      f.advance(1);
      if (change === 'reopen') office.adjust({ action: 'reopen' });
      else office.source.calls.push(office.call('repeat', 'service_request', { ...call.details },
        { connectedAt: f.now() }));
    }
    f.advance(60);
    const next = await monday.inspect();
    assert.equal(next.summary.overdue, 1);
    assert.ok(next.attention[0].flags.includes('unclaimed'));
    const result = await reviewBackupChange({ ...evidence, next });
    assert.equal(result.missedAgain, 1, change);
    assert.equal(result.recurrence, 'repeated');
    assert.equal(result.nextStep, 'investigate_with_office');
  }
});

test('an on-time new claim counts, while any overdue callback still needs an office check', async () => {
  const { f, monday, evidence } = await managedCase();
  monday.office.adjust({ action: 'claim' });
  f.advance(1);
  monday.office.adjust({ action: 'assign', ownerId: 'next-shift', backupOwnerId: monday.plan.backupOwnerId,
    dueAt: monday.call.details.dueAt });
  f.advance(2);
  monday.office.adjust({ action: 'claim', actorId: 'next-shift' });
  f.advance(60);
  const result = await reviewBackupChange({ ...evidence, next: await monday.inspect() });
  assert.equal(result.missedAgain, 0);
  assert.equal(result.summary.overdue, 1);
  assert.equal(result.nextStep, 'investigate_with_office');
});

test('a shift groups exceptions by request without dispatch, duplicate outreach or unreviewed contact details', async () => {
  const f = scenario();
  const { office, call, inspect } = await f.queue('missed');
  Object.assign(call.details, { ownerId: null, transferResult: 'blocked', saveStatus: 'uncertain' });
  office.source.calls.push(office.call('ordinary', 'service_request', { requestId: 'simple', issueRef: 'other' }));
  office.adjust({ action: 'claim', requestId: 'simple' });
  const result = await inspect();
  assert.equal(result.attention.length, 1);
  assert.equal(result.attention[0].reviewer, 'supervisor');
  assert.deepEqual(result.attention[0].flags, ['failed_transfer', 'unassigned', 'unverified_save']);
  assert.equal(result.sampleCallId, 'ordinary');
  assert.equal(result.deliveryAuthorized, false);
  assert.equal(JSON.stringify(result).includes('contact-one'), false);
  assert.ok(Object.isFrozen(result.attention[0].flags));
});

test('an unclaimed item appears at the backup threshold once and a repeat cannot move it', async () => {
  const f = scenario();
  const { office, call, inspect } = await f.queue('drain');
  f.advance(39);
  assert.equal((await inspect()).attention.length, 0);
  office.source.calls.push(office.call('repeat', 'service_request', { ...call.details },
    { connectedAt: f.now() - minute }));
  f.advance(1);
  const result = await inspect();
  assert.equal(result.summary.connectedCalls, 2);
  assert.equal(result.summary.eligibleRequests, 1);
  assert.deepEqual(result.attention[0].flags, ['unclaimed']);
  assert.equal(result.attention[0].reviewer, 'supervisor');
});

async function changePreset(f, option, ...queues) {
  assert.equal((await f.site.choose(option)).view.message, 'saved');
  f.site.accept();
  const approved = await f.site.verify();
  for (const queue of queues) queue.office.source.scheduleRef = approved.coverage.routeRef;
}

test('an office-only change and restore cannot clear an original ten-minute alert', async () => {
  const f = scenario();
  await changePreset(f, 1);
  f.advance(6);
  const pending = await f.queue('pending');
  f.advance(10);
  const before = await pending.inspect();
  assert.deepEqual(before.attention[0].flags, ['unclaimed']);
  assert.equal(before.attention[0].reviewer, pending.plan.backupOwnerId);
  for (const option of [2, 1]) {
    await changePreset(f, option, pending);
    const after = await pending.inspect();
    assert.deepEqual(after.attention, before.attention);
    assert.equal(after.summary.openCallbacks, 1);
    f.advance(1);
  }
  pending.backup();
  assert.deepEqual((await pending.inspect()).attention, []);
});

test('a temporary tighter preset applies prospectively and preserves each captured backup deadline', async () => {
  const f = scenario();
  const original = await f.queue('original');
  f.advance(10);
  await changePreset(f, 1, original);
  assert.deepEqual((await original.inspect()).attention, []);
  f.advance(6);
  const later = await f.queue('later');
  f.advance(5);
  assert.deepEqual((await later.inspect()).attention[0].flags, ['unclaimed']);
  await changePreset(f, 0, original, later);
  assert.deepEqual((await later.inspect()).attention[0].flags, ['unclaimed']);
  f.advance(18);
  assert.deepEqual((await original.inspect()).attention, []);
  f.advance(1);
  assert.deepEqual((await original.inspect()).attention[0].flags, ['unclaimed']);
});

test('the current cap still flags a late deadline, but a mismatch or late receipt cannot prove earlier handoff', async () => {
  for (const options of [{ trialMinutes: 45 }, { trialMinutes: 5 }, { receiptMinutes: 45 }, { claimDelay: 35 }]) {
    const { evidence, monday } = await managedCase(options);
    assert.deepEqual(evidence.retest.attention[0].flags, ['unclaimed']);
    assert.equal(evidence.retest.attention[0].reviewer, 'supervisor');
    await assert.rejects(reviewBackupChange({ ...evidence, next: await monday.inspect() }),
      /Managed office evidence requires review/);
  }
});

test('unrelated, stale, expired or mismatched handoffs cannot prove a managed improvement', async () => {
  const { f, monday, evidence } = await managedCase();
  const next = await monday.inspect();
  for (const patch of [{ next: evidence.retest }, { resolved: evidence.missed }, { trialRequestId: 'other' },
    { acknowledged: evidence.retest }, { missed: { ...evidence.missed } }, { requestId: 'other' },
    { next: await (await scenario('unrelated-company').queue('other')).inspect() }]) {
    await assert.rejects(reviewBackupChange({ ...evidence, next, ...patch }), /requires review/);
  }
  f.site.release.permission = 'revoked';
  await assert.rejects(reviewBackupChange({ ...evidence, next }), /requires review/);
  await assert.rejects(monday.inspect(), /requires review/);
});

test('a restored rule, another line or an out-of-date office view cannot authorize a new review', async () => {
  const f = scenario();
  const { plan, office } = await f.queue('shop');
  const prior = await office.snapshot();
  office.adjust({ action: 'claim' });
  await assert.rejects(reviewOfficeShift(plan, prior), /requires review/);
  office.source.lineRef = 'wrong-line';
  await assert.rejects(reviewOfficeShift(plan, await office.snapshot()), /requires review/);
  office.source.lineRef = plan.coverage.mainRef;
  office.source.scheduleRef = 'wrong-schedule';
  await assert.rejects(reviewOfficeShift(plan, await office.snapshot()), /requires review/);
  office.source.scheduleRef = plan.coverage.routeRef;
  await f.site.choose(1);
  f.site.accept();
  await f.site.choose(0);
  f.site.accept();
  await assert.rejects(reviewOfficeShift(await f.site.verify(), await office.snapshot()), /requires review/);
});
