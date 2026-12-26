'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { activationIntentSignature, approvalIntentSignature } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control');
const { isPilotActivation, reviewPilotActivation, pilotDeploymentId } = require('../lib/pilot-activation');
const { pilotCallbackDue } = require('../lib/pilot-callback-clock');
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

test('office settings and caller exits cannot substitute for a verified handoff on any schedule', () => {
  for (const mode of ['AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours']) {
    for (const priority of mode === 'NoAnswerOverflowOnly' ? ['unanswered'] : ['first', 'unanswered']) {
      for (const notify of [false, true]) {
        const input = proposal(mode);
        input.answering = answering(mode, priority);
        if (!notify) input.followUp.inboxRef = null;
        const f = rehearsal(input);
        const result = f.review();
        assert.equal(result.liveAuthority, false);
        assert.equal(Object.hasOwn(result, 'office'), false);
        assert.equal(Boolean(f.record.checks.office.inbox), notify);
        delete f.record.checks.office;
        assert.equal(f.review(), null);
      }
    }
  }
});

test('even a signed rehearsal must prove one saved request reached both authorized office roles', () => {
  for (const change of [
    (p, s) => { p.callRef = s.probes[0].callRef; }, // Picked up by staff.
    (p, s) => { p.firstSavedAt = s.stagedAt; },
    (p, s) => { p.connection.connectedAt = s.probes.find(x => x.callRef === p.callRef).validUntil; },
    (p, s) => { p.connection.observedAt = s.restoredAt; },
    p => { p.connection.source = 'offer'; }, p => { p.connection.callRef = ref(99); },
    p => { p.connection.connectedAt = p.firstSavedAt + 1; },
    p => { p.connection.endedAt = p.saveVerifiedAt - 1; },
    p => { p.connection.observedAt = p.connection.endedAt - 1; },
    p => { p.connection.evidenceRef = p.owner.evidenceRef; },
    (p, s) => { p.owner.observedAt = s.restoredAt; },
    p => { p.signedRef = ref(89); }, p => { p.routeRef = ref(90); },
    p => { p.source = 'configured'; }, p => { p.requestRef = p.assignmentRef; },
    p => { p.dueAt++; }, p => { p.staffedThrough = p.firstSavedAt; },
    p => { p.saveVerifiedAt = p.firstSavedAt - 1; }, p => { p.backup = null; },
    p => { p.owner.observedAt = p.saveVerifiedAt - 1; },
    p => { p.backup.observerId = p.owner.observerId; },
    p => { p.backup.requestRef = ref(91); }, p => { p.owner.assignmentRef = ref(92); },
    p => { p.owner.evidenceRef = p.backup.evidenceRef; },
    p => { p.backup.visibleAt = p.dueAt + 1; p.backup.observedAt = p.backup.visibleAt; },
    p => { p.backup.evidenceRef = p.callRef; }, p => { p.owner.evidenceRef = ref(32); }, // Report audience.
    p => { p.owner.body = 'unexpected'; },
    p => { p.inbox = null; }, p => { p.inbox.outcome = 'sent'; },
    p => { p.inbox.inboxRef = ref(92); }, p => { p.inbox.requestRef = ref(91); },
    p => { p.inbox.assignmentRef = ref(92); }, p => { p.inbox.callRef = ref(91); },
    p => { p.owner.signedRef = ref(90); }, p => { p.backup.callRef = ref(91); },
    p => { p.inbox.submittedAt = p.saveVerifiedAt; }, p => { p.inbox.at = p.inbox.submittedAt - 1; },
    p => { p.inbox.receiptRef = p.assignmentRef; },
  ]) {
    const f = rehearsal(proposal(), evidence => change(evidence.office, evidence.setup));
    assert.equal(f.review(), null, String(change));
  }
  const queueOnly = proposal();
  queueOnly.followUp.inboxRef = null;
  const extra = rehearsal(queueOnly, x => { x.office.inbox = rehearsal().record.checks.office.inbox; });
  assert.equal(extra.review(), null);
  const other = proposal();
  other.scope.companyId = 'shop-B';
  const swapped = rehearsal(proposal(), x => { x.office = rehearsal(other).record.checks.office; });
  assert.equal(swapped.review(), null);
});

test('an offer with no independently observed connection cannot prove office delivery', () => {
  const f = rehearsal(proposal(), x => { delete x.office.connection; });
  assert.equal(f.review(), null);
});

test('a late save cannot move a daytime overflow rehearsal onto the next shift', () => {
  const plan = rehearsal().plan;
  const f = rehearsal(proposal(), ({ office: p }) => {
    const delay = 7 * 3600000; // Friday at 11 moved past the 17:00 close.
    for (const field of ['firstSavedAt', 'saveVerifiedAt', 'staffedThrough']) p[field] += delay;
    p.dueAt = pilotCallbackDue(plan, p.firstSavedAt, p.staffedThrough);
    for (const read of [p.owner, p.backup]) {
      read.visibleAt += delay;
      read.observedAt += delay;
    }
    p.inbox.submittedAt += delay;
    p.inbox.at += delay;
    p.connection.endedAt += delay;
    p.connection.observedAt += delay;
  });
  assert.equal(f.review(), null);
});

test('each independent office receipt must belong to the same shop even when local references match', () => {
  const other = proposal();
  other.scope.companyId = 'shop-B';
  const foreign = rehearsal(other).record.checks.office;
  for (const key of ['connection', 'owner', 'backup', 'inbox']) {
    const f = rehearsal(proposal(), ({ office }) => {
      assert.equal(foreign.requestRef, office.requestRef);
      assert.equal(foreign.assignmentRef, office.assignmentRef);
      office[key] = structuredClone(foreign[key]);
    });
    assert.equal(f.review(), null, key);
  }
});

test('the original independent office receipts remain pinned after approval', () => {
  const f = rehearsal();
  f.record.checks.office.backup.evidenceRef = ref(86);
  assert.equal(f.review(), null);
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
  fresh.record.intake.issuance.observedAt++;
  assert.ok(fresh.review());
  const otherIssue = rehearsal();
  otherIssue.record.intake.issuance.expiresAt++;
  otherIssue.context.expectedIssue.expiresAt++;
  assert.equal(otherIssue.review(), null);
  fresh.context.expectedIssue.form.formRef = ref(99);
  assert.equal(fresh.review(), null);
  for (const mutate of [
    x => { delete x.issuance; },
    x => { x.issuance.status = 'withdrawn'; },
    x => { x.issuance.fields.restrictions.automaticConversion = true; },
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
