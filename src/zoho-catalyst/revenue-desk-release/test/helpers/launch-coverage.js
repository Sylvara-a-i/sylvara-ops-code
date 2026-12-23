'use strict';

function schedule(hours) {
  return { timeZone: 'America/Chicago', dstPolicy: 'iana_time_zone',
    weeklyHours: { Monday: hours, Tuesday: hours, Wednesday: hours, Thursday: hours, Friday: hours,
      Saturday: 'Closed', Sunday: 'Closed' },
    hoursExceptions: [{ date: '2027-01-01', hours: 'Closed' }, { date: '2027-01-09', hours: '09:00-12:00' }] };
}

function coveragePlan(coverageMode = 'AfterHoursOnly') {
  return { binding: { companyId: 'fixture-company', environment: 'development', profile: 'launch_v1',
    agentId: 'agent-one', configurationVersion: 'rules-one', destinationId: 'office-one' },
    locationId: 'fixture-shop', ruleVersion: 'policy-one', mainRef: 'a'.repeat(64), numberRef: 'b'.repeat(64),
    coverageMode, businessHours: schedule('08:00-17:00'),
    customHours: coverageMode === 'CustomHours' ? schedule('18:00-21:00') : null,
    ringSeconds: ['NoAnswerOverflowOnly', 'AfterHoursAndOverflow'].includes(coverageMode) ? 20 : 0 };
}

function coverageEvidence(plan, atMs) {
  const callRef = 'c'.repeat(64);
  const current = { routeRef: plan.routeRef, observedAt: atMs, validUntil: atMs + 1000 };
  return {
    callRef,
    route: { ...current, service: 'active', activationVerified: true, permission: 'current', routing: 'active',
      activeSince: atMs - 45_000, restorationTested: true, afterHoursVerifiedAt: atMs - 120_000,
      verifiedMode: plan.coverageMode, modeVerifiedAt: atMs - 60_000, verifiedConcurrency: 2 },
    call: { ...current, callRef, state: 'offered', receivedAt: atMs, path: [plan.mainRef, plan.numberRef],
      simultaneousCalls: 1, staff: 'not_rung', ringStartedAt: null, ringEndedAt: null },
  };
}

module.exports = { coveragePlan, coverageEvidence };
