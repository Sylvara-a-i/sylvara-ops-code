'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { proposal } = require('./helpers/pilot-coverage');
const { reviewPilotSchedule } = require('../lib/pilot-plan');
const { verifiedPilotFollowUp, pilotFollowUpDisposition } = require('../lib/pilot-follow-up');

const now = Date.UTC(2027, 0, 4, 21);
const ref = n => n.toString(16).padStart(64, '0');
const lines = { mainRef: ref(1), numberRef: ref(2) };
const office = { ownerId: 'dispatcher.1', backupOwnerId: 'backup-2', deadline: 'staffed_30' };
const input = { ...office, inboxRef: null, fallback: 'human_then_voicemail', humanRef: ref(3), voicemailRef: ref(4) };
const review = (followUp, pair = lines) => reviewPilotSchedule({ ...proposal('AfterHoursOnly'), ...pair, followUp });

function exitHistory({ routeRef, callRef, eventRef }, attempts = []) {
  return { routeRef, callRef, eventRef, source: 'independent_readback', observedAt: now - 1, validUntil: now + 1,
    complete: true, attempts };
}

function humanAttempt() {
  return { targetRef: ref(3), attemptRef: ref(71), outcome: 'no_answer', endedAt: now - 2 };
}

function fixture(change = {}) {
  const plan = review({ ...input, ...change });
  const { followUp, routeRef } = plan;
  const current = { routeRef, source: 'independent_readback', observedAt: now - 3, validUntil: now + 1 };
  const paths = [];
  if (followUp.humanRef) paths.push({ kind: 'human', when: 'fallback', path: [ref(2), ref(3)],
    testedAt: now - 10, terminal: 'answered', forwarding: 'none' });
  if (followUp.voicemailRef) paths.push({ kind: 'voicemail', when: paths.length ? 'human_unavailable' : 'fallback',
    path: [ref(2), ref(4)], testedAt: now - 9, terminal: 'voicemail', forwarding: 'none' });
  const proof = { ...current, ...office, deadline: followUp.deadline, paths, inboxRef: followUp.inboxRef,
    staffedThrough: now + 3600000,
    channel: followUp.inboxRef ? 'office_and_email' : 'office',
    emailPolicy: followUp.inboxRef ? 'confirmed_save_only' : 'disabled' };
  const event = { ...current, callRef: ref(6), eventRef: ref(7) };
  const request = { requestRef: ref(8), contactRef: ref(9), sourceRevision: ref(10) };
  const confirmedAt = now - 3;
  const firstSavedAt = now - 2;
  const dueAt = firstSavedAt + { next_opening: 0, staffed_30: 1800000, staffed_60: 3600000 }[followUp.deadline];
  const readback = { ...event, ...request, ...office, deadline: followUp.deadline, observedAt: now - 1,
    confirmedAt, firstSavedAt, dueAt,
    result: 'saved', callbackRequested: true, contactStatus: 'confirmed' };
  const call = { ...event, observedAt: now, permission: 'current', consent: 'granted', state: 'active',
    category: 'service_request', capture: 'confirmed', request: { ...request, confirmedAt, original: null }, readback, exits: null };
  const admission = { routeRef, callRef: event.callRef, eventRef: event.eventRef, admittedAt: now - 8 };
  return { plan, proof, admission, call, review: () => pilotFollowUpDisposition(plan, proof, admission, call, now) };
}

test('review freezes a stable order and rejects ambiguous identities, extra data and missing exits', () => {
  const reversed = Object.fromEntries(Object.entries(input).reverse());
  const rule = review(reversed).followUp;
  reversed.humanRef = ref(1);
  assert.ok(Object.isFrozen(rule));
  assert.equal(JSON.stringify(rule), JSON.stringify(input));
  for (const change of [
    { ownerId: office.backupOwnerId }, { backupOwnerId: '' }, { ownerId: 'x'.repeat(97) },
    { deadline: 'immediate' }, { inboxRef: 'raw' }, { inboxRef: ref(3) }, { humanRef: ref(1) },
    { voicemailRef: ref(2) }, { humanRef: ref(4) }, { humanRef: null }, { voicemailRef: null },
    { fallback: 'human' }, { fallback: 'voicemail' }, { fallback: 'dispatch' }, { notes: null },
  ]) assert.throws(() => review({ ...input, ...change }, lines));
  assert.throws(() => review(input, { ...lines, mainRef: ref(2) }));
  assert.throws(() => review(input, { ...lines, numberRef: 'F'.repeat(64) }));
});

test('only an exact current independent office and optional after-save channel match', () => {
  const { plan, proof } = fixture({ inboxRef: ref(11) });
  assert.ok(verifiedPilotFollowUp(plan, proof, now));
  for (const change of [
    { routeRef: ref(12) }, { source: 'proposal' }, { observedAt: now + 1 }, { validUntil: now },
    { ownerId: 'other' }, { backupOwnerId: 'other' }, { deadline: 'staffed_60' }, { inboxRef: ref(13) },
    { channel: 'office' }, { emailPolicy: 'always' }, { message: 'unused' }, { staffedThrough: now },
  ]) assert.equal(verifiedPilotFollowUp(plan, { ...proof, ...change }, now), false);
  for (const change of [{ mainRef: ref(12) }, { numberRef: ref(12) }, { followUp: { ...plan.followUp } }]) {
    assert.equal(verifiedPilotFollowUp(Object.freeze({ ...plan, ...change }), proof, now), false);
  }
  const disabled = fixture();
  disabled.proof.channel = 'office_and_email';
  assert.equal(disabled.review(), 'hold');
});

test('a human then voicemail requires two direct tested exits in order with no further forwarding', () => {
  for (const alter of [
    rows => rows.reverse(), rows => rows.pop(), rows => rows.push(rows[0]),
    rows => { rows[1].when = 'fallback'; }, rows => { rows[0].testedAt = now; },
    rows => { rows[1].terminal = 'ringing'; }, rows => { rows[0].forwarding = 'main'; },
    rows => { rows[0].path[1] = ref(1); }, rows => { rows[1].path[1] = ref(2); },
    rows => { rows[1].path[0] = ref(3); }, rows => rows[0].path.push(ref(11)),
    rows => Object.defineProperty(rows[0], 'extra', { value: true }),
  ]) {
    const { plan, proof } = fixture();
    alter(proof.paths);
    assert.equal(verifiedPilotFollowUp(plan, proof, now), false);
  }
});

test('decline, person request and definite failure select only the reviewed exit without intake', () => {
  for (const change of [{}, { fallback: 'human', voicemailRef: null, deadline: 'next_opening' },
    { fallback: 'voicemail', humanRef: null, deadline: 'staffed_60' }]) {
    const { plan, proof, admission, call, review } = fixture(change);
    call.exits = exitHistory(admission);
    for (const capture of ['declined', 'failed', 'person_requested']) {
      Object.assign(call, { capture, request: null, readback: null });
      assert.equal(review(), plan.followUp.humanRef ? 'offer_human' : 'offer_voicemail');
    }
    call.capture = 'uncertain';
    assert.equal(review(), 'hold');
    call.capture = 'declined';
    proof.validUntil = now;
    assert.equal(review(), 'hold');
  }
});

test('a confirmed office request and a verified repeat remain distinct from each other and paid saves', () => {
  const { call, review } = fixture();
  assert.equal(review(), 'office_callback');
  call.capture = 'repeat';
  assert.equal(review(), 'hold');
  call.readback.result = 'linked';
  assert.equal(review(), 'hold');
  const original = { requestRef: call.request.requestRef, firstSavedAt: now - 3600000, dueAt: now - 1800000 };
  call.request.original = original;
  Object.assign(call.readback, original);
  assert.equal(review(), 'linked_request');
  call.readback.dueAt = now + 1800000;
  assert.equal(review(), 'hold');
  call.readback.dueAt = original.dueAt;
  call.readback.result = 'booked';
  assert.equal(review(), 'hold');
});

test('a save must follow the final caller confirmation and use the exact staffed deadline', () => {
  for (const deadline of ['next_opening', 'staffed_30', 'staffed_60']) {
    const { proof, admission, call, review } = fixture({ deadline });
    assert.equal(review(), 'office_callback');
    const valid = { ...call.readback };
    for (const change of [{ confirmedAt: now - 2 }, { firstSavedAt: now - 4 }, { dueAt: valid.dueAt + 1 },
      { firstSavedAt: now }, { dueAt: null }, { dueAt: now + 1 }]) {
      call.readback = { ...valid, ...change };
      assert.equal(review(), 'hold');
    }
    call.readback = valid;
    call.request.confirmedAt = call.readback.confirmedAt = admission.admittedAt - 1;
    assert.equal(review(), 'hold');
    call.request.confirmedAt = call.readback.confirmedAt = now - 3;
    proof.staffedThrough = now + 1;
    if (deadline !== 'next_opening') assert.equal(review(), 'hold');
  }
});

test('hold on withdrawn permission, exceptions, stale readbacks or mismatched corrected requests', () => {
  for (const change of [
    { category: 'urgent' }, { category: 'emergency' }, { category: 'likely_spam' }, { category: 'uncertain' },
    { consent: 'withdrawn' }, { state: 'ended' }, { permission: 'revoked' }, { validUntil: now },
    { observedAt: now - 2 }, { capture: 'failed' }, { readback: null }, { routeRef: ref(11) },
  ]) {
    const { call, review } = fixture();
    Object.assign(call, change);
    assert.equal(review(), 'hold');
  }
  for (const change of [
    { result: 'pending' }, { result: 'failed' }, { callbackRequested: false }, { contactStatus: 'unknown' },
    { source: 'write_response' }, { validUntil: now }, { ownerId: 'other' }, { routeRef: ref(11) },
    { callRef: ref(11) }, { eventRef: ref(11) }, { contactRef: ref(11) }, { requestRef: ref(11) },
    { sourceRevision: ref(11) }, { saveStatus: 'none' },
  ]) {
    const { call, review } = fixture();
    Object.assign(call.readback, change);
    assert.equal(review(), 'hold');
  }
});

test('an unreviewed company and a complete different event cannot borrow a current follow-up decision', () => {
  const { plan, proof, admission, call, review } = fixture();
  const copy = Object.freeze({ ...plan, scope: { ...plan.scope, profile: 'launch_v1', companyId: 'other' } });
  assert.equal(pilotFollowUpDisposition(copy, proof, admission, call, now), 'hold');
  for (const key of ['eventRef', 'callRef']) {
    call[key] = call.readback[key] = ref(91);
    assert.equal(review(), 'hold');
    call[key] = call.readback[key] = admission[key];
  }
});

test('a caller who declines consent can hear only the verified alternative without any intake', () => {
  const { admission, call, review } = fixture();
  call.exits = exitHistory(admission);
  Object.assign(call, { consent: 'declined', category: null, capture: 'declined' });
  assert.equal(review(), 'hold');
  Object.assign(call, { request: null, readback: null });
  assert.equal(review(), 'offer_human');
  call.category = 'service_request';
  assert.equal(review(), 'hold');
});

test('only an independent no-answer on this exact human attempt can offer the second exit', () => {
  const { admission, call, review } = fixture();
  Object.assign(call, { capture: 'person_requested', category: null, request: null, readback: null });
  assert.equal(review(), 'hold');
  call.exits = exitHistory(admission);
  assert.equal(review(), 'offer_human');
  const attempt = humanAttempt();
  call.exits.attempts.push(attempt);
  assert.equal(review(), 'offer_voicemail');
  for (const change of [{ targetRef: ref(1) }, { attemptRef: 'unknown' }, { endedAt: now },
    { outcome: 'answered' }, { outcome: 'unknown' }, { outcome: 'failed' }, { outcome: 'timeout' }, { endedAt: now - 9 },
    { outcome: 'busy' }, { outcome: 'ringing' }, { forwarded: true }]) {
    call.exits.attempts = [{ ...attempt, ...change }];
    assert.equal(review(), 'hold');
  }
  call.exits.attempts = [attempt, attempt];
  assert.equal(review(), 'hold');
  for (const change of [{ source: 'client' }, { observedAt: now + 1 }, { observedAt: now - 4 },
    { validUntil: now }, { routeRef: ref(11) }, { callRef: ref(11) }, { eventRef: ref(11) },
    { complete: false }, { attempts: null }]) {
    call.exits = { ...exitHistory(admission, [attempt]), ...change };
    assert.equal(review(), 'hold');
  }
});

test('a direct exit cannot repeat and a successful capture never goes to an exit', () => {
  for (const change of [{ fallback: 'human', voicemailRef: null }, { fallback: 'voicemail', humanRef: null }]) {
    const { admission, call, review } = fixture(change);
    call.exits = exitHistory(admission);
    assert.equal(review(), 'hold');
    Object.assign(call, { capture: 'failed', request: null, readback: null });
    assert.equal(review(), 'offer_' + change.fallback);
    call.exits.attempts.push(humanAttempt());
    assert.equal(review(), 'hold');
  }
});
