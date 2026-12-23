'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { createOfficeFollowThrough, isOfficeSnapshot } = require('../lib/office-follow-through');
const { officeFixture, THURSDAY, development, canonical, nonRequest } = require('./helpers/office-follow-through');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const held = /Office evidence requires review/;
const paid = { ...development, profile: 'launch_v1' };

test('one Thursday request, a repeat, an existing visit and likely spam produce one Friday callback', async () => {
  const f = officeFixture();
  const { calls } = f.source;
  calls.push(f.call('repeat'));
  calls.push(f.call('existing', 'existing_job', { requestId: 'job-update', issueRef: 'visit', jobRef: 'job-A',
    reason: 'arrival_question' }));
  calls.push(f.call('sales', 'likely_spam'));
  calls.push(structuredClone(calls[0]));
  const pin = await f.snapshot();
  assert.deepEqual(pin.calls.map(row => row.callId), ['first', 'repeat', 'existing', 'sales']);
  assert.equal(pin.callbacks.length, 1);
  const [task] = pin.callbacks;
  assert.deepEqual(task.callIds, ['first', 'repeat']);
  assert.equal(task.ownerId, 'dispatcher');
  assert.equal(task.preferredTime, 'friday_morning');
  assert.equal(task.nextStep, 'office_callback');
  assert.equal(task.bookingStatus, 'unconfirmed');
  assert.equal(pin.flagged.length, 1);
  assert.equal(pin.existingJobs[0].arrivalTime, null);
  assert.equal(pin.existingJobs[0].jobRef, 'job-A');
  assert.equal(pin.existingJobs[0].nextStep, 'check_existing_job');
  assert.equal(pin.unresolved.length, 0);
  assert.ok(isOfficeSnapshot(pin) && Object.isFrozen(task.callIds));
  assert.ok(!isOfficeSnapshot(structuredClone(pin)));
});

test('a reviewed false positive and corrected number restore one callback without changing the source calls', async () => {
  const f = officeFixture();
  const original = f.call('other', 'wrong_number');
  f.source.calls.push(original);
  const before = await f.snapshot();
  const correction = f.adjust({ action: 'reclassify', callId: 'other', category: 'service_request',
    details: f.call('other').details });
  f.adjust({ action: 'correct_contact', previous: correction.evidenceId, contactRef: 'corrected' });
  f.changes.push(structuredClone(f.changes.at(-1)));
  const after = await f.snapshot();
  assert.equal(after.flagged.length, 0);
  assert.equal(after.callbacks.length, 1);
  assert.equal(after.callbacks[0].contactRef, 'corrected');
  assert.deepEqual(after.callbacks[0].callIds, ['first', 'other']);
  assert.deepEqual(after.callbacks[0].history.map(item => item.action),
    ['service_request', 'wrong_number', 'service_request', 'correct_contact']);
  assert.equal(after.calls.length, before.calls.length);
  assert.equal(original.category, 'wrong_number');
  assert.equal(before.callbacks[0].contactRef, 'contact-one');
  assert.equal(await f.isCurrent(before), false);
});

test('wrong numbers and sales pitches remain reviewable and unclear work is never silently discarded', async () => {
  const f = officeFixture();
  f.source.calls.push(f.call('sales', 'sales_pitch'), f.call('wrong', 'wrong_number'),
    f.call('unclear', 'uncertain', { requestId: 'unknown', issueRef: 'unknown', eligibility: 'unknown' }),
    f.call('outside', 'unsuitable', { requestId: 'outside', issueRef: 'outside', eligibility: 'outside_area' }));
  const pin = await f.snapshot();
  assert.equal(pin.calls.length, 5);
  assert.equal(pin.flagged.length, 2);
  assert.equal(pin.unresolved.length, 2);
  assert.equal(pin.callbacks.length, 1);
});

test('a changed contact without confirmation holds for review and the same number cannot merge other issues', async () => {
  const f = officeFixture();
  f.source.calls.push(f.call('repeat', 'service_request', { contactRef: 'other' }));
  f.source.calls.push(f.call('new', 'service_request', { issueRef: 'heater', requestId: 'estimate' }));
  const prior = await f.snapshot();
  assert.deepEqual(prior.callbacks.map(r => r.requestId), ['estimate']);
  assert.equal(prior.unresolved[0].contactRef, null);
  f.adjust({ action: 'correct_contact', contactRef: 'other' });
  assert.equal((await f.snapshot()).callbacks.length, 2);
});

test('the backup resolves overdue work once and the prior evidence no longer qualifies', async () => {
  let at = THURSDAY;
  const f = officeFixture({ now: () => at });
  const initial = await f.snapshot();
  assert.equal(await f.isCurrent(initial), true);
  at += 3700000;
  f.source.calls.push(f.call('late-repeat', 'service_request', {}, { connectedAt: at - 50000 }));
  const overdue = await f.snapshot();
  assert.deepEqual(overdue.issues.map(issue => issue.kind), ['overdue']);
  assert.equal(overdue.callbacks.length, 1);
  assert.equal(overdue.callbacks[0].dueAt, initial.callbacks[0].dueAt);
  const [issue] = overdue.issues;
  f.adjust({ action: 'close', actorId: issue.backupOwnerId });
  const final = await f.snapshot();
  assert.equal(await f.isCurrent(overdue), false);
  assert.equal(final.issues.length + final.callbacks.length, 0);
  assert.equal(final.requests[0].history.at(-1).actorId, issue.backupOwnerId);
  assert.equal(final.requests[0].bookingStatus, 'unconfirmed');
  f.adjust({ action: 'reopen' });
  assert.equal((await f.snapshot()).callbacks.length, 1);
});

test('the original paid backup and callback deadlines survive a repeat and reassignment', async () => {
  const f = officeFixture({ scope: paid });
  const [first] = f.source.calls;
  const { backupAt, dueAt, backupOwnerId } = first.details;
  f.source.calls.push(f.call('repeat', 'service_request', { dueAt: dueAt + 60000, backupAt: backupAt + 60000 }));
  f.adjust({ action: 'assign', ownerId: 'next-shift', backupOwnerId, dueAt: dueAt + 120000 });
  const [task] = (await f.snapshot()).callbacks;
  assert.equal(task.ownerId, 'next-shift');
  assert.equal(task.dueAt, dueAt);
  assert.equal(task.backupAt, backupAt);
  for (const invalid of [null, first.connectedAt - 1, dueAt + 1, String(backupAt)]) {
    first.details.backupAt = invalid;
    await assert.rejects(f.snapshot(), held);
  }
  delete first.details.backupAt;
  await assert.rejects(f.snapshot(), held);
  const free = officeFixture();
  free.source.calls[0].details.backupAt = backupAt;
  await assert.rejects(free.snapshot(), held);
});

test('only the current owner or backup can explicitly claim a handoff once, with a fresh claim after reassignment', async () => {
  const f = officeFixture();
  const initial = await f.snapshot();
  const [{ ownerId, backupOwnerId }] = initial.requests;
  assert.equal(initial.requests[0].claimedBy, null);
  const receipt = f.adjust({ action: 'claim', actorId: backupOwnerId });
  f.changes.push(structuredClone(receipt));
  const claimed = await f.snapshot();
  assert.equal(claimed.requests[0].claimedBy, backupOwnerId);
  assert.equal(claimed.requests[0].ownerId, ownerId);
  assert.equal(claimed.requests[0].state, 'open');
  assert.equal(await f.isCurrent(initial), false);
  f.adjust({ action: 'assign', ownerId: 'next-shift', backupOwnerId, dueAt: THURSDAY + 1000 });
  assert.equal((await f.snapshot()).requests[0].claimedBy, null);
  f.adjust({ action: 'claim', actorId: 'next-shift' });
  f.adjust({ action: 'close' });
  assert.equal((await f.snapshot()).requests[0].claimedBy, 'next-shift');
  f.adjust({ action: 'reopen' });
  assert.equal((await f.snapshot()).requests[0].claimedBy, null);
});

test('an unrelated actor, duplicate claim, external record or closed handoff cannot imply office receipt', async () => {
  for (const actions of [[{ action: 'claim', actorId: 'other' }], [{ action: 'claim', source: 'customer_crm' }],
    [{ action: 'claim' }, { action: 'claim' }], [{ action: 'claim' }, { action: 'claim', actorId: 'supervisor' }],
    [{ action: 'close' }, { action: 'claim' }]]) {
    const f = officeFixture();
    for (const action of actions) f.adjust(action);
    await assert.rejects(f.snapshot(), held);
  }
  const f = officeFixture();
  f.adjust({ action: 'close' });
  assert.equal((await f.snapshot()).requests[0].claimedBy, null);
});

test('a missed transfer, an uncertain write and missing ownership never authorize a duplicate callback', async () => {
  const f = officeFixture({ scope: paid });
  Object.assign(f.source.calls[0].details, { transferResult: 'blocked', saveStatus: 'uncertain', ownerId: null });
  const pin = await f.snapshot();
  assert.deepEqual(pin.issues.map(issue => issue.kind), ['failed_transfer', 'unverified_save', 'unassigned']);
  assert.equal(pin.unresolved.length, 1);
  assert.equal(pin.callbacks.length, 0);
  f.adjust({ action: 'close' });
  const closed = await f.snapshot();
  assert.equal(closed.unresolved.length, 1);
  assert.ok(closed.issues.some(issue => issue.kind === 'unverified_save'));
});

test('a pending appointment operation cannot be assigned to two requests before readback', async () => {
  const f = officeFixture({ scope: paid });
  const pending = { bookingOperationKey: 'pending-appointment', saveStatus: 'pending_readback' };
  Object.assign(f.source.calls[0].details, pending);
  f.source.calls.push(f.call('repeat', 'service_request', pending));
  assert.equal((await f.snapshot()).unresolved.length, 1);
  f.source.calls.push(f.call('other', 'service_request', { ...pending, requestId: 'other', issueRef: 'other' }));
  await assert.rejects(f.snapshot(), held);
});

test('a repeat transfer failure keeps each call and one unresolved office task', async () => {
  for (const transferResult of ['blocked', 'failed']) {
    const f = officeFixture({ scope: paid });
    const { calls } = f.source;
    calls[0].details.transferResult = transferResult;
    calls.push(f.call('ordinary'));
    assert.equal(Object.hasOwn((await f.snapshot()).requests[0], 'failedTransferCalls'), false);
    calls.push(f.call('retry', 'service_request', { transferResult }));
    calls.push(f.call('later', 'service_request', { transferResult }));
    const view = await f.snapshot();
    assert.equal(view.requests.length, 1);
    assert.equal(view.callbacks.length, 0);
    assert.deepEqual(view.issues.map(issue => issue.kind), ['failed_transfer']);
    const [task] = view.unresolved;
    assert.equal(task.nextStep, 'review');
    assert.equal(task.transferResult, transferResult);
    assert.deepEqual(task.callIds, ['first', 'ordinary', 'retry', 'later']);
    assert.deepEqual(task.history.map(row => row.evidenceId), calls.map(call => call.evidenceId));
    assert.deepEqual(task.failedTransferCalls,
      ['first', 'retry', 'later'].map(callId => ({ callId, result: transferResult })));
    calls.push(structuredClone(calls[2]));
    assert.equal((await f.snapshot()).version, view.version);
    calls.at(-1).connectedMs += 1;
    await assert.rejects(f.snapshot(), held);
    calls.pop();
    calls[2].evidenceId = calls[0].evidenceId;
    await assert.rejects(f.snapshot(), held);
  }
});

test('separate blocked and failed calls keep their own outcomes under one office task', async () => {
  for (const [first, second] of [['blocked', 'failed'], ['failed', 'blocked']]) {
    const f = officeFixture({ scope: paid });
    f.source.calls[0].details.transferResult = first;
    f.source.calls.push(f.call('second', 'service_request', { transferResult: second }));
    const view = await f.snapshot();
    assert.equal(view.unresolved.length, 1);
    assert.equal(view.unresolved[0].transferResult, second);
    assert.deepEqual(view.unresolved[0].failedTransferCalls, [
      { callId: 'first', result: first }, { callId: 'second', result: second },
    ]);
    assert.deepEqual(view.issues.map(issue => issue.kind), ['failed_transfer']);
  }
});

test('a repeat cannot settle or replace uncertain or pending transfer evidence', async () => {
  const pending = { transferResult: 'pending_readback', transferAttemptId: 'first-leg' };
  const blocked = { transferResult: 'blocked' }, uncertain = { transferResult: 'uncertain' };
  for (const [first, second] of [[uncertain, uncertain],
    [uncertain, blocked], [blocked, uncertain], [pending, blocked], [blocked, pending],
    [pending, { ...pending, transferAttemptId: 'second-leg' }]]) {
    const f = officeFixture({ scope: paid });
    Object.assign(f.source.calls[0].details, first);
    f.source.calls.push(f.call('second', 'service_request', second));
    await assert.rejects(f.snapshot(), held);
  }
});

test('a carrier answer or a caller-supplied success cannot substitute for the exact bridge readback', async () => {
  const f = officeFixture({ scope: paid });
  const row = f.source.calls[0].details;
  row.transferResult = 'accepted';
  await assert.rejects(f.snapshot(), held);
  row.transferResult = 'pending_readback';
  await assert.rejects(f.snapshot(), held);
  row.transferAttemptId = 'transfer-A';
  const snapshot = await f.snapshot();
  assert.deepEqual(snapshot.issues.map(issue => issue.kind), ['failed_transfer']);
  assert.equal(snapshot.callbacks.length, 0);
  assert.equal(snapshot.unresolved[0].transferResult, 'pending_readback');
  f.source.calls.push(f.call('second', 'service_request', { transferResult: 'pending_readback',
    transferAttemptId: 'transfer-A' }));
  await assert.rejects(f.snapshot(), held);
});

test('a later repeat respects a confirmed change, and an explicit decline cannot be overwritten', async () => {
  let at = THURSDAY;
  const f = officeFixture({ now: () => at });
  const { evidenceId: sourceRevision } = f.adjust({ action: 'correct_contact', contactRef: 'confirmed' });
  at += 30000;
  f.source.calls.push(f.call('repeat', 'service_request', { contactRef: 'confirmed', sourceRevision },
    { connectedAt: THURSDAY + 1000, connectedMs: 10000 }));
  const snapshot = await f.snapshot();
  assert.equal(snapshot.callbacks[0].contactRef, 'confirmed');
  assert.deepEqual(snapshot.callbacks[0].history.map(r => r.action),
    ['service_request', 'correct_contact', 'service_request']);
  f.source.calls.push(f.call('decline', 'service_request', { contactStatus: 'declined', contactRef: null, sourceRevision },
    { connectedAt: THURSDAY + 16000, connectedMs: 10000 }));
  const refused = await f.snapshot();
  assert.equal(refused.callbacks.length, 0);
  assert.equal(refused.unresolved[0].contactStatus, 'declined');
  f.adjust({ action: 'correct_contact', contactRef: 'other', previous: 'evidence-decline' });
  await assert.rejects(f.snapshot(), held);
});

test('a flagged request can be restored with the original appointment and issue binding only', async () => {
  const f = officeFixture();
  const details = f.source.calls[0].details;
  f.adjust({ action: 'reclassify', callId: 'first', category: 'likely_spam', details: null });
  const hidden = await f.snapshot();
  assert.equal(hidden.flagged.length, 1);
  assert.equal(hidden.callbacks.length, 0);
  const restored = f.adjust({ action: 'reclassify', callId: 'first', category: 'service_request',
    details: structuredClone(details) });
  const visible = await f.snapshot();
  assert.equal(visible.callbacks[0].callIds.length, 1);
  assert.equal(visible.callbacks[0].history.length, 3);
  restored.details.requestId = 'another';
  await assert.rejects(f.snapshot(), held);
});

test('an office cancellation or missed visit consumes the original record and leaves only human review', async () => {
  const { summarizeOffice } = require('../lib/pilot-results-review');
  for (const action of ['cancelled', 'missed']) {
    const f = officeFixture({ scope: paid });
    const source = 'customer_fsm', appointmentRef = 'visit-office';
    const booking = f.adjust({ action: 'office_booking', source, appointmentRef });
    const before = await f.snapshot();
    assert.equal(summarizeOffice(before).bookedByOffice, 1);
    const update = f.adjust({ action, source, appointmentRef });
    for (const patch of [{ source: 'office' }, { source: 'customer_crm' }, { appointmentRef: 'different' },
      { previous: 'older' }, { actorId: null }]) {
      f.changes[1] = { ...update, ...patch };
      await assert.rejects(f.snapshot(), held);
    }
    f.changes[1] = update;
    f.source.changeIds.push(update.evidenceId);
    f.changes.push(structuredClone(update));
    const after = await f.snapshot();
    const result = summarizeOffice(after);
    assert.equal(await f.isCurrent(before), false);
    assert.equal(after.callbacks.length + result.bookedByOffice + result.verifiedAiBookings, 0);
    assert.equal(result[action + 'Appointments'], 1);
    const [review] = after.unresolved;
    assert.equal(review.appointmentRef, appointmentRef);
    assert.equal(review.nextStep, 'review');
    assert.equal(review.bookingStatus, action);
    assert.deepEqual(review.history.slice(-2).map(row => row.evidenceId), [booking.evidenceId, update.evidenceId]);
    f.adjust({ action: 'reopen' });
    assert.equal((await f.snapshot()).callbacks.length, 0);
    f.adjust({ action: 'office_booking', source, appointmentRef: 'replacement' });
    await assert.rejects(f.snapshot(), held);
  }
});

test('ambiguous call ownership, inconsistent duplicates, wrong locations and unsolicited data hold the whole view', async () => {
  for (const alter of [
    f => f.source.calls.push(f.call('first', 'sales_pitch')),
    f => f.source.calls.push(f.call('other', 'service_request', { issueRef: 'other' })),
    f => f.source.calls.push(f.call('other', 'service_request', { requestId: 'other' })),
    f => f.source.calls.push(f.call('other', 'service_request', { serviceArea: 'other' })),
    f => f.source.calls.push(f.call('other', 'service_request', { ownerId: 'other' })),
    f => f.source.calls.push(f.call('other', 'service_request', { reason: 'heater' })),
    f => f.source.calls.push(f.call('other', 'service_request', { eligibility: 'unsupported' })),
    f => { f.source.calls[0].scope = { ...development, locationId: 'other' }; },
    f => { f.source.calls[0].details.notes = 'private'; },
    f => { f.source.calls[0].details.transferResult = 'accepted'; },
    f => { f.source.calls[0].details.saveStatus = 'uncertain'; },
    f => { f.source.calls[0].details.contactRef = null; },
    f => { f.source.complete = false; },
    f => { f.source.access = 'withdrawn'; },
    f => { f.source.changeIds = ['missing']; },
    f => f.adjust({ action: 'close', previous: 'old' }),
    f => f.adjust({ action: 'close', scope: { ...development, companyId: 'other' } }),
    f => f.adjust({ action: 'office_booking', appointmentRef: 'office-only-claim' }),
    f => f.adjust({ action: 'close', at: THURSDAY + 1 }),
  ]) {
    const f = officeFixture();
    alter(f);
    await assert.rejects(f.snapshot(), held);
  }
});

test('access and source are rechecked across a correction read, including expiry and scope drift', async () => {
  const f = officeFixture();
  f.adjust({ action: 'assign', ownerId: 'alternate', backupOwnerId: 'lead', dueAt: THURSDAY });
  const altered = patch => createOfficeFollowThrough({ ...f.config, ...patch }).snapshot();
  for (const data of [{ observedAt: THURSDAY - 1 }, { validUntil: THURSDAY },
    { access: 'revoked' }, { periodId: 'different' }]) {
    await assert.rejects(altered({ readApprovedChanges: async () => ({ ...await f.readApprovedChanges(), ...data }) }), held);
  }
  await assert.rejects(altered({ readApprovedChanges: async () => { throw new Error('private'); } }), held);
  await assert.rejects(altered({ readApprovedChanges: async () => {
    f.source.access = 'revoked';
    return f.readApprovedChanges();
  } }), held);
});

test('an unchanged source cannot outlive a managed deadline during independent readback', async () => {
  let at = THURSDAY;
  const now = () => at;
  const f = officeFixture({ scope: paid, now });
  const first = f.source.calls[0];
  first.details.backupAt = at + 30;
  let advance = 0;
  const reader = createOfficeFollowThrough({ ...f.config, readOffice: async () => {
    const row = await f.readOffice();
    at += advance;
    return row;
  } });
  const snapshot = await reader.snapshot();
  advance = 15;
  assert.equal(await reader.isCurrent(snapshot, first.details.backupAt), true);
  assert.equal(await reader.isCurrent(snapshot, first.details.backupAt), false);
  assert.equal(await reader.isCurrent(snapshot), true);
  assert.equal(await reader.isCurrent(snapshot, 'never'), false);
});

test('the screened office separates spam, repeats, an existing job and uncertainty in both profiles', async () => {
  for (const scope of [development, paid]) {
    const f = officeFixture({ scope, callSource: 'canonical' });
    const work = { ...nonRequest, outcome: 'potential_job', requestKind: 'new_service_request',
      officeFollowUpRequired: true, callbackNumberConfirmed: true, bookableOpportunity: true };
    const ongoing = { ...work, customerType: 'existing', outcome: 'existing_customer',
      requestKind: 'existing_job_follow_up', bookableOpportunity: false };
    const first = canonical(f.source.calls[0], work);
    const pending = f.call('review', 'uncertain', { requestId: 'review', issueRef: 'review' });
    const flagged = tag => canonical(f.call(tag, 'likely_spam'), nonRequest, tag);
    f.source.calls = [first, canonical(f.call('repeat'), work),
      canonical(f.call('existing', 'existing_job', { requestId: 'existing', issueRef: 'existing',
        jobRef: 'job', reason: 'arrival_question' }), ongoing),
      canonical(f.call('spam', 'likely_spam'), nonRequest), flagged('wrong_number'), flagged('sales_pitch'),
      canonical(pending, { ...nonRequest, callbackNumberConfirmed: true }, 'sales_pitch'), structuredClone(first)];
    const before = await f.snapshot();
    assert.equal(before.calls.length, 7);
    assert.equal(before.calls.reduce((sum, call) => sum + call.connectedMs, 0), 315000);
    assert.equal(before.callbacks.length, 1);
    assert.deepEqual(before.callbacks[0].callIds, ['first', 'repeat']);
    assert.equal(before.existingJobs[0].jobRef, 'job');
    assert.equal(before.existingJobs[0].arrivalTime, null);
    assert.deepEqual(before.flagged.map(c => c.category).sort(), ['likely_spam', 'sales_pitch', 'wrong_number']);
    assert.deepEqual(before.unresolved.map(r => r.requestId), ['review']);
    assert.equal(JSON.stringify(before).includes('configuredAnalysisComplete'), false);
    assert.equal(Object.hasOwn(first, 'category'), false);
    f.source.calls[6].analysis = null;
    assert.equal(await f.isCurrent(before), false);
    assert.equal((await f.snapshot()).unresolved[0].backupOwnerId, 'supervisor');
  }
});

test('a tag cannot erase a review, replace a missing source or smuggle extra fields into the office history', async () => {
  const f = officeFixture({ callSource: 'canonical' });
  const call = f.call('question', 'uncertain');
  const row = canonical(call, nonRequest);
  f.source.calls = [row];
  assert.equal((await f.snapshot()).unresolved[0].requestId, call.details.requestId);
  for (const patch of [{ category: 'likely_spam' }, { nonService: 'new_work' },
    { analysis: { ...nonRequest, note: 'extra' } }, { analysis: { ...nonRequest, customerType: 'other' } },
    { details: null, analysis: null }, { details: null, analysis: { ...nonRequest, urgency: 'urgent' } }]) {
    f.source.calls = [{ ...row, ...patch }];
    await assert.rejects(f.snapshot(), held);
  }
  f.source.calls = [call];
  await assert.rejects(f.snapshot(), held);
  assert.throws(() => createOfficeFollowThrough({ ...f.config, callSource: 'caller' }));
  f.source.calls = [row];
  await assert.rejects(createOfficeFollowThrough({ ...f.config, callSource: 'reviewed' }).snapshot(), held);
});

test('only consistent non-service evidence can remove a call from the actionable group', () => {
  const { classifyOfficeCall } = require('../lib/office-follow-through');
  const call = nonRequest;
  assert.equal(classifyOfficeCall(call), 'likely_spam');
  for (const tag of ['sales_pitch', 'wrong_number']) assert.equal(classifyOfficeCall(call, tag), tag);
  for (const patch of [{ outcome: 'unresolved' }, { officeFollowUpRequired: true },
    { configuredAnalysisComplete: false }, { callbackNumberConfirmed: true }, { customerType: 'existing' },
    { requestKind: 'new_service_request' }, { requestKind: 'existing_job_follow_up' },
    { bookableOpportunity: true }, { urgency: 'urgent' }, { urgency: 'immediate_danger' },
    { sensitiveDataMinimized: true }, { extra: 'unknown' }]) {
    assert.equal(classifyOfficeCall({ ...call, ...patch }, 'sales_pitch'), 'uncertain');
  }
  const work = { ...call, outcome: 'potential_job', requestKind: 'new_service_request',
    officeFollowUpRequired: true, callbackNumberConfirmed: true, bookableOpportunity: true };
  assert.equal(classifyOfficeCall(work), 'service_request');
  assert.equal(classifyOfficeCall(work, 'sales_pitch'), 'uncertain');
  assert.equal(classifyOfficeCall({ ...work, customerType: 'existing' }), 'service_request');
  assert.equal(classifyOfficeCall({ ...work, customerType: 'existing', outcome: 'existing_customer',
    requestKind: 'existing_job_follow_up', bookableOpportunity: false }), 'existing_job');
  assert.equal(classifyOfficeCall({ ...work, outcome: 'out_of_area', bookableOpportunity: false }), 'unsuitable');
  assert.equal(classifyOfficeCall(null), 'uncertain');
});
