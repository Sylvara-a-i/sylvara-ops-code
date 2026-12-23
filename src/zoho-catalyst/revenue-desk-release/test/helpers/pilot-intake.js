'use strict';

const { localWindow } = require('../../lib/coverage-rules');
const { ref } = require('./pilot-coverage');

const hour = 3600000;
const names = { AfterHoursOnly: 'After hours', AfterHoursAndOverflow: 'After hours + overflow',
  NoAnswerOverflowOnly: 'Daytime overflow', AlwaysOn: 'Around the clock', CustomHours: 'Custom hours' };
const deadlines = { next_opening: 'Next opening', staffed_30: 'Within 30 staffed minutes', staffed_60: 'Within one staffed hour' };
const alternatives = { voicemail: 'Voicemail', human: 'A person', human_then_voicemail: 'Person, then voicemail' };

// Synthetic rehearsal only. Real submissions and permission must be read independently.
function matchingIntake(plan, signed, verified, start) {
  const { version, routeRef, ...setup } = structuredClone(plan);
  const { scope, journeyRef, dealRef, setupRevision, coverageMode, answering, followUp } = setup;
  const step = rule => rule && { trigger: rule.condition, ring: rule.ringSeconds ? rule.ringSeconds + ' seconds' : null };
  const choice = { schedule: names[coverageMode], priority: answering.priority === 'first' ? 'sylvara_first' : 'team_first',
    staff: step(answering.staff), onCall: step(answering.onCall),
    custom: setup.customHours ? { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], from: '18:00', until: '21:00' } : null,
    warning: coverageMode === 'AlwaysOn' && answering.priority === 'first' ? 'staff_displacement_and_call_limit_acknowledged' : null,
    owner: { role: 'Dispatcher', id: followUp.ownerId }, backup: { role: 'Office manager', id: followUp.backupOwnerId },
    due: deadlines[followUp.deadline], notify: followUp.inboxRef !== null, fallback: alternatives[followUp.fallback] };
  const window = { date: localWindow(plan.businessHours, start).date, from: start, until: start + hour };
  const operatorRef = ref(31), permissionRef = ref(401), signerRef = ref(402), entryRef = ref(403), signatureRef = ref(404);
  return {
    confirmation: { source: 'operator_confirmed_setup', operatorRef, confirmedAt: start - 87 * hour,
      routeRef, setupRevision, choice, window },
    permission: { source: 'independent_permission_readback', status: 'current', action: 'approve_callback_test',
      scope: { ...scope }, journeyRef, dealRef, routeRef, signerRef, permissionRef, operatorRef,
      validFrom: start - 96 * hour, validUntil: start + 2 * hour, observedAt: start - 100 },
    submission: { source: 'independent_immutable_submission', decision: 'approved_callback_only', entryRef,
      signatureRef, signerRef, permissionRef, artifact: structuredClone(verified.artifact),
      choice: structuredClone(choice), window: { ...window }, setup },
    creation: { source: 'independent_creation_readback', createdAt: signed.signedAt, signatureAtCreation: true,
      entryRef, signatureRef, signedRef: signed.signedRef, signerRef, routeRef },
  };
}

module.exports = { matchingIntake };
