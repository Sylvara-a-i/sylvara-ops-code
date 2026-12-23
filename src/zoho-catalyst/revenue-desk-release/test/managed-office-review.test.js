'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { reviewOfficeShift, reviewBackupChange, reviewMonthlyPerformance,
  isCurrentMonthlyPerformance } = require('../lib/managed-office-review');
const { monthlyFixture } = require('./helpers/managed-office-review');
const { locationFixture } = require('./helpers/launch-setup');
const { officeFixture } = require('./helpers/office-follow-through');

const minute = 60000;
const day = 1440 * minute;
const fridayOpen = Date.parse('2027-01-08T08:00:00-06:00');
function scenario(companyId = 'first-company') {
  let at = fridayOpen;
  const now = () => at;
  const site = locationFixture({ now, companyId });
  async function queue(id, dueMinutes) {
    const plan = await site.verify();
    const office = officeFixture({ now, scope: plan.scope, requestId: id, periodId: 'period-' + id });
    Object.assign(office.source, { lineRef: plan.coverage.mainRef, scheduleRef: plan.coverage.routeRef });
    const call = office.source.calls[0];
    call.callId = 'call-' + id;
    call.evidenceId = 'evidence-' + id;
    call.details.issueRef = 'issue-' + id;
    call.details.dueAt = call.connectedAt + (dueMinutes ?? plan.dueMinutes) * minute;
    call.details.backupAt = Math.min(call.details.dueAt, call.connectedAt + plan.backupMinutes * minute);
    const inspect = async () => reviewOfficeShift(await site.verify(), await office.snapshot());
    const backup = () => office.adjust({ action: 'claim', actorId: plan.backupOwnerId });
    return { plan, office, inspect, call, backup };
  }
  return { site, queue, now, advance(minutes) { at += minutes * minute; },
    advanceTo(time) { assert.ok(time > at); at = time; } };
}

// Exercise the real permission, claim and readback path. This synthetic
// one-record store has no callback, appointment or messaging operation.
async function claimOnce(f, { office, call, plan }) {
  const { source, changes } = office;
  const before = await office.snapshot();
  const controls = office.actions({ periodId: source.periodId, kind: 'request', id: call.details.requestId,
    authorize: async target => ({ target, actorId: plan.backupOwnerId, access: 'office_update',
      formToken: 'b'.repeat(64), observedAt: f.now(), validUntil: f.now() + minute }),
    append: async ({ expectedVersion, next, deadline }, signal) => {
      const current = await office.snapshot();
      if (signal.aborted || f.now() >= deadline || expectedVersion !== current.version
        || next.previous !== (changes.at(-1) ?? call).evidenceId) return false;
      changes.push(structuredClone(next));
      source.changeIds.push(next.evidenceId);
      return true;
    } });
  const { actions, formToken, version } = await controls.open(before);
  assert.deepEqual(actions, ['claim']);
  const input = { formToken, version, action: 'claim' };
  assert.equal((await controls.save(input)).status, 'saved');
  assert.equal((await controls.save(input)).status, 'stale');
  assert.equal(changes.length, 1);
}

test('a Friday inbox miss reaches the named backup, then one dispatcher visit and an earlier approved retest', async () => {
  const f = scenario();
  // The verified shop opens at 08:00 Central. The 07:55 intake has an
  // earlier office deadline, which caps the normal 45-minute backup rule.
  const friday = await f.queue('friday-drain', 20);
  const { office, plan, call } = friday;
  assert.equal(plan.coverage.businessHours.timeZone, 'America/Chicago');
  assert.equal(call.connectedAt, Date.parse('2027-01-08T07:55:00-06:00'));
  f.advance(14);
  assert.deepEqual((await friday.inspect()).attention, []);
  f.advance(1);
  const due = Date.parse('2027-01-08T08:15:00-06:00');
  const inbox = await office.snapshot();
  assert.equal(inbox.asOf, due);
  assert.equal(inbox.callbacks.length, 1);
  assert.equal(inbox.callbacks[0].ownerId, 'dispatcher');
  assert.equal(inbox.callbacks[0].claimedBy, null);
  const missed = await reviewOfficeShift(await f.site.verify(), inbox);
  assert.deepEqual(missed.attention, [{ requestId: 'friday-drain', dueAt: due,
    flags: ['overdue', 'unclaimed'], reviewer: 'supervisor' }]);
  f.advance(1);
  await claimOnce(f, friday);
  const claimed = await friday.inspect();
  assert.deepEqual(claimed.attention[0].flags, ['overdue']);
  assert.equal(claimed.summary.bookedByOffice, 0);
  f.advance(8);
  // A separate synthetic office audit feed reports the dispatcher booking.
  // The claim form cannot supply an appointment or its result.
  const booking = office.adjust({ action: 'office_booking', source: 'customer_crm',
    actorId: 'dispatcher', appointmentRef: 'drain-visit' });
  const booked = await office.snapshot();
  assert.equal(booked.callbacks.length, 0);
  assert.equal(booked.requests.length, 1);
  const [request] = booked.requests;
  assert.equal(request.claimedBy, 'supervisor');
  assert.equal(request.appointmentRef, 'drain-visit');
  assert.equal(booking.previous, request.history[1].evidenceId);
  assert.deepEqual(request.history.slice(1).map(r => [r.action, r.actorId, r.source, r.at]), [
    ['claim', 'supervisor', 'office', Date.parse('2027-01-08T08:16:00-06:00')],
    ['office_booking', 'dispatcher', 'customer_crm', Date.parse('2027-01-08T08:24:00-06:00')],
  ]);
  const resolved = await reviewOfficeShift(await f.site.verify(), booked);
  assert.deepEqual(resolved.attention, []);
  const totals = resolved.summary;
  assert.deepEqual([totals.connectedCalls, totals.eligibleRequests, totals.bookedByOffice,
    totals.verifiedAiBookings, totals.closedWithoutBooking, totals.paidJobs, totals.collections],
    [1, 1, 1, 0, 0, null, null]);
  assert.equal(office.changes.length, 2);
  booking.actorId = 'supervisor';
  const wrongActor = await friday.inspect();
  booking.actorId = 'dispatcher';
  const original = call.details;
  call.details = { ...original, sourceRevision: 'different-review', contactRef: 'different-contact' };
  const wrongRequest = await friday.inspect();
  call.details = original;
  // The office feed can redeliver the same event. Its original key must
  // project the same visit, with no fresh confirmation or second task.
  office.source.changeIds.push(booking.evidenceId);
  office.changes.push(structuredClone(booking));
  const replay = await office.snapshot();
  assert.equal(replay.version, booked.version);
  assert.deepEqual((await reviewOfficeShift(await f.site.verify(), replay)).summary, totals);

  f.advance(1);
  assert.equal((await f.site.choose(1)).view.message, 'saved');
  assert.equal(await f.site.verify(), null);
  f.advance(1);
  f.site.accept();
  const approved = await f.site.verify();
  assert.equal(approved.revision.previous, plan.revision.ruleVersion);
  assert.equal(approved.approvedAt, f.now());
  assert.equal(approved.backupMinutes, 10);

  f.advanceTo(fridayOpen + 3 * day);
  const trial = await f.queue('practice', 20);
  f.advance(5);
  const retest = await trial.inspect();
  assert.equal(retest.summary.asOf, Date.parse('2027-01-11T08:05:00-06:00'));
  assert.deepEqual(retest.attention, [{ requestId: 'practice', dueAt: due + 3 * day,
    flags: ['unclaimed'], reviewer: 'supervisor' }]);
  f.advance(1);
  await claimOnce(f, trial);
  const acknowledged = await trial.inspect();
  assert.deepEqual(acknowledged.attention, []);

  f.advanceTo(fridayOpen + 7 * day);
  const followup = await f.queue('next-friday', 20);
  f.advance(6);
  await claimOnce(f, followup);
  f.advance(1);
  followup.office.adjust({ action: 'close', actorId: followup.plan.backupOwnerId });
  f.advance(8);
  const evidence = { missed, resolved, requestId: 'friday-drain', retest, acknowledged,
    trialRequestId: 'practice', next: await followup.inspect() };
  await assert.rejects(reviewBackupChange({ ...evidence, resolved: wrongActor }), /requires review/);
  await assert.rejects(reviewBackupChange({ ...evidence, resolved: wrongRequest }), /requires review/);
  const result = await reviewBackupChange(evidence);
  assert.equal(result.finding, 'unclaimed_at_deadline');
  assert.equal(result.recovery, 'backup_claimed_dispatcher_booked');
  assert.deepEqual(result.change, { priorMinutes: 45, backupMinutes: 10 });
  assert.equal(result.retest, 'backup_claimed_before_deadline');
  assert.equal(result.recurrence, 'none_in_reviewed_requests');
  assert.equal(result.reviewed, 1);
  assert.equal(result.missedAgain, 0);
  assert.equal(result.summary.connectedCalls, 1);
  assert.equal(result.summary.bookedByOffice, 0);
  assert.equal(result.nextStep, 'continue_business_day_review');
  assert.equal(result.deliveryAuthorized, false);
});

async function managedCase({ flaggedRehearsal = false, trialMinutes, receiptMinutes, claimDelay = 1,
  trialOpen = fridayOpen + 3 * day, trialDueMinutes, existingJob = false } = {}) {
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
  f.advanceTo(trialOpen);
  const trial = await f.queue('rehearsal', trialDueMinutes);
  if (existingJob) {
    trial.call.category = 'existing_job';
    Object.assign(trial.call.details, { intent: null, jobRef: 'existing-visit', reason: 'arrival_question' });
  }
  if (flaggedRehearsal) trial.office.source.calls.push(trial.office.call('practice-only', 'likely_spam'));
  if (trialMinutes) trial.call.details.backupAt = trial.call.connectedAt + trialMinutes * minute;
  f.advance(5);
  const retest = await trial.inspect();
  f.advance(claimDelay);
  trial.backup();
  if (receiptMinutes) trial.call.details.backupAt = trial.call.connectedAt + receiptMinutes * minute;
  const acknowledged = await trial.inspect();
  f.advanceTo(fridayOpen + 10 * day);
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

test('an owner review must refresh when the backup or comparison deadline arrives without an edit', async () => {
  for (const closed of [false, true]) {
    const { f, monday, evidence } = await managedCase();
    const { backupAt, dueAt } = monday.call.details;
    if (closed) monday.office.adjust({ action: 'close' });
    const boundary = closed ? dueAt : backupAt;
    f.advanceTo(boundary - 1);
    const next = await monday.inspect();
    assert.equal((await reviewBackupChange({ ...evidence, next })).reviewed, 0);
    f.advanceTo(boundary);
    await assert.rejects(reviewBackupChange({ ...evidence, next }), /requires review/);
    const fresh = await reviewBackupChange({ ...evidence, next: await monday.inspect() });
    assert.equal(fresh.reviewed, closed ? 1 : 0);
    assert.equal(fresh.nextStep, closed ? 'continue_business_day_review' : 'investigate_with_office');
  }
});

test('a different check time, closed day or shorter handoff cannot clear the original miss', async () => {
  const { f, evidence } = await managedCase();
  for (const [id, time, dueMinutes] of [
    ['earlier', fridayOpen + 11 * day - 5 * minute, 60],
    ['sunday', fridayOpen + 16 * day, 60],
    ['shorter', fridayOpen + 17 * day + 4 * minute, 56],
  ]) {
    f.advanceTo(time);
    const other = await f.queue(id, dueMinutes);
    other.backup();
    f.advance(60);
    const result = await reviewBackupChange({ ...evidence, next: await other.inspect() });
    assert.equal(result.summary.connectedCalls, 1);
    assert.equal(result.reviewed, 0, id);
    assert.equal(result.recurrence, 'insufficient_evidence');
  }
});

test('a closed Sunday, different response window or existing visit cannot prove the earlier callback retest', async () => {
  for (const options of [{ trialOpen: fridayOpen + 2 * day }, { trialOpen: fridayOpen + 3 * day + minute },
    { trialDueMinutes: 55 }, { existingJob: true }]) {
    const { f, monday, evidence } = await managedCase(options);
    assert.deepEqual(evidence.retest.attention[0].flags, ['unclaimed']);
    assert.deepEqual(evidence.acknowledged.attention, []);
    monday.backup();
    f.advance(60);
    await assert.rejects(reviewBackupChange({ ...evidence, next: await monday.inspect() }), /requires review/);
  }
});

test('a current display cannot prove a later request actually received the approved backup rule', async () => {
  const { f, monday, evidence } = await managedCase();
  monday.call.details.backupAt = monday.call.connectedAt + 45 * minute;
  monday.backup();
  f.advance(60);
  await assert.rejects(reviewBackupChange({ ...evidence, next: await monday.inspect() }), /requires review/);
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

test('an office close without a claim proves receipt only by the currently assigned team', async () => {
  for (const actorId of ['dispatcher', 'unrelated', 'new-owner', 'new-backup']) {
    const { f, monday, evidence } = await managedCase();
    monday.office.adjust({ action: 'assign', ownerId: 'new-owner', backupOwnerId: 'new-backup',
      dueAt: monday.call.details.dueAt });
    f.advance(1);
    monday.office.adjust({ action: 'close', actorId });
    f.advance(60);
    const result = await reviewBackupChange({ ...evidence, next: await monday.inspect() });
    const assigned = ['new-owner', 'new-backup'].includes(actorId);
    assert.equal(result.summary.closedWithoutBooking, 1);
    assert.equal(result.missedAgain, assigned ? 0 : 1);
    assert.equal(result.nextStep, assigned ? 'continue_business_day_review' : 'investigate_with_office');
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

test('repeated blocked transfers leave an unrelated Friday callback available to the backup', async () => {
  const f = scenario();
  const friday = await f.queue('friday-drain', 20);
  const { office, inspect, plan } = friday;
  const details = { requestId: 'another-job', issueRef: 'another-issue', transferResult: 'blocked' };
  office.source.calls.push(office.call('blocked', 'service_request', details));
  office.source.calls.push(office.call('repeat', 'service_request', details));
  f.advance(15);
  const before = await inspect();
  assert.deepEqual(before.attention.map(r => [r.requestId, r.flags, r.reviewer]), [
    ['friday-drain', ['overdue', 'unclaimed'], plan.backupOwnerId],
    ['another-job', ['failed_transfer'], plan.ownerId],
  ]);
  const { summary } = before;
  assert.deepEqual([summary.connectedCalls, summary.eligibleRequests, summary.repeatCalls,
    summary.failedTransfers, summary.acceptedTransfers, summary.unknownOutcomes,
    summary.openCallbacks, summary.overdue], [3, 2, 1, 1, 0, 1, 1, 1]);
  f.advance(1);
  await claimOnce(f, friday);
  f.advance(8);
  office.adjust({ action: 'office_booking', source: 'customer_crm', appointmentRef: 'drain-visit' });
  const after = await inspect();
  assert.deepEqual(after.attention, [before.attention[1]]);
  assert.deepEqual(after.summary, { ...summary, asOf: f.now(), bookedByOffice: 1, openCallbacks: 0, overdue: 0 });
  assert.equal(after.deliveryAuthorized, false);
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

test('an unchanged office page expires at the next managed alert and capped due time', async () => {
  const f = scenario();
  const { office, call, plan, inspect } = await f.queue('clock', 90);
  const cappedDue = call.connectedAt + plan.dueMinutes * minute;
  assert.ok(cappedDue < call.details.dueAt);
  for (const boundary of [call.details.backupAt, cappedDue]) {
    f.advanceTo(boundary - 2);
    const prior = await office.snapshot();
    f.advanceTo(boundary - 1);
    await reviewOfficeShift(await f.site.verify(), prior);
    f.advanceTo(boundary);
    assert.equal((await office.snapshot()).version, prior.version);
    await assert.rejects(reviewOfficeShift(await f.site.verify(), prior), /requires review/);
    const flags = boundary === cappedDue ? ['overdue', 'unclaimed'] : ['unclaimed'];
    assert.deepEqual((await inspect()).attention[0].flags, flags);
  }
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

test('a closed period separates calls, distinct requests, backup work and unverified outcomes', async () => {
  const { office, refresh, now } = await monthlyFixture();
  const { calls } = office.source;
  const [first] = calls;
  const add = (id, category, extra) => calls.push(office.call(id, category, {
    requestId: 'request-' + id, issueRef: 'issue-' + id, ...extra }));
  calls.push(office.call('repeat', 'service_request', first.details));
  add('truck', 'existing_job', { reason: 'arrival', jobRef: 'original-job' });
  for (const id of ['open', 'unknown', 'closed']) add(id, 'service_request');
  for (const flag of ['likely_spam', 'wrong_number', 'sales_pitch']) add(flag, flag);
  add('unclassified', 'uncertain', { reason: 'unsure' });
  add('outside', 'unsuitable', { reason: 'outside', eligibility: 'outside_area' });
  office.adjust({ action: 'claim', actorId: 'supervisor' });
  office.adjust({ action: 'office_booking', appointmentRef: 'visit', source: 'customer_crm' });
  office.adjust({ action: 'unknown', requestId: 'request-unknown' });
  office.adjust({ action: 'close', requestId: 'request-closed' });
  calls.push(structuredClone(first));
  const report = await refresh();
  const s = report.summary;
  assert.equal(s.connectedCalls, 11);
  assert.equal(s.byReason.reduce((count, row) => count + row.calls, 0), 11);
  assert.deepEqual([s.eligibleRequests, s.repeatCalls, s.existingJobCalls, s.unclassifiedCalls, s.unsuitableCalls],
    [4, 1, 1, 1, 1]);
  assert.deepEqual([s.flaggedCalls, s.likelySpamCalls, s.wrongNumberCalls, s.salesPitchCalls], [3, 1, 1, 1]);
  assert.deepEqual([s.visitsBooked, s.bookedByOffice, s.verifiedAiBookings, s.openCallbacks, s.closedWithoutBooking,
    s.unknownOutcomes, s.overdue], [1, 1, 0, 1, 1, 1, 0]);
  assert.deepEqual([s.backupInterventions, s.requestsWithBackup, s.backupNotificationDelivery], [1, 1, null]);
  assert.equal(s.firstOfficeAction.observed, 3);
  assert.equal(s.firstOfficeAction.unknown, 1);
  const acted = [first, calls.find(c => c.callId === 'unknown'), calls.find(c => c.callId === 'closed')];
  assert.equal(s.firstOfficeAction.averageMs, acted.reduce((sum, c) => sum + now() - c.connectedAt, 0) / acted.length);
  assert.equal(s.paidJobs, null);
  assert.equal(s.collections, null);
  assert.equal(report.change, null);
  assert.equal(report.nextStep, 'investigate_with_office');
  assert.equal(report.deliveryAuthorized, false);
  assert.ok(await isCurrentMonthlyPerformance(report));
  for (const token of ['contact-one', 'original-job', 'supervisor', 'dispatcher', 'request-open', 'evidence-']) {
    assert.equal(JSON.stringify(report).includes(token), false);
  }
});

test('the historical backup role follows the claim, not a later assignment or duplicate receipt', async () => {
  const { office, now, refresh } = await monthlyFixture();
  const dueAt = now() + minute;
  office.adjust({ action: 'claim', actorId: 'dispatcher' });
  office.adjust({ action: 'assign', ownerId: 'lead', backupOwnerId: 'dispatcher', dueAt });
  assert.equal((await refresh()).summary.backupInterventions, 0);
  const claim = office.adjust({ action: 'claim', actorId: 'dispatcher' });
  office.adjust({ action: 'assign', ownerId: 'dispatcher', backupOwnerId: 'other', dueAt });
  office.adjust({ action: 'claim', actorId: 'other' });
  const before = await refresh();
  office.source.changeIds.push(claim.evidenceId);
  office.changes.push(structuredClone(claim));
  const { summary, revision } = await refresh();
  assert.equal(revision, before.revision);
  assert.deepEqual([summary.backupInterventions, summary.requestsWithBackup, summary.backupNotificationDelivery],
    [2, 1, null]);
  assert.equal(summary.openCallbacks, 1);
});

test('the monthly view includes the approved fix but counts only calls in the reviewed period', async () => {
  const { f, monday, evidence } = await managedCase();
  monday.backup();
  monday.office.adjust({ action: 'close', actorId: 'supervisor' });
  const { source } = monday.office;
  source.endAt = source.startAt + 31 * day;
  f.advanceTo(source.endAt);
  const shift = await monday.inspect();
  const change = await reviewBackupChange({ ...evidence, next: shift });
  const { scope, periodId, startAt, endAt } = source;
  const period = { scope, periodId, startAt, endAt, reportDestinationId: monday.plan.reportDestinationId };
  const report = await reviewMonthlyPerformance({ shift, period, change });
  assert.equal(report.summary.connectedCalls, 1);
  assert.equal(report.summary.backupInterventions, 1);
  assert.equal(report.change.finding, 'unclaimed_at_deadline');
  assert.equal(report.change.approvedBy, f.site.approval.approvedBy);
  assert.equal(report.change.approvedAt, f.site.approval.approvedAt);
  assert.ok(report.change.backupClaimedAt >= report.change.dueAt);
  assert.ok(report.change.retestedAt > report.change.approvedAt);
  assert.deepEqual([report.change.priorMinutes, report.change.backupMinutes], [45, 10]);
  assert.equal(report.change.retest, 'backup_claimed_before_deadline');
  assert.equal(report.change.recurrence, 'none_in_reviewed_requests');
  assert.equal(report.nextStep, 'continue_business_day_review');
  assert.ok(Object.isFrozen(report.change));
  assert.notEqual(report.revision, (await reviewMonthlyPerformance({ shift, period })).revision);
  await assert.rejects(reviewMonthlyPerformance({ shift, period, change: { ...change } }), /requires review/);
  await assert.rejects(reviewMonthlyPerformance({ shift: await monday.inspect(), period, change }), /requires review/);
  f.site.approval.approvedBy = 'a'.repeat(64);
  assert.equal(await isCurrentMonthlyPerformance(report), false);
  await assert.rejects(reviewBackupChange({ ...evidence, next: await monday.inspect() }), /requires review/);
});

test('a monthly report binds the original company, location, closed period and approved audience', async () => {
  const { shift, report, period, office, plan, refresh } = await monthlyFixture();
  const { scope } = period;
  assert.ok([report, report.period, report.period.scope, report.summary, report.summary.firstOfficeAction]
    .every(Object.isFrozen));
  const other = await monthlyFixture(scope.companyId, 'other-location');
  assert.notEqual(other.report.revision, report.revision);
  for (const altered of [other.period, { ...period, scope: { ...scope, companyId: 'other-company' } },
    { ...period, scope: { ...scope, profile: 'free_test' } }, { ...period, periodId: 'earlier' },
    { ...period, reportDestinationId: 'other' }, { ...period, startAt: period.startAt + 1 },
    { ...period, endAt: period.endAt - 1 }]) {
    await assert.rejects(reviewMonthlyPerformance({ shift, period: altered }), /requires review/);
  }
  await assert.rejects(reviewMonthlyPerformance({ shift: { ...shift }, period }), /requires review/);
  assert.equal(await isCurrentMonthlyPerformance({ ...report }), false);
  office.source.endAt += 1;
  const open = await reviewOfficeShift(plan, await office.snapshot());
  await assert.rejects(reviewMonthlyPerformance({ shift: open, period: { ...period, endAt: office.source.endAt } }),
    /requires review/);
  office.source.endAt = period.endAt;
  office.source.calls.length = 0;
  office.source.complete = false;
  await assert.rejects(refresh, /requires review/);
  office.source.complete = true;
  const empty = await refresh();
  assert.equal(empty.summary.connectedCalls, 0);
  assert.equal(empty.summary.firstOfficeAction.averageMs, null);
  assert.equal(empty.summary.collections, null);
});

test('a later read preserves identical facts and invalidates a replaced source at equal totals', async () => {
  const { office, site, advance, report, refresh, period, shift } = await monthlyFixture();
  assert.match(report.revision, /^[a-f0-9]{64}$/);
  advance(1);
  const current = await refresh();
  assert.equal(current.revision, report.revision);
  office.source.calls[0].details.contactRef = 'corrected';
  assert.equal(await isCurrentMonthlyPerformance(report), false);
  await assert.rejects(reviewMonthlyPerformance({ shift, period }), /requires review/);
  const replacement = await refresh();
  assert.deepEqual(replacement.summary, current.summary);
  assert.notEqual(replacement.revision, report.revision);
  site.approval.approvedBy = 'b'.repeat(64);
  assert.equal(await isCurrentMonthlyPerformance(replacement), false);
  const updated = await refresh();
  assert.notEqual(updated.revision, replacement.revision);
  site.release.permission = 'withdrawn';
  assert.equal(await isCurrentMonthlyPerformance(updated), false);
});

test('a late claim or a crossed deadline during the final setup read withholds the prior report', async () => {
  for (const change of ['deadline', 'claim']) {
    const { office, site, period, now, advance } = await monthlyFixture();
    office.source.calls[0].details.backupAt = now() + 1;
    const read = site.readers.readRelease;
    let remaining;
    site.readers.readRelease = async (...args) => {
      const rows = await read(...args);
      if (remaining && --remaining === 0) {
        if (change === 'deadline') advance(1);
        else office.adjust({ action: 'claim' });
      }
      return rows;
    };
    const shift = await reviewOfficeShift(await site.verify(), await office.snapshot());
    const report = await reviewMonthlyPerformance({ shift, period });
    assert.ok(await isCurrentMonthlyPerformance(report));
    remaining = 4; // Two release observations on either side of the office snapshot.
    assert.equal(await isCurrentMonthlyPerformance(report), false);
    assert.equal(remaining, 0);
    await assert.rejects(reviewMonthlyPerformance({ shift, period }), /requires review/);
  }
});
