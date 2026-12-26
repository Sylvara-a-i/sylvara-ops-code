'use strict';

const { coveragePlan } = require('./launch-coverage');
const { reviewPilotSchedule } = require('../../lib/pilot-plan');
const { decidePilotCoverage } = require('../../lib/pilot-coverage');
const { pilotCallbackDue } = require('../../lib/pilot-callback-clock');

const ref = n => n.toString(16).padStart(64, '0');
const hour = 3600000;
const start = Date.UTC(2027, 0, 11, 6); // Monday midnight in the fixture's zone.
function answering(mode, priority = mode === 'NoAnswerOverflowOnly' ? 'unanswered' : 'first',
  condition = 'no_answer', night = condition) {
  const closed = ['AfterHoursOnly', 'AfterHoursAndOverflow'].includes(mode);
  const daytime = ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow'].includes(mode);
  const rule = (kind, n) => ({ targetRef: ref(n), condition: kind, ringSeconds: kind === 'busy' ? 0 : 20,
    voicemailSeconds: 30 });
  return { priority, staff: daytime || (!closed && priority === 'unanswered') ? rule(condition, 301) : null,
    onCall: closed && priority === 'unanswered' ? rule(night, 302) : null,
    restoreRef: ref(303), safeRef: ref(304), urgentRef: ref(305), displacementAcknowledged: true };
}

function traces(plan) {
  function readings(time, rule) {
    if (!rule) return [[time, 'direct']];
    const calls = [[time - 1, 'answered']];
    if (rule.condition !== 'busy') calls.push([time, 'missed']);
    if (rule.condition !== 'no_answer') calls.push([time + 1, 'busy']);
    return calls;
  }
  const { staff, onCall } = plan.answering;
  switch (plan.coverageMode) {
    case 'AfterHoursOnly': return [[10, 'answered'], ...readings(19, onCall)];
    case 'NoAnswerOverflowOnly': return [...readings(11, staff), [19, 'outside']];
    case 'AfterHoursAndOverflow': return [...readings(11, staff), ...readings(19, onCall)];
    case 'AlwaysOn': return [...readings(11, staff), ...readings(19, staff)];
    case 'CustomHours': return [[18 - 1 / 60, 'outside'],
      [18, !staff ? 'direct' : staff.condition === 'busy' ? 'busy' : 'missed'],
      ...(staff ? [[19, 'answered']] : []),
      [21 - 1 / 60, !staff ? 'direct' : staff.condition === 'no_answer' ? 'missed' : 'busy'], [21, 'outside']];
  }
}

function proposal(mode = 'AfterHoursAndOverflow') {
  const { coverageMode, businessHours, customHours, mainRef, numberRef } = coveragePlan(mode);
  return {
    scope: { companyId: 'shop-A', locationId: 'location-A', profile: 'free_test', environment: 'development' },
    journeyRef: ref(1), dealRef: ref(2), setupRevision: ref(3), coverageMode, businessHours,
    customHours, mainRef, numberRef, answering: answering(mode), followUp: { ownerId: 'primary', backupOwnerId: 'backup',
      deadline: 'staffed_30', inboxRef: ref(4), fallback: 'human_then_voicemail',
      humanRef: ref(5), voicemailRef: ref(6) },
  };
}

function sample(plan, at, key, kind) {
  const { mainRef, numberRef, routeRef } = plan;
  const rings = ['answered', 'missed', 'busy'].includes(kind);
  const time = ((at - start) / hour % 24 + 24) % 24;
  const closed = ['AfterHoursOnly', 'AfterHoursAndOverflow'].includes(plan.coverageMode)
    && (time < 8 || time >= 17);
  const rule = closed ? plan.answering.onCall : plan.answering.staff;
  return {
    routeRef, callRef: key, receivedAt: at, observedAt: at + 25000, validUntil: at + 30000,
    path: ['answered', 'outside'].includes(kind) ? [mainRef] : [mainRef, numberRef],
    state: 'offered', simultaneousCalls: 1,
    staffRef: rings ? (rule?.targetRef ?? mainRef) : null,
    staff: !rings ? 'not_rung' : kind === 'missed' ? 'no_answer' : kind,
    ringStartedAt: rings ? at + 2000 : null,
    ringEndedAt: rings ? at + (kind === 'busy' ? 2010 : kind === 'answered' ? 8000 : 22000) : null,
  };
}

function lineChecks(plan) {
  const { numberRef, mainRef, routeRef, answering: choice } = plan;
  const probes = traces(plan).map(([time, branch], index) =>
    sample(plan, start - 72 * hour + Math.round(time * hour), ref(index + 20), branch));
  return { stagedAt: start - 82 * hour, afterHoursCheckAt: start - 90 * hour, probes,
    restoredAt: start - 42 * hour, line: { source: 'independent_readback', ownerVerified: true,
      mainRef, numberRef, routeRef, answering: structuredClone(choice), safeRecipient: choice.safeRef,
      urgentRecipient: choice.urgentRef, restoredRecipient: choice.restoreRef,
      stopVerified: true, voicemailPrecedence: 'verified' } };
}

function stagedOffice(plan, setup) {
  const { routeRef, followUp: { ownerId, backupOwnerId, inboxRef } } = plan;
  const probe = setup.probes.find(p => p.path.length === 2);
  const identity = { routeRef, signedRef: setup.signedRef, callRef: probe.callRef };
  const assignment = { ...identity, requestRef: ref(6001), assignmentRef: ref(6002) };
  const firstSavedAt = probe.observedAt + 1000, saveVerifiedAt = firstSavedAt + 100;
  const staffedThrough = firstSavedAt + 7 * 24 * hour;
  const queue = (observerId, evidenceRef) => ({ source: 'independent_queue_readback', observerId,
    ...assignment, evidenceRef, visibleAt: firstSavedAt, observedAt: saveVerifiedAt + 200 });
  return { source: 'independent_assignment_readback', ...assignment, firstSavedAt, saveVerifiedAt, staffedThrough,
    connection: { ...identity, source: 'independent_connection_readback', evidenceRef: ref(6006),
      connectedAt: probe.observedAt + 100, endedAt: saveVerifiedAt + 1000, observedAt: saveVerifiedAt + 2000 },
    dueAt: pilotCallbackDue(plan, firstSavedAt, staffedThrough),
    owner: queue(ownerId, ref(6003)), backup: queue(backupOwnerId, ref(6004)),
    inbox: inboxRef ? { source: 'independent_inbox_readback', ...assignment, inboxRef, receiptRef: ref(6005),
      outcome: 'delivered', submittedAt: saveVerifiedAt + 300, at: saveVerifiedAt + 500 } : null };
}

function trial(mode, localHour, kind, key = ref(7), input = proposal(mode)) {
  const plan = reviewPilotSchedule(input);
  const { numberRef, routeRef, followUp } = plan;
  const { ownerId, backupOwnerId, deadline, humanRef, voicemailRef, inboxRef } = followUp;
  const call = sample(plan, start + Math.round(localHour * hour), key, kind);
  const now = call.observedAt + 100;
  const fresh = { routeRef, observedAt: now, validUntil: now + 5000 };
  const signedRef = ref(8);
  const evidence = { callRef: key, call, setup: { ...fresh, version: plan.version,
    signedRef, verifiedRef: signedRef, signedAt: start - 86 * hour, verifiedAt: start - 85 * hour,
    ...lineChecks(plan) },
    limit: { source: 'independent_test_readback', complete: true, scope: { ...plan.scope },
      journeyRef: plan.journeyRef, dealRef: plan.dealRef, mainRef: plan.mainRef, activationRef: ref(9),
      startedAt: start, stoppedAt: null, connections: [], observedAt: now, validUntil: now + 5000 },
    route: { ...fresh, signedRef, verifiedMode: mode, activationRef: ref(9), approvedAt: start - 36 * hour,
      activeSince: start, verifiedConcurrency: 2, connectedCalls: 0, permission: 'current',
      routing: 'active', stoppedAt: null },
    followUp: { ...fresh, source: 'independent_readback', ownerId, backupOwnerId, deadline,
      staffedThrough: now + 7 * 24 * hour,
      inboxRef, channel: inboxRef ? 'office_and_email' : 'office',
      emailPolicy: inboxRef ? 'confirmed_save_only' : 'disabled',
      paths: [
        ...(humanRef ? [{ kind: 'human', when: 'fallback', path: [numberRef, humanRef],
          testedAt: start - 44 * hour, terminal: 'answered', forwarding: 'none' }] : []),
        ...(voicemailRef ? [{ kind: 'voicemail', when: humanRef ? 'human_unavailable' : 'fallback',
          path: [numberRef, voicemailRef], testedAt: start - 43 * hour,
          terminal: 'voicemail', forwarding: 'none' }] : []),
      ] },
  };
  evidence.office = stagedOffice(plan, evidence.setup);
  return { now, start, plan, call, evidence, decide: () => decidePilotCoverage(plan, evidence, now) };
}

module.exports = { proposal, trial, ref, answering, lineChecks, stagedOffice, sample, start };
