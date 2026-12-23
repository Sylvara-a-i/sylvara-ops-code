'use strict';

const { randomBytes } = require('node:crypto');
const { approvalIntentSignature, activationIntentSignature } = require(
  '../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control');
const { pilotDeploymentId, stagedFingerprint, activeFingerprint, rehearsalReference, reviewPilotActivation } =
  require('../../lib/pilot-activation');
const { proposal, trial, ref } = require('./pilot-coverage');
const { matchingIntake } = require('./pilot-intake');

function rehearsal(input = proposal(), reviseChecks) {
  const { plan, evidence, start } = trial(input.coverageMode, 19, 'direct', ref(7), input);
  if (reviseChecks) reviseChecks(evidence);
  const { setup, route } = evidence;
  const iso = at => new Date(at).toISOString();
  const context = { revision: 'c'.repeat(40), operatorRef: ref(31), reportRef: ref(32), noticeRef: ref(33),
    verificationKey: randomBytes(32).toString('hex') };
  const { routeRef, version, scope, setupRevision, journeyRef, dealRef, mainRef, numberRef } = plan;
  const deploymentId = pilotDeploymentId(plan);
  const signed = { version, scope: { ...scope }, journeyRef, dealRef, routeRef, reportRef: context.reportRef,
    noticeRef: context.noticeRef, signedRef: setup.signedRef, signedAt: setup.signedAt };
  const verified = { source: 'independent_signature_readback', status: 'verified',
    verifiedAt: setup.verifiedAt, artifact: structuredClone(signed) };
  const staged = { source: 'independent_readback', status: 'inactive', deploymentId, routeRef,
    version: 2, evidenceRef: rehearsalReference(evidence), stagedAt: setup.stagedAt,
    restoredAt: setup.restoredAt, observedAt: route.approvedAt - 200 };
  const intake = matchingIntake(plan, signed, verified, start);
  const fingerprint = stagedFingerprint(plan, signed, staged, verified.verifiedAt, intake);
  const common = { schema_version: 1, deployment_id: deploymentId, configuration_version_id: setupRevision,
    route_fingerprint: fingerprint, evidence_revision: context.revision, operator_id_hash: 'operator_' + context.operatorRef };
  const first = { ...common, action: 'approve', event_id: 'approval_' + ref(34),
    evidence_observed_at: iso(staged.observedAt), requested_at: iso(route.approvedAt - 100),
    expected_deployment_version: staged.version };
  const approval = { intent: first, signature: approvalIntentSignature(first, context.verificationKey),
    recordedAt: route.approvedAt };
  const line = { source: 'independent_carrier_readback', status: 'verified', deploymentId, routeRef,
    mainRef, numberRef, approvalRef: first.event_id, observedAt: start - 300, readbackRef: ref(35) };
  const second = { ...common, action: 'activate', event_id: 'activation_' + route.activationRef,
    approval_event_key: first.event_id, expected_deployment_version: staged.version + 1,
    route_observed_at: iso(line.observedAt), route_readback_fingerprint: activeFingerprint(fingerprint, line),
    requested_at: iso(start - 200), evidence_observed_at: iso(line.observedAt) };
  const activation = { intent: second, signature: activationIntentSignature(second, context.verificationKey),
    recordedAt: start - 100 };
  const commit = { source: 'independent_readback', status: 'active', deploymentId, rowId: '1',
    version: staged.version + 2, approvalRef: first.event_id, activationRef: route.activationRef,
    routeRef, readbackRef: line.readbackRef, startedAt: start };
  const origin = { source: 'independent_first_activation_readback', scope: { ...scope }, journeyRef,
    deploymentId, rowId: commit.rowId, activationRef: route.activationRef, startedAt: start };
  const checks = { source: 'independent_readback', route: { verifiedConcurrency: route.verifiedConcurrency },
    setup: { version, routeRef, afterHoursCheckAt: setup.afterHoursCheckAt,
      line: structuredClone(setup.line), probes: structuredClone(setup.probes) },
    followUp: { ...structuredClone(evidence.followUp), observedAt: line.observedAt, validUntil: start + 5000 } };
  const record = { intake, signed, verified, staged, checks, approval, line, activation, commit, origin };
  return { plan, record, context, start, evidence, review: () => reviewPilotActivation(plan, record, context) };
}

module.exports = { rehearsal };
