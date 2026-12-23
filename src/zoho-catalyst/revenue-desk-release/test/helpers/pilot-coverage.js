'use strict';

const { coveragePlan } = require('./launch-coverage');
const { reviewPilotSchedule } = require('../../lib/pilot-plan');
const { decidePilotCoverage } = require('../../lib/pilot-coverage');

const ref = n => n.toString(16).padStart(64, '0');
const hour = 3600000;
const start = Date.UTC(2027, 0, 11, 6); // Monday midnight in the fixture's zone.
const traces = {
  AfterHoursOnly: [[10, 'answered'], [19, 'direct']],
  NoAnswerOverflowOnly: [[10, 'answered'], [11, 'missed'], [19, 'outside']],
  AfterHoursAndOverflow: [[10, 'answered'], [11, 'missed'], [19, 'direct']],
  AlwaysOn: [[10, 'direct'], [19, 'direct']],
  CustomHours: [[18 - 1 / 60, 'outside'], [18, 'direct'], [21 - 1 / 60, 'direct'], [21, 'outside']],
};

function proposal(mode = 'AfterHoursAndOverflow') {
  const { coverageMode, businessHours, customHours, mainRef, numberRef, ringSeconds } = coveragePlan(mode);
  return {
    scope: { companyId: 'shop-A', locationId: 'location-A', profile: 'free_test', environment: 'development' },
    journeyRef: ref(1), dealRef: ref(2), setupRevision: ref(3), coverageMode, businessHours,
    customHours, mainRef, numberRef, ringSeconds, followUp: { ownerId: 'primary', backupOwnerId: 'backup',
      deadline: 'staffed_30', inboxRef: ref(4), fallback: 'human_then_voicemail',
      humanRef: ref(5), voicemailRef: ref(6) },
  };
}

function sample(plan, at, key, kind) {
  const { mainRef, numberRef, routeRef } = plan;
  const rings = ['answered', 'missed'].includes(kind);
  return {
    routeRef, callRef: key, receivedAt: at, observedAt: at + 25000, validUntil: at + 30000,
    path: ['answered', 'outside'].includes(kind) ? [mainRef] : [mainRef, numberRef],
    state: 'offered', simultaneousCalls: 1,
    staff: !rings ? 'not_rung' : kind === 'answered' ? 'answered' : 'no_answer',
    ringStartedAt: rings ? at + 2000 : null,
    ringEndedAt: rings ? at + 22000 : null,
  };
}

function trial(mode, localHour, kind, key = ref(7), input = proposal(mode)) {
  const plan = reviewPilotSchedule(input);
  const { numberRef, routeRef, followUp } = plan;
  const { ownerId, backupOwnerId, deadline, humanRef, voicemailRef, inboxRef } = followUp;
  const call = sample(plan, start + Math.round(localHour * hour), key, kind);
  const now = call.observedAt + 100;
  const fresh = { routeRef, observedAt: now, validUntil: now + 5000 };
  const probes = traces[mode].map(([time, branch], index) =>
    sample(plan, start - 72 * hour + Math.round(time * hour), ref(index + 20), branch));
  const signedRef = ref(8);
  const evidence = { callRef: key, call, setup: { ...fresh, version: plan.version,
    signedRef, verifiedRef: signedRef, signedAt: start - 86 * hour, verifiedAt: start - 85 * hour,
    stagedAt: start - 82 * hour, afterHoursCheckAt: start - 90 * hour, probes,
    restoredAt: start - 42 * hour },
    route: { ...fresh, signedRef, verifiedMode: mode, activationRef: ref(9), approvedAt: start - 36 * hour,
      activeSince: start, verifiedConcurrency: 2, connectedCalls: 0, permission: 'current',
      routing: 'active', stoppedAt: null },
    followUp: { ...fresh, source: 'independent_readback', ownerId, backupOwnerId, deadline,
      inboxRef, channel: 'office_and_email', emailPolicy: 'confirmed_save_only',
      paths: [{ kind: 'human', when: 'fallback', path: [numberRef, humanRef], testedAt: start - 44 * hour,
        terminal: 'answered', forwarding: 'none' },
      { kind: 'voicemail', when: 'human_unavailable', path: [numberRef, voicemailRef],
        testedAt: start - 43 * hour, terminal: 'voicemail', forwarding: 'none' }] },
  };
  return { now, start, plan, call, evidence, decide: () => decidePilotCoverage(plan, evidence, now) };
}

module.exports = { proposal, trial, ref };
