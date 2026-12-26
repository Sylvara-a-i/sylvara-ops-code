'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { exact, records, reference } = require('./carrier-evidence');
const { days, localWindow } = require('./coverage-rules');
const { customTestWeek, isPilotSchedule, reviewPilotSchedule } = require('./pilot-plan');

const labels = { AfterHoursOnly: 'After hours', NoAnswerOverflowOnly: 'Daytime overflow',
  AfterHoursAndOverflow: 'After hours + overflow', AlwaysOn: 'Around the clock', CustomHours: 'Custom hours' };
const roles = ['Dispatcher', 'Office manager', 'Owner', 'On-call lead'];
const due = { next_opening: 'Next opening', staffed_30: 'Within 30 staffed minutes', staffed_60: 'Within one staffed hour' };
const fallback = { human: 'A person', voicemail: 'Voicemail', human_then_voicemail: 'Person, then voicemail' };
const maxEvidenceAgeMs = 5 * 60 * 1000;
const restrictions = Object.freeze({ handling: 'callback_only', elapsedHours: 168, connectedCalls: 25,
  booking: false, dispatch: false, outboundTexts: false, billing: false, automaticConversion: false });
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15;
const matches = (value, expected) => exact(value, Object.keys(expected)) && same(value, expected);

// A shallow copy can still carry the operator's mutable role or time choices.
// Walk only the bounded, already validated fields of the expected decision.
function separateReadback(observed, expected) {
  if (expected === null || typeof expected !== 'object') return observed === expected;
  if (observed === expected) return false;
  if (Array.isArray(expected)) return same(records(observed, expected.length, expected.length), expected);
  const keys = Object.keys(expected);
  return exact(observed, keys) && keys.every(key => separateReadback(observed[key], expected[key]));
}

function overflow(choice, rule) {
  return rule === null ? choice === null : matches(choice, { trigger: rule.condition,
    ring: rule.condition === 'busy' ? null : rule.ringSeconds + ' seconds' });
}

function confirmedChoices(plan, choice) {
  if (!exact(choice, ['schedule', 'priority', 'staff', 'onCall', 'custom', 'warning',
    'owner', 'backup', 'due', 'notify', 'fallback'])) return false;
  const { coverageMode, answering, followUp, customHours } = plan;
  const { custom, owner, backup } = choice;
  if (customHours) {
    if (!exact(custom, ['days', 'from', 'until'])) return false;
    const starts = records(custom.days, 7).map(short => days.find(day => day.slice(0, 3) === short));
    if (!same(customTestWeek(starts, custom.from, custom.until), customHours.weeklyHours)) return false;
  } else if (custom !== null) return false;
  const first = answering.priority === 'first';
  return choice.schedule === labels[coverageMode] && choice.priority === (first ? 'sylvara_first' : 'team_first')
    && overflow(choice.staff, answering.staff) && overflow(choice.onCall, answering.onCall)
    && choice.warning === (coverageMode === 'AlwaysOn' && first ? 'staff_displacement_and_call_limit_acknowledged' : null)
    && exact(owner, ['role', 'id']) && roles.includes(owner.role) && owner.id === followUp.ownerId
    && exact(backup, ['role', 'id']) && roles.includes(backup.role) && backup.id === followUp.backupOwnerId
    && choice.due === due[followUp.deadline] && choice.notify === Boolean(followUp.inboxRef)
    && choice.fallback === fallback[followUp.fallback];
}

// Absolute bounds distinguish repeated local minutes. The approved date is
// the shop's date, even when the UTC date changes inside the start window.
function approvedWindow(plan, window) {
  return exact(window, ['date', 'from', 'until']) && time(window.from) && time(window.until)
    && window.from < window.until
    && localWindow(plan.businessHours, window.from).date === window.date
    && localWindow(plan.businessHours, window.until - 1).date === window.date;
}

/**
 * Review separately entered choices before any issuance. The trusted operator
 * pins the new form and the installed legacy form independently. Keep fields
 * private. Only operatorSummary is suitable for the discussion screen.
 */
function reviewPilotSetupDraft(plan, entry, context) {
  try {
    if (!isPilotSchedule(plan) || !exact(entry, ['choice', 'window'])
      || !exact(context, ['form', 'operatorRef', 'confirmedAt', 'signerRef', 'permissionRef', 'reportRef', 'noticeRef'])
      || !exact(context.form, ['formRef', 'formRevision', 'legacyFormRef', 'legacyFormRevision'])) return null;
    const { form, operatorRef, confirmedAt, signerRef, permissionRef, reportRef, noticeRef } = context;
    const { formRef, formRevision, legacyFormRef, legacyFormRevision } = form;
    const { scope, version, journeyRef, dealRef, routeRef, setupRevision } = plan;
    const refs = [formRef, formRevision, legacyFormRef, legacyFormRevision, operatorRef, signerRef,
      permissionRef, reportRef, noticeRef, journeyRef, dealRef, routeRef, setupRevision];
    if (!refs.every(reference) || new Set(refs).size !== refs.length || !time(confirmedAt)
      || !approvedWindow(plan, entry.window) || confirmedAt >= entry.window.until
      || !confirmedChoices(plan, entry.choice)) return null;

    // Copy the validated fields in a fixed order so native field order cannot
    // change a reference. The reviewed route binds hours, lines and targets.
    const { date, from, until } = entry.window;
    const window = Object.freeze({ date, from, until });
    const summary = operatorSummary(plan, entry.choice);
    const { ownerRole, backupRole, timeZone, ...choices } = summary;
    const choice = Object.freeze({ ...choices,
      owner: Object.freeze({ role: ownerRole, id: plan.followUp.ownerId }),
      backup: Object.freeze({ role: backupRole, id: plan.followUp.backupOwnerId }) });
    const confirmation = Object.freeze({ source: 'operator_confirmed_setup', operatorRef, confirmedAt,
      routeRef, setupRevision, choice, window });
    const fields = Object.freeze({ schema: 'assisted_callback_setup_v1', formRef, formRevision,
      version, scope, journeyRef, dealRef, signerRef, permissionRef, reportRef, noticeRef,
      timeZone, confirmation, restrictions });
    const draftRef = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    return Object.freeze({ status: 'unsigned_draft', draftRef, fields, operatorSummary: summary, liveAuthority: false });
  } catch { return null; }
}

// The expected issue is pinned outside the response. An independently read
// original issue must agree with it and with the submitted signature. Only
// observation time may change on a refresh. Expiry limits signing, not service.
function matchesIssue(plan, intake, signed, expectedIssue, verifiedAt, at) {
  const { issuance, confirmation, submission, permission, creation } = intake;
  if (!exact(expectedIssue, ['form', 'issuanceRef', 'draftRef', 'issuedAt', 'expiresAt'])
    || !exact(issuance, ['source', 'status', 'complete', 'submissions', 'issuanceRef', 'draftRef',
      'entryRef', 'fields', 'issuedAt', 'expiresAt', 'observedAt'])) return false;
  const { form, issuanceRef, draftRef } = expectedIssue;
  const { operatorRef, confirmedAt, choice, window } = confirmation;
  const { signerRef, permissionRef } = permission;
  const { reportRef, noticeRef, signedAt } = signed;
  const { issuedAt, expiresAt, observedAt, fields } = issuance;
  const draft = reviewPilotSetupDraft(plan, { choice, window },
    { form, operatorRef, confirmedAt, signerRef, permissionRef, reportRef, noticeRef });
  return draft !== null && draftRef === draft.draftRef && draftRef === signed.draftRef
    && creation.formRef === form.formRef && creation.formRevision === form.formRevision
    && issuanceRef === signed.issuanceRef && issuance.source === 'independent_immutable_issue_readback'
    && issuance.status === 'consumed' && issuance.complete === true && issuance.submissions === 1
    && issuance.issuanceRef === issuanceRef && issuance.draftRef === draftRef && issuance.entryRef === creation.entryRef
    && issuedAt === expectedIssue.issuedAt && expiresAt === expectedIssue.expiresAt
    && [issuedAt, expiresAt, observedAt].every(time) && confirmedAt <= issuedAt && issuedAt <= signedAt
    && signedAt < expiresAt && verifiedAt <= observedAt && observedAt <= at && at - observedAt <= maxEvidenceAgeMs
    && separateReadback(fields, draft.fields) && separateReadback(fields.confirmation, confirmation)
    && separateReadback(fields.confirmation.choice, submission.choice)
    && separateReadback(fields.confirmation.window, submission.window);
}

/**
 * Compare separately entered setup and immutable evidence from trusted readers.
 * A walkthrough selection is never a submission. The activation reviewer still
 * authenticates the approval and checks the actual route and first start.
 */
function matchesIntake(plan, intake, signed, verified, at, expectedIssue) {
  try {
    if (!isPilotSchedule(plan) || !time(at)
      || !exact(intake, ['confirmation', 'permission', 'submission', 'creation', 'issuance'])) return false;
    const { confirmation, permission, submission, creation } = intake;
    const { scope, version, journeyRef, dealRef, routeRef, setupRevision } = plan;
    if (!exact(signed, ['version', 'scope', 'journeyRef', 'dealRef', 'routeRef', 'reportRef', 'noticeRef',
      'issuanceRef', 'draftRef', 'signedRef', 'signedAt'])
      || !exact(verified, ['source', 'status', 'verifiedAt', 'artifact'])) return false;
    const { signedRef, signedAt, noticeRef, reportRef, issuanceRef, draftRef } = signed;
    const { verifiedAt } = verified;
    if (![signedRef, noticeRef, reportRef, issuanceRef, draftRef].every(reference) || !time(signedAt)
      || !exact(signed.scope, Object.keys(scope))
      || !same(signed, { version, scope, journeyRef, dealRef, routeRef, reportRef, noticeRef,
        issuanceRef, draftRef, signedRef, signedAt })
      || verified.source !== 'independent_signature_readback' || verified.status !== 'verified'
      || !separateReadback(verified.artifact, signed)) return false;

    if (!exact(confirmation, ['source', 'operatorRef', 'confirmedAt', 'routeRef', 'setupRevision', 'choice', 'window'])
      || confirmation.source !== 'operator_confirmed_setup' || confirmation.routeRef !== routeRef
      || confirmation.setupRevision !== setupRevision || !approvedWindow(plan, confirmation.window)
      || at >= confirmation.window.until || !confirmedChoices(plan, confirmation.choice)) return false;
    const { operatorRef, confirmedAt, choice, window } = confirmation;
    if (!exact(permission, ['source', 'status', 'action', 'scope', 'journeyRef', 'dealRef', 'routeRef',
      'signerRef', 'permissionRef', 'operatorRef', 'validFrom', 'validUntil', 'observedAt'])
      || !exact(creation, ['source', 'createdAt', 'signatureAtCreation', 'entryRef', 'signatureRef',
        'signedRef', 'signerRef', 'routeRef', 'issuanceRef', 'draftRef', 'formRef', 'formRevision'])) return false;
    const { signerRef, permissionRef, validFrom, validUntil, observedAt } = permission;
    const { entryRef, signatureRef, formRef, formRevision } = creation;
    const refs = [operatorRef, signerRef, permissionRef, entryRef, signatureRef, signedRef, noticeRef, reportRef,
      journeyRef, dealRef, setupRevision, routeRef, issuanceRef, draftRef, formRef, formRevision];
    if (!refs.every(reference) || new Set(refs).size !== refs.length || !exact(permission.scope, Object.keys(scope))
      || ![validFrom, confirmedAt, verifiedAt, observedAt, validUntil].every(time)
      || !(validFrom <= confirmedAt && confirmedAt <= signedAt && signedAt <= verifiedAt
        && verifiedAt <= observedAt && observedAt <= at && at - observedAt <= maxEvidenceAgeMs
        && at < validUntil && window.from < validUntil)
      || !same(permission, { source: 'independent_permission_readback', status: 'current',
        action: 'approve_callback_test', scope, journeyRef, dealRef, routeRef, signerRef, permissionRef,
        operatorRef, validFrom, validUntil, observedAt })) return false;

    // A signature visible today does not establish that it was attached at creation.
    if (!same(creation, { source: 'independent_creation_readback', createdAt: signedAt,
      signatureAtCreation: true, entryRef, signatureRef, signedRef, signerRef, routeRef,
      issuanceRef, draftRef, formRef, formRevision })) return false;
    if (!exact(submission, ['source', 'decision', 'entryRef', 'signatureRef', 'signerRef', 'permissionRef',
      'artifact', 'choice', 'window', 'setup']) || !separateReadback(submission.choice, choice)
      || !separateReadback(submission.window, window) || !separateReadback(submission.artifact, signed)
      || submission.artifact === verified.artifact || submission.artifact.scope === verified.artifact.scope) return false;
    return submission.source === 'independent_immutable_submission' && submission.decision === 'approved_callback_only'
      && submission.entryRef === entryRef && submission.signatureRef === signatureRef
      && submission.signerRef === signerRef && submission.permissionRef === permissionRef
      && same(reviewPilotSchedule(submission.setup), plan)
      && matchesIssue(plan, intake, signed, expectedIssue, verifiedAt, at);
  } catch { return false; }
}

// Copy only the matched discussion choices. IDs and resolved destinations
// belong in the authenticated setup, even when both staff have the same role.
function operatorSummary(plan, choice) {
  const { schedule, priority, staff, onCall, custom, warning, owner, backup, due, notify, fallback } = choice;
  const rule = value => value === null ? null : Object.freeze({ trigger: value.trigger, ring: value.ring });
  return Object.freeze({
    schedule, priority, staff: rule(staff), onCall: rule(onCall),
    custom: custom === null ? null : Object.freeze({
      days: Object.freeze([...custom.days]), from: custom.from, until: custom.until,
    }),
    warning, ownerRole: owner.role, backupRole: backup.role, due, notify, fallback,
    timeZone: plan.businessHours.timeZone,
  });
}

/**
 * Inspect the signed scope before staging. The trusted host brackets fresh
 * issuance and permission reads with its own clock. Report the signed window, never a
 * projected start, stage command or grant to answer the line.
 */
function reviewPilotStaging(plan, record, context) {
  if (!exact(record, ['intake', 'signed', 'verified'])
    || !exact(context, ['operatorRef', 'reportRef', 'noticeRef', 'expectedIssue', 'readStartedAt', 'reviewedAt'])) return null;
  const { intake, signed, verified } = record;
  const { operatorRef, reportRef, noticeRef, readStartedAt, reviewedAt } = context;
  if (!time(readStartedAt) || !matchesIntake(plan, intake, signed, verified, reviewedAt, context.expectedIssue)
    || operatorRef !== intake.confirmation.operatorRef || reportRef !== signed.reportRef || noticeRef !== signed.noticeRef
    || readStartedAt < verified.verifiedAt || readStartedAt > intake.permission.observedAt
    || readStartedAt > intake.issuance.observedAt || reviewedAt - readStartedAt > maxEvidenceAgeMs) return null;
  const { window, choice } = intake.submission;
  const permissionExpiresAt = intake.permission.validUntil;
  return Object.freeze({ status: 'intake_matched', routeRef: plan.routeRef, reviewedAt,
    window: Object.freeze({ ...window }), operatorSummary: Object.freeze({ ...operatorSummary(plan, choice),
      // Both ends are exclusive. A partial overlap never rewrites signed hours.
      permissionExpiresAt, permissionEndsInsideWindow: permissionExpiresAt < window.until }),
    liveAuthority: false });
}

// Starting service additionally requires the actual first start inside the
// signed window. An earlier intake review cannot satisfy this check.
function verifyPilotIntake(plan, intake, signed, verified, startedAt, expectedIssue) {
  return matchesIntake(plan, intake, signed, verified, startedAt, expectedIssue)
    && intake.confirmation.window.from <= startedAt;
}

module.exports = { reviewPilotSetupDraft, reviewPilotStaging, verifyPilotIntake, maxEvidenceAgeMs };
