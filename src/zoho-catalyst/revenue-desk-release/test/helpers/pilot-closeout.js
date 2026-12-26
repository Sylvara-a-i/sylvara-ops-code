'use strict';

const assert = require('node:assert/strict');
const { officeFixture } = require('./office-follow-through');
const { proposal, ref } = require('./pilot-coverage');
const { journey } = require('./pilot-admission');
const { pilotCallbackDue } = require('../../lib/pilot-callback-clock');
const { pilotFollowUpDisposition } = require('../../lib/pilot-follow-up');
const { reviewPilotCloseout } = require('../../lib/pilot-closeout');

const iso = ms => new Date(ms).toISOString();
const hour = 3600000;
const week = 168 * hour;

// The callback check runs at the time of capture. The independent office
// and terminal reads at the end must retain its single issue and deadline.
function capture(plan, item, original) {
  const { routeRef } = plan;
  const { ownerId, backupOwnerId, deadline } = plan.followUp;
  const savedAt = item.connectedAt + item.connectedMs - 2000;
  const current = { routeRef, source: 'independent_readback', observedAt: savedAt, validUntil: savedAt + 3000 };
  const proof = { ...item.offer.followUp, ...current };
  const event = { callRef: item.callRef, eventRef: item.admissionDigest };
  const request = { requestRef: ref(70), contactRef: ref(71), sourceRevision: ref(72) };
  const confirmedAt = savedAt - 1000;
  const firstSavedAt = original?.firstSavedAt ?? savedAt;
  const dueAt = pilotCallbackDue(plan, firstSavedAt, proof.staffedThrough);
  const readback = { ...current, ...event, ...request, ownerId, backupOwnerId, deadline,
    confirmedAt, firstSavedAt, dueAt, contactStatus: 'confirmed', callbackRequested: true,
    result: original ? 'linked' : 'saved' };
  const call = { ...current, ...event, permission: 'current', consent: 'granted', state: 'active',
    capture: original ? 'repeat' : 'confirmed', category: 'service_request',
    request: { ...request, confirmedAt, original }, readback, exits: null };
  const admission = { routeRef, ...event, admittedAt: item.admittedAt };
  assert.equal(pilotFollowUpDisposition(plan, proof, admission, call, savedAt),
    original ? 'linked_request' : 'office_callback');
  return { requestRef: request.requestRef, firstSavedAt, dueAt };
}

function run(input = proposal()) {
  const f = journey(input);
  const { plan, clock, start, readers, deployment } = f;
  const { options, activation } = readers;
  const { now } = options;
  const { scope, mainRef, routeRef, followUp } = plan;
  const { ownerId, backupOwnerId } = followUp;
  const { reportRef, signedRef, evidenceRevision, binding: { activationRef } } = activation;
  const desk = officeFixture({ scope, ownerId, backupOwnerId, requestId: ref(70), now });
  const { source } = desk;
  Object.assign(source, { startAt: start, lineRef: mainRef, scheduleRef: routeRef, calls: [] });
  const connections = [];
  const handoffs = [];
  const pending = [];
  let original = null;

  function recordHandoff(callId, sourceEvidenceId, requestId, firstSavedAt, staffedThrough, dueAt) {
    const inbox = followUp.inboxRef ? { inboxRef: followUp.inboxRef, receiptRef: ref(3000 + handoffs.length),
      outcome: 'delivered', saveVerifiedAt: firstSavedAt, submittedAt: firstSavedAt + 1, at: firstSavedAt + 2 } : null;
    handoffs.push({ source: 'independent_assignment_readback', routeRef, activationRef,
      assignmentRef: ref(2000 + handoffs.length), requestId, callId, sourceEvidenceId,
      ownerId, backupOwnerId, firstSavedAt, staffedThrough, dueAt, visibleAt: firstSavedAt, inbox });
  }

  async function admit(index, localHour, kind) {
    const { callRef, offer } = f.arrival(index, localHour, kind);
    await flush(now());
    const result = await f.host()(callRef);
    assert.equal(result.status, 'admitted');
    assert.equal(result.billingEnabled, false);
    return { entry: result.entry, admittedAt: now(), pickupBefore: result.pickupBefore, offer, callRef };
  }

  // Keep the pickup event on its original clock even if several calls
  // finish later. The actual settlement operation owns receipts and count.
  async function flush(until, stop = Infinity) {
    while (pending.length && pending[0].at <= until) {
      const { at, entry } = pending.shift();
      clock.value = Math.max(now(), at);
      if (now() >= stop) deployment.stoppedAt = iso(stop);
      assert.equal((await f.settler().settle(entry)).status, 'settled');
    }
  }

  async function settle(sample, category, delay = 200) {
    const { entry, admittedAt, offer, callRef } = sample;
    const { admissionDigest } = entry;
    let endedAt = now();
    if (category === null) {
      f.witness(entry, null);
      f.end(entry, endedAt);
    } else {
      const connectedAt = admittedAt + 200;
      assert.ok(connectedAt < sample.pickupBefore);
      clock.value = Math.max(now(), connectedAt);
      f.witness(entry, connectedAt);
      assert.equal((await f.settler().observe(entry)).status, 'observed');
      const match = f.connections().find(c => c.callRef === callRef);
      const item = { admittedAt, offer, admissionDigest, ...match, connectedMs: 45000 };
      const extra = {};
      const savedAt = connectedAt + item.connectedMs - 2000;
      const { staffedThrough } = offer.followUp;
      if (category === 'service_request') {
        original = capture(plan, item, original);
        Object.assign(extra, { dueAt: original.dueAt, contactRef: ref(71), sourceRevision: ref(72) });
      } else if (category === 'existing_job') {
        Object.assign(extra, { requestId: 'update', issueRef: 'current-job', jobRef: 'visit-one',
          reason: 'arrival_question', dueAt: pilotCallbackDue(plan, savedAt, staffedThrough) });
      }
      const call = desk.call('call-' + connections.length, category, extra, { connectedAt });
      if (call.details && !handoffs.some(row => row.requestId === call.details.requestId)) {
        recordHandoff(call.callId, call.evidenceId, call.details.requestId, savedAt, staffedThrough, call.details.dueAt);
      }
      source.calls.push(call);
      const identity = { callId: call.callId, sourceEvidenceId: call.evidenceId };
      connections.push({ ...item, ...identity });
      endedAt = connectedAt + call.connectedMs;
      f.end(entry, endedAt, call.callId, call.evidenceId);
    }
    pending.push({ entry, at: Math.max(endedAt, now()) + delay });
    pending.sort((a, b) => a.at - b.at);
  }

  async function finish() {
    const { reachedAt } = await f.open().read(deployment);
    const capped = reachedAt !== null && reachedAt < start + week;
    const automatic = capped ? reachedAt : start + week;
    const stop = Math.min(automatic, f.held.at ?? Infinity);
    const manualStop = f.held.at === null ? null : { source: 'independent_stop_readback', scope,
      deploymentId: deployment.deploymentId, activationRef, at: f.held.at, reason: 'client_requested_stop' };
    source.endAt = stop;
    const outstanding = pending.length;
    await flush(Infinity, stop);
    deployment.stoppedAt = iso(stop);
    clock.value = Math.max(stop + 90000, now() + (outstanding ? 1000 : 0));
    const office = await desk.snapshot();
    const restoredAt = stop + 10000;
    const { periodId, version: officeVersion } = office;
    const history = { source: 'independent_readback', access: 'approved', complete: true, scope, periodId,
      officeVersion, lineRef: mainRef, scheduleRef: routeRef, routeRef, signedRef, activationRef, evidenceRevision,
      activeSince: start,
      stoppedAt: stop, stopReason: stop < automatic ? manualStop.reason : capped ? 'call_limit_reached' : 'seven_day_limit_reached',
      settledAt: now() - 1000, originalRouteRef: plan.answering.restoreRef,
      restoredRouteRef: plan.answering.restoreRef, restoredAt,
      returnCheck: { source: 'independent_readback', scope: { ...scope }, lineRef: mainRef,
        routeRef, signedRef, activationRef, evidenceRevision, restoredAt, sequence: 1,
        callRef: ref(700), receivedAt: restoredAt + 500, recipientRef: plan.answering.restoreRef,
        outcome: 'answered', observedAt: restoredAt + 2000 },
      baseline: null, capacity: 'unknown', observedAt: now(), validUntil: now() + 60000, connections,
      origins: office.requests.filter(r => r.category === 'service_request').map(r => ({
        requestId: r.requestId, issueRef: r.issueRef, originalCallId: r.callIds[0] })) };
    const audience = { scope, periodId, reportRef, officeVersion, signedRef, activationRef,
      access: 'approved', permissionRef: ref(801) };
    const admissionRefs = f.rows('admission').map(row => row.EVENT_KEY).sort();
    const closure = { deployment, restoration: 'verified', history, manualStop, admissionRefs, handoffs: structuredClone(handoffs) };
    const refresh = row => structuredClone({ ...row, source: 'independent_readback',
      observedAt: now(), validUntil: now() + 5000 });
    const readers = { plan, activation, options, readAudience: async () => refresh(audience),
      readClosure: async () => refresh(closure) };
    const review = (changes = {}) => reviewPilotCloseout(office, { ...readers, ...changes });
    return { f, desk, office, history, audience, closure, readers, review };
  }
  return { f, desk, admit, settle, finish, recordHandoff, handoffs };
}

async function drain(input) {
  const flow = run(input);
  // Thursday evening, a repeat about that issue, a Friday arrival
  // question after a missed ring and a separate connected sales pitch.
  await flow.settle(await flow.admit(1, 91, 'direct'), 'service_request');
  await flow.settle(await flow.admit(2, 92, 'direct'), 'service_request');
  await flow.settle(await flow.admit(3, 106, 'missed'), 'existing_job');
  await flow.settle(await flow.admit(4, 115, 'direct'), 'likely_spam');
  return flow.finish();
}

module.exports = { run, drain };
