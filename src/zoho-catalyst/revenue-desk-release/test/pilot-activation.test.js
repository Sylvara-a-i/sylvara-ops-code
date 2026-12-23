'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { activationIntentSignature, approvalIntentSignature } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control');
const { isPilotActivation, reviewPilotActivation, pilotDeploymentId } = require('../lib/pilot-activation');
const { answering, proposal, ref } = require('./helpers/pilot-coverage');
const { rehearsal } = require('./helpers/pilot-activation');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

test('a reviewed activation follows independent signing, inactive checks, approval and a separate route read', () => {
  const f = rehearsal();
  const active = f.review();
  assert.equal(isPilotActivation(active, f.plan), true);
  assert.equal(active.liveAuthority, false);
  assert.equal(active.binding.startedAt, f.start);
  assert.equal(active.binding.routeRef, f.plan.routeRef);
  assert.equal(active.reportRef, f.context.reportRef);
  assert.equal(active.binding.coverageMode, 'AfterHoursAndOverflow');
  assert.equal(isPilotActivation(structuredClone(active), f.plan), false);
  assert.equal(Object.isFrozen(active.binding), true);
  assert.equal(JSON.stringify(active).includes(f.context.verificationKey), false);
  for (const key of Object.keys(f.record)) {
    const record = { ...f.record };
    delete record[key];
    assert.equal(reviewPilotActivation(f.plan, record, f.context), null);
  }
});

test('an approved rehearsal reference cannot stand in for a failed or missing return and staffing check', () => {
  for (const revise of [
    x => { x.setup.line.stopVerified = false; }, x => { x.setup.line.restoredRecipient = ref(77); },
    x => { x.setup.line.voicemailPrecedence = 'unknown'; }, x => { x.setup.probes.pop(); },
    x => { x.setup.probes[0].callRef = x.route.activationRef; }, x => { x.route.verifiedConcurrency = 0; },
    x => { x.followUp.paths[0].forwarding = 'returns_to_office'; },
    x => { x.followUp.paths[0].testedAt = x.setup.restoredAt; },
    x => { x.followUp.staffedThrough = x.limit.startedAt + 60000; },
    x => { x.followUp.backupOwnerId = x.followUp.ownerId; },
  ]) {
    const f = rehearsal(proposal(), revise);
    assert.equal(f.review(), null, String(revise));
  }
  for (const mutate of [
    x => { x.checks.source = 'approval'; }, x => { x.checks.setup.probes[0].callRef = ref(91); },
    x => { x.checks.followUp.observedAt = x.line.observedAt - 1; },
    x => { x.checks.followUp.validUntil = x.commit.startedAt; },
  ]) {
    const f = rehearsal();
    mutate(f.record);
    assert.equal(f.review(), null, String(mutate));
  }
});

test('original signed scope cannot authorize a different site, answering rule or report audience', () => {
  const f = rehearsal();
  for (const mutate of [
    i => { i.scope.companyId = 'different'; }, i => { i.scope.locationId = 'other'; },
    i => { i.setupRevision = ref(50); }, i => { i.followUp.ownerId = 'replacement'; },
    i => { i.answering = answering(i.coverageMode, 'unanswered'); },
    i => { i.followUp.inboxRef = ref(51); }, i => { i.journeyRef = ref(42); }, i => { i.dealRef = ref(43); },
  ]) {
    const input = proposal();
    mutate(input);
    assert.equal(reviewPilotActivation(rehearsal(input).plan, f.record, f.context), null);
  }
  const other = rehearsal(proposal('AlwaysOn'));
  assert.equal(pilotDeploymentId(f.plan), pilotDeploymentId(other.plan));
  assert.equal(reviewPilotActivation(other.plan, f.record, f.context), null);
  for (const patch of [{ reportRef: ref(55) }, { noticeRef: ref(56) }, { revision: 'e'.repeat(40) },
    { operatorRef: ref(57) }]) assert.equal(reviewPilotActivation(f.plan, f.record, { ...f.context, ...patch }), null);
});

test('the reviewed activation retains the exact intake, approved start and original permission', () => {
  const fresh = rehearsal();
  fresh.record.intake.permission.observedAt++;
  assert.ok(fresh.review());
  for (const mutate of [
    x => { x.creation.signatureAtCreation = false; },
    x => { x.permission.status = 'withdrawn'; },
    x => { x.confirmation.window.until--; x.submission.window.until--; },
    x => { x.confirmation.choice.owner.role = x.submission.choice.owner.role = 'Owner'; },
    x => { x.permission.operatorRef = x.confirmation.operatorRef = ref(301); },
    x => { x.creation.entryRef = x.submission.entryRef = ref(302); },
    x => { x.permission.permissionRef = x.submission.permissionRef = ref(303); },
  ]) {
    const f = rehearsal();
    mutate(f.record.intake);
    assert.equal(f.review(), null);
  }
});

test('reread, stage, signed decision, activation and final conditional write each fail closed', () => {
  for (const mutate of [
    x => { x.signed.version = 'historical'; }, x => { x.verified.artifact = x.signed; },
    x => { x.verified.artifact.reportRef = ref(90); }, x => { x.verified.verifiedAt = x.staged.stagedAt + 1; },
    x => { x.verified.verifiedAt++; }, x => { x.staged.stagedAt++; }, x => { x.staged.restoredAt++; },
    x => { x.staged.status = 'active'; }, x => { x.staged.evidenceRef = ref(90); },
    x => { x.staged.restoredAt = x.staged.observedAt + 1; }, x => { x.approval.recordedAt += 400000; },
    x => { x.approval.signature = x.activation.signature; }, x => { x.line.mainRef = ref(58); },
    x => { x.line.source = 'write_response'; }, x => { x.line.readbackRef = ref(91); },
    x => { x.activation.signature = x.approval.signature; }, x => { x.commit.status = 'pending'; },
    x => { x.commit.version--; }, x => { x.commit.activationRef = ref(38); },
    x => { x.origin.startedAt--; }, x => { x.origin.activationRef = ref(71); }, x => { x.origin.rowId = '2'; },
    x => { x.commit.startedAt++; }, x => { x.origin.source = 'write_response'; },
    x => { x.commit.startedAt = x.activation.recordedAt - 1; }, x => { x.commit.startedAt += 300000; },
  ]) {
    const f = rehearsal();
    mutate(f.record);
    assert.equal(f.review(), null);
  }
});

test('even valid operator signatures cannot skip a stage, cross targets, reuse the predecessor or backdate a route', () => {
  for (const change of [
    (a, b) => { a.action = 'revoke'; }, (a, b) => { a.expected_deployment_version++; },
    (a, b) => { b.deployment_id = 'different'; }, (a, b) => { b.approval_event_key = 'approval_' + ref(66); },
    (a, b) => { b.expected_deployment_version--; }, (a, b) => { b.configuration_version_id = ref(39); },
    (a, b) => { b.route_observed_at = a.evidence_observed_at; },
    (a, b) => { b.requested_at = a.requested_at; },
  ]) {
    const f = rehearsal();
    const { approval: a, activation: b } = f.record;
    change(a.intent, b.intent);
    a.signature = approvalIntentSignature(a.intent, f.context.verificationKey);
    b.signature = activationIntentSignature(b.intent, f.context.verificationKey);
    assert.equal(f.review(), null);
  }
});
