'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { exact, reference } = require('./carrier-evidence');
const { isPilotSchedule } = require('./pilot-plan');
const { verifyPilotIntake, maxEvidenceAgeMs } = require('./pilot-intake');
const { verifiedStagingChecks } = require('./coverage-verification');
const { verifiedPilotFollowUp, verifiedOfficeRehearsal } = require('./pilot-follow-up');
const { pilotCallbackDue } = require('./pilot-callback-clock');
const { sha256, canonicalJson } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { verifySignedApprovalIntent, verifySignedActivationIntent } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control');

const reviews = new WeakMap();
const time = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15;
const iso = t => new Date(t).toISOString();
const digest = (...parts) => sha256(JSON.stringify(parts));

function check(ok) {
  if (!ok) throw new Error('Assisted activation requires review.');
}

// Each call window and route revision belongs to one original journey.
// Never choose a new ownership partition from a mode or a telephone leg.
function pilotDeploymentId(plan) {
  check(isPilotSchedule(plan));
  return digest('assisted-journey/3', plan.scope.companyId, plan.scope.locationId, plan.journeyRef);
}

// Keep the proof stable across independent refreshes. Timestamps on the
// original probes and the verified destination paths remain in the proof.
function rehearsalReference({ setup, followUp, route, office }) {
  return digest('assisted-checks/4', setup.version, setup.routeRef, setup.afterHoursCheckAt,
    setup.line, setup.probes, followUp.paths, route.verifiedConcurrency, office);
}

// Verify the signed reference against the original probes before accepting
// activation. A quiet week might never produce an offer to check them again.
function verifyRehearsal(plan, record) {
  const { checks, staged, commit, signed, line, intake } = record;
  check(exact(checks, ['source', 'setup', 'route', 'followUp', 'office']) && checks.source === 'independent_readback');
  const { setup, route, followUp } = checks;
  const at = commit.startedAt;
  const reserved = new Set([plan.mainRef, plan.numberRef, plan.routeRef, plan.setupRevision,
    plan.journeyRef, plan.dealRef, plan.answering.safeRef, plan.answering.urgentRef, plan.answering.restoreRef,
    plan.answering.staff?.targetRef, plan.answering.onCall?.targetRef, plan.followUp.inboxRef,
    plan.followUp.humanRef, plan.followUp.voicemailRef, signed.signedRef, signed.noticeRef, signed.reportRef,
    commit.activationRef, line.readbackRef, staged.deploymentId, staged.evidenceRef, intake.permission.permissionRef,
    intake.permission.operatorRef, intake.creation.signerRef, intake.creation.entryRef, intake.creation.signatureRef,
    signed.issuanceRef, signed.draftRef, intake.creation.formRef, intake.creation.formRevision]);
  check(exact(setup, ['version', 'routeRef', 'afterHoursCheckAt', 'line', 'probes'])
    && exact(route, ['verifiedConcurrency']) && setup.version === plan.version && setup.routeRef === plan.routeRef
    && verifiedStagingChecks(plan, { ...setup, stagedAt: staged.stagedAt, restoredAt: staged.restoredAt },
      at, route.verifiedConcurrency, reserved)
    && verifiedPilotFollowUp(plan, followUp, at) && followUp.observedAt >= line.observedAt
    && followUp.paths.every(step => staged.stagedAt <= step.testedAt && step.testedAt < staged.restoredAt)
    && pilotCallbackDue(plan, at, followUp.staffedThrough) !== null);
  for (const sample of setup.probes) reserved.add((sample.trace ?? sample).callRef);
  check(verifiedOfficeRehearsal(plan, { ...setup, signedRef: signed.signedRef, restoredAt: staged.restoredAt },
    checks.office, reserved) && rehearsalReference(checks) === staged.evidenceRef);
  return reserved;
}

// Sign the exact customer decision and inactive rehearsal together. Opaque
// references have no meaning without independently authenticated readers.
function stagedFingerprint(plan, signed, staged, verifiedAt, intake) {
  // The creation receipt includes the exact draft and issue references.
  // Preserve the issue interval but exclude refresh times and native key order.
  const intakeRef = digest(canonicalJson(intake.creation), intake.issuance.issuedAt, intake.issuance.expiresAt);
  return 'route_' + digest('assisted-staging/3', plan.routeRef, intakeRef, signed.signedRef, signed.signedAt,
    signed.noticeRef, signed.reportRef, verifiedAt, staged.version, staged.evidenceRef,
    staged.stagedAt, staged.restoredAt, staged.observedAt);
}

function activeFingerprint(route, line) {
  return 'readback_' + digest('assisted-route/3', route, line.approvalRef, line.observedAt,
    line.mainRef, line.numberRef, line.routeRef, line.readbackRef);
}

function verifiedIntent(envelope, context, activate) {
  check(exact(envelope, ['intent', 'signature', 'recordedAt']) && time(envelope.recordedAt));
  const verify = activate ? verifySignedActivationIntent : verifySignedApprovalIntent;
  const decision = verify({ intent: envelope.intent, signature: envelope.signature,
    secret: context.verificationKey, nowMs: envelope.recordedAt, maxAgeMs: maxEvidenceAgeMs });
  const request = Date.parse(decision.requested_at);
  const observed = Date.parse(decision.evidence_observed_at);
  check(observed <= request && request <= envelope.recordedAt && envelope.recordedAt - observed <= maxEvidenceAgeMs
    && decision.action === (activate ? 'activate' : 'approve')
    && decision.operator_id_hash === 'operator_' + context.operatorRef
    && decision.evidence_revision === context.revision);
  return decision;
}

/**
 * Check the original synthetic Development evidence at its recorded times.
 * The caller pins the customer-approved destinations and the release.
 * A fresh live decision still needs its own exact readback on every offer.
 * No Form 2 write, route command or activation credential is returned.
 */
function reviewPilotActivation(plan, record, context) {
  try {
    check(isPilotSchedule(plan) && plan.version === 'assisted_callback_test_v3'
      && exact(context, ['operatorRef', 'reportRef', 'noticeRef', 'expectedIssue', 'revision', 'verificationKey'])
      && [context.operatorRef, context.reportRef, context.noticeRef].every(reference)
      && new Set([context.operatorRef, context.reportRef, context.noticeRef]).size === 3
      && typeof context.revision === 'string' && /^[a-f0-9]{40}$/.test(context.revision)
      && exact(record, ['intake', 'signed', 'verified', 'staged', 'checks', 'approval', 'line', 'activation', 'commit', 'origin']));
    const { intake, signed, verified, staged, approval, line, activation, commit } = record;
    const { scope, version, journeyRef, dealRef, mainRef, numberRef, routeRef, setupRevision, coverageMode } = plan;
    const { reportRef, noticeRef } = context;
    const deploymentId = pilotDeploymentId(plan);
    const { signedRef, signedAt } = signed;
    check(verifyPilotIntake(plan, intake, signed, verified, commit.startedAt, context.expectedIssue)
      && intake.confirmation.operatorRef === context.operatorRef
      && signed.reportRef === reportRef && signed.noticeRef === noticeRef);
    check(exact(staged, ['source', 'status', 'deploymentId', 'routeRef', 'version', 'evidenceRef',
      'stagedAt', 'restoredAt', 'observedAt']) && staged.source === 'independent_readback'
      && staged.status === 'inactive' && staged.routeRef === routeRef && staged.deploymentId === deploymentId
      && reference(staged.evidenceRef) && Number.isSafeInteger(staged.version) && staged.version >= 0
      && Number.isSafeInteger(staged.version + 2) && [staged.stagedAt, staged.restoredAt, staged.observedAt].every(time)
      && verified.verifiedAt <= staged.stagedAt && staged.stagedAt < staged.restoredAt
      && staged.restoredAt <= staged.observedAt);
    const route = stagedFingerprint(plan, signed, staged, verified.verifiedAt, intake);
    const first = verifiedIntent(approval, context, false);
    const second = verifiedIntent(activation, context, true);
    check([first, second].every(intent => intent.deployment_id === deploymentId
      && intent.configuration_version_id === setupRevision && intent.route_fingerprint === route)
      && first.expected_deployment_version === staged.version && first.evidence_observed_at === iso(staged.observedAt)
      && second.expected_deployment_version === staged.version + 1 && second.approval_event_key === first.event_id);
    const { observedAt, readbackRef } = line;
    check(time(observedAt) && reference(readbackRef) && approval.recordedAt < observedAt
      && same(line, { source: 'independent_carrier_readback', status: 'verified', deploymentId, routeRef,
        numberRef, mainRef, approvalRef: first.event_id, readbackRef, observedAt })
      && second.route_observed_at === iso(observedAt) && second.evidence_observed_at === iso(observedAt)
      && second.route_readback_fingerprint === activeFingerprint(route, line));
    const activationRef = second.event_id.slice('activation_'.length);
    const { startedAt, rowId } = commit;
    // Refresh both issuance and permission after approval. The intake check
    // already applies the same age limit as the carrier check.
    check(time(startedAt) && startedAt >= activation.recordedAt && startedAt - observedAt <= maxEvidenceAgeMs
      && approval.recordedAt < intake.issuance.observedAt && approval.recordedAt < intake.permission.observedAt
      && typeof rowId === 'string' && /^[1-9][0-9]{0,20}$/.test(rowId)
      && same(commit, { source: 'independent_readback', status: 'active', deploymentId, rowId,
        version: staged.version + 2, approvalRef: first.event_id, activationRef, routeRef, readbackRef, startedAt }));
    // Read the immutable first start by company, location and journey,
    // independently of the current row. An empty ledger cannot prove that
    // re-entering a workflow has preserved the elapsed clock.
    check(same(record.origin, { source: 'independent_first_activation_readback', scope, journeyRef,
      deploymentId, rowId, activationRef, startedAt }));
    const binding = Object.freeze({ version, source: 'synthetic', scope, journeyRef, dealRef, mainRef,
      deploymentId, routeRef, activationRef, coverageMode, startedAt });
    const result = Object.freeze({ binding, rowId, version: commit.version, evidenceRevision: second.evidence_revision,
      reportRef, noticeRef, signedRef, approvalRef: first.event_id, approvedAt: approval.recordedAt, signedAt,
      verifiedAt: verified.verifiedAt, stagedAt: staged.stagedAt, restoredAt: staged.restoredAt,
      evidenceRef: staged.evidenceRef, readbackRef, liveAuthority: false });
    reviews.set(result, { plan, reserved: verifyRehearsal(plan, record) });
    return result;
  } catch { return null; }
}

function isPilotActivation(review, plan) {
  return isPilotSchedule(plan) && reviews.get(review)?.plan === plan;
}

function independentEventRef(review, eventRef) {
  const stored = reviews.get(review);
  return Boolean(stored && reference(eventRef) && !stored.reserved.has(eventRef));
}

module.exports = { reviewPilotActivation, isPilotActivation, pilotDeploymentId, stagedFingerprint, activeFingerprint,
  rehearsalReference, independentEventRef };
