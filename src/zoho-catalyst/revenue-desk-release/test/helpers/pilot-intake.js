'use strict';

const { localWindow } = require('../../lib/coverage-rules');
const { reviewPilotSetupDraft } = require('../../lib/pilot-intake');
const { ref } = require('./pilot-coverage');

const hour = 3600000;
const names = { AfterHoursOnly: 'After hours', AfterHoursAndOverflow: 'After hours + overflow',
  NoAnswerOverflowOnly: 'Daytime overflow', AlwaysOn: 'Around the clock', CustomHours: 'Custom hours' };
const deadlines = { next_opening: 'Next opening', staffed_30: 'Within 30 staffed minutes', staffed_60: 'Within one staffed hour' };
const alternatives = { voicemail: 'Voicemail', human: 'A person', human_then_voicemail: 'Person, then voicemail' };

// Synthetic rehearsal only. Real submissions and permission must be read independently.
function draftInputs(plan, start) {
  const { coverageMode, answering, followUp } = plan;
  const step = rule => rule && { trigger: rule.condition, ring: rule.ringSeconds ? rule.ringSeconds + ' seconds' : null };
  const choice = { schedule: names[coverageMode], priority: answering.priority === 'first' ? 'sylvara_first' : 'team_first',
    staff: step(answering.staff), onCall: step(answering.onCall),
    custom: plan.customHours ? { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], from: '18:00', until: '21:00' } : null,
    warning: coverageMode === 'AlwaysOn' && answering.priority === 'first' ? 'staff_displacement_and_call_limit_acknowledged' : null,
    owner: { role: 'Dispatcher', id: followUp.ownerId }, backup: { role: 'Office manager', id: followUp.backupOwnerId },
    due: deadlines[followUp.deadline], notify: followUp.inboxRef !== null, fallback: alternatives[followUp.fallback] };
  const window = { date: localWindow(plan.businessHours, start).date, from: start, until: start + hour };
  return { entry: { choice, window }, context: { operatorRef: ref(31), confirmedAt: start - 87 * hour,
    reportRef: ref(32), noticeRef: ref(33), permissionRef: ref(401), signerRef: ref(402),
    form: { formRef: ref(405), formRevision: ref(406), legacyFormRef: ref(407), legacyFormRevision: ref(409) } } };
}

function matchingIntake(plan, { signedAt, signedRef, verifiedAt }, start, reviseChoice) {
  const { version, routeRef, ...setup } = structuredClone(plan);
  const { scope, journeyRef, dealRef, setupRevision } = setup;
  const { entry, context } = draftInputs(plan, start);
  const { choice, window } = entry;
  if (reviseChoice) reviseChoice(choice);
  const { operatorRef, confirmedAt, permissionRef, signerRef, reportRef, noticeRef, form } = context;
  const { draftRef, fields } = reviewPilotSetupDraft(plan, entry, context);
  const entryRef = ref(403), signatureRef = ref(404), issuanceRef = ref(408);
  const issuedAt = confirmedAt + 1, expiresAt = signedAt + hour;
  const expectedIssue = { form, issuanceRef, draftRef, issuedAt, expiresAt };
  const signed = { version, scope: { ...scope }, journeyRef, dealRef, routeRef, reportRef,
    noticeRef, issuanceRef, draftRef, signedRef, signedAt };
  const verified = { source: 'independent_signature_readback', status: 'verified',
    verifiedAt, artifact: structuredClone(signed) };
  const intake = {
    confirmation: { source: 'operator_confirmed_setup', operatorRef, confirmedAt,
      routeRef, setupRevision, choice, window },
    issuance: { source: 'independent_immutable_issue_readback', status: 'consumed', complete: true, submissions: 1,
      issuanceRef, draftRef, entryRef, fields: structuredClone(fields), issuedAt, expiresAt, observedAt: start - 120 },
    permission: { source: 'independent_permission_readback', status: 'current', action: 'approve_callback_test',
      scope: { ...scope }, journeyRef, dealRef, routeRef, signerRef, permissionRef, operatorRef,
      validFrom: start - 96 * hour, validUntil: start + 2 * hour, observedAt: start - 100 },
    submission: { source: 'independent_immutable_submission', decision: 'approved_callback_only', entryRef,
      signatureRef, signerRef, permissionRef, artifact: structuredClone(verified.artifact),
      choice: structuredClone(choice), window: { ...window }, setup },
    creation: { source: 'independent_creation_readback', createdAt: signedAt, signatureAtCreation: true,
      entryRef, signatureRef, signedRef, signerRef, routeRef, issuanceRef, draftRef,
      formRef: form.formRef, formRevision: form.formRevision },
  };
  return { intake, signed, verified, expectedIssue };
}

module.exports = { draftInputs, matchingIntake };
