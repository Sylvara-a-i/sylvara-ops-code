'use strict';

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
 * Compare separately entered setup and immutable evidence from trusted readers.
 * A walkthrough selection is never a submission. The activation reviewer still
 * authenticates the approval and checks the actual route and first start.
 */
function matchesIntake(plan, intake, signed, verified, at) {
  try {
    if (!isPilotSchedule(plan) || !time(at)
      || !exact(intake, ['confirmation', 'permission', 'submission', 'creation'])) return false;
    const { confirmation, permission, submission, creation } = intake;
    const { scope, version, journeyRef, dealRef, routeRef, setupRevision } = plan;
    if (!exact(signed, ['version', 'scope', 'journeyRef', 'dealRef', 'routeRef', 'reportRef', 'noticeRef', 'signedRef', 'signedAt'])
      || !exact(verified, ['source', 'status', 'verifiedAt', 'artifact'])) return false;
    const { signedRef, signedAt, noticeRef, reportRef } = signed;
    const { verifiedAt } = verified;
    if (![signedRef, noticeRef, reportRef].every(reference) || !time(signedAt)
      || !exact(signed.scope, Object.keys(scope))
      || !same(signed, { version, scope, journeyRef, dealRef, routeRef, reportRef, noticeRef, signedRef, signedAt })
      || verified.source !== 'independent_signature_readback' || verified.status !== 'verified'
      || !separateReadback(verified.artifact, signed)) return false;

    if (!exact(confirmation, ['source', 'operatorRef', 'confirmedAt', 'routeRef', 'setupRevision', 'choice', 'window'])
      || confirmation.source !== 'operator_confirmed_setup' || confirmation.routeRef !== routeRef
      || confirmation.setupRevision !== setupRevision || !approvedWindow(plan, confirmation.window)
      || at >= confirmation.window.until
      || !confirmedChoices(plan, confirmation.choice)) return false;
    const { operatorRef, confirmedAt, choice, window } = confirmation;
    if (!exact(permission, ['source', 'status', 'action', 'scope', 'journeyRef', 'dealRef', 'routeRef',
      'signerRef', 'permissionRef', 'operatorRef', 'validFrom', 'validUntil', 'observedAt'])
      || !exact(creation, ['source', 'createdAt', 'signatureAtCreation', 'entryRef', 'signatureRef',
        'signedRef', 'signerRef', 'routeRef'])) return false;
    const { signerRef, permissionRef, validFrom, validUntil, observedAt } = permission;
    const { entryRef, signatureRef } = creation;
    const refs = [operatorRef, signerRef, permissionRef, entryRef, signatureRef, signedRef, noticeRef, reportRef,
      journeyRef, dealRef, setupRevision, routeRef];
    if (!refs.every(reference) || new Set(refs).size !== refs.length || !exact(permission.scope, Object.keys(scope))
      || ![validFrom, confirmedAt, verifiedAt, observedAt, validUntil].every(time)
      || !(validFrom <= confirmedAt && confirmedAt <= signedAt && signedAt <= verifiedAt
        && verifiedAt <= observedAt && observedAt <= at && at < validUntil && window.from < validUntil)
      || !same(permission, { source: 'independent_permission_readback', status: 'current',
        action: 'approve_callback_test', scope, journeyRef, dealRef, routeRef, signerRef, permissionRef,
        operatorRef, validFrom, validUntil, observedAt })) return false;

    // A signature visible today does not establish that it was attached at creation.
    if (!same(creation, { source: 'independent_creation_readback', createdAt: signedAt,
      signatureAtCreation: true, entryRef, signatureRef, signedRef, signerRef, routeRef })) return false;
    if (!exact(submission, ['source', 'decision', 'entryRef', 'signatureRef', 'signerRef', 'permissionRef',
      'artifact', 'choice', 'window', 'setup']) || !separateReadback(submission.choice, choice)
      || !separateReadback(submission.window, window) || !separateReadback(submission.artifact, signed)
      || submission.artifact === verified.artifact || submission.artifact.scope === verified.artifact.scope) return false;
    return submission.source === 'independent_immutable_submission' && submission.decision === 'approved_callback_only'
      && submission.entryRef === entryRef && submission.signatureRef === signatureRef
      && submission.signerRef === signerRef && submission.permissionRef === permissionRef
      && same(reviewPilotSchedule(submission.setup), plan);
  } catch { return false; }
}

// Copy only the matched discussion choices. IDs and resolved destinations
// belong in the authenticated setup, even when both staff have the same role.
function operatorSummary(plan, intake) {
  const { choice, window } = intake.submission;
  const { schedule, priority, staff, onCall, custom, warning, owner, backup, due, notify, fallback } = choice;
  const rule = value => value === null ? null : Object.freeze({ trigger: value.trigger, ring: value.ring });
  const permissionExpiresAt = intake.permission.validUntil;
  return Object.freeze({
    schedule, priority, staff: rule(staff), onCall: rule(onCall),
    custom: custom === null ? null : Object.freeze({
      days: Object.freeze([...custom.days]), from: custom.from, until: custom.until,
    }),
    warning, ownerRole: owner.role, backupRole: backup.role, due, notify, fallback,
    timeZone: plan.businessHours.timeZone, permissionExpiresAt,
    // Both ends are exclusive. A partial overlap never rewrites signed hours.
    permissionEndsInsideWindow: permissionExpiresAt < window.until,
  });
}

/**
 * Inspect the signed scope before staging. The trusted host brackets a new
 * permission read with its own clock. Report the signed window, never a
 * projected start, stage command or grant to answer the line.
 */
function reviewPilotStaging(plan, record, context) {
  if (!exact(record, ['intake', 'signed', 'verified'])
    || !exact(context, ['operatorRef', 'reportRef', 'noticeRef', 'readStartedAt', 'reviewedAt'])) return null;
  const { intake, signed, verified } = record;
  const { operatorRef, reportRef, noticeRef, readStartedAt, reviewedAt } = context;
  if (!time(readStartedAt) || !matchesIntake(plan, intake, signed, verified, reviewedAt)
    || operatorRef !== intake.confirmation.operatorRef || reportRef !== signed.reportRef || noticeRef !== signed.noticeRef
    || readStartedAt < verified.verifiedAt || readStartedAt > intake.permission.observedAt
    || reviewedAt - readStartedAt > maxEvidenceAgeMs) return null;
  return Object.freeze({ status: 'intake_matched', routeRef: plan.routeRef, reviewedAt,
    window: Object.freeze({ ...intake.confirmation.window }), operatorSummary: operatorSummary(plan, intake),
    liveAuthority: false });
}

// Starting service additionally requires the actual first start inside the
// signed window. An earlier intake review cannot satisfy this check.
function verifyPilotIntake(plan, intake, signed, verified, startedAt) {
  return matchesIntake(plan, intake, signed, verified, startedAt) && intake.confirmation.window.from <= startedAt;
}

module.exports = { reviewPilotStaging, verifyPilotIntake, maxEvidenceAgeMs };
