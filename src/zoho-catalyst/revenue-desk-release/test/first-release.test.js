'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { assessExclusiveEffect } = require('../lib/exclusive-effect-proof');
const product = require('../../../../docs/product/free-revenue-leak-test-release-contract.json');
const installation = require('../free-test-journey-core-v1-release-contract.json').installation_scope;
const gates = product.release_acceptance;

test('first assisted release keeps public routes closed and preserves the original installation boundary', () => {
  const core = product.deployment_profiles['free-test-journey-core-v1'];
  const { acceptance } = installation;
  const assisted = gates['v0.5'].entry;
  assert.equal(assisted, 'assisted Form 1');
  assert.deepEqual(installation.forms.form1.required_paths, ['assisted']);
  assert.deepEqual(installation.forms.form1.retained_closed_paths, ['public']);
  assert.equal(installation.forms.exact_physical_surface_count, 3);
  assert.deepEqual(acceptance.mandatory_paths.filter(p => p.includes('Form 1')), [assisted]);
  assert.deepEqual(core.mandatory_journey.filter(p => p.includes('Form 1')), [assisted]);
  for (const list of [acceptance.deferred_paths, core.excluded_from_current_acceptance, gates.deferred]) {
    assert.ok(list.includes('public Form 1'));
  }
  assert.equal(acceptance.approval_requires_valid_form2_evidence, true);
  assert.equal(core.form2.submission_can_activate, false);
  assert.equal(gates.assisted_setup_write.default_enabled, false);
  assert.equal(gates.assisted_setup_write.may_activate_route, false);
  assert.equal(gates.assisted_setup_write.ambiguous_outcome, 'hold_without_replay');
  assert.equal(product.commercial_boundary.elapsed_hours_from_activation, 168);
  assert.equal(product.commercial_boundary.connected_call_limit, 25);
  assert.equal(product.commercial_boundary.automatic_paid_conversion, false);
  assert.equal(gates['v0.5'].initial_coverage, 'AfterHoursOnly');
});

test('demo and paid criteria cannot enable traffic or promote a visit to a subscriber', () => {
  assert.equal(gates.grants_execution_authority, false);
  assert.equal(gates['v0.4'].enabled_by_default, false);
  assert.equal(gates['v0.4'].isolated_profile, 'sales_demo_v04');
  assert.equal(gates['v0.4'].requires_deal_or_subscription, false);
  const candidate = gates['v0.4'].native_candidate;
  assert.equal(gates.revision, 2);
  assert.equal(candidate.carrier, 'twilio_programmable_voice');
  assert.equal(candidate.agent, 'gpt-live-1.2');
  assert.equal(candidate.control_host, 'render');
  assert.equal(candidate.record_owner, 'zoho_catalyst');
  assert.equal(candidate.media, 'direct_sip_tls_srtp');
  assert.equal(candidate.pre_bridge_screening, 'required_until_direct_isolation_proven');
  assert.equal(candidate.conference_by_default, false);
  assert.equal(candidate.fallback_candidate, 'telnyx');
  assert.deepEqual(candidate.preserved_disabled, ['telnyx', 'retell']);
  assert.equal(candidate.enabled, false);
  assert.equal(candidate.auto_start_at_answer, false);
  assert.equal(candidate.automatic_provider_fallback, false);
  assert.ok(candidate.evidence.includes('signed_sip_event_and_single_use_server_owned_call_match'));
  assert.ok(candidate.evidence.includes('complete_notice_then_separate_single_digit_or_tested_alternative'));
  assert.ok(candidate.evidence.includes('pre_media_isolation_and_verified_company_policy_and_model'));
  assert.ok(candidate.evidence.includes('independent_carrier_and_session_closure_and_reconciled_usage'));
  assert.ok(candidate.evidence.includes('independent_final_callback_and_normal_hangup'));
  assert.ok(gates['v0.4'].required.includes('separate_prospect_participation_approval'));
  assert.deepEqual(product.shared_call_runtime.engagement_types, ['free_test', 'paid_service']);
  assert.equal(product.production_scope.traffic_activation_allowed, false);
  assert.deepEqual(gates['v1.0'].eligible_origins, ['reviewed_free_test', 'direct_paid']);
  assert.ok(gates['v1.0'].required.includes('billing_webhook_contained_or_verified_sync_only'));
  assert.equal(gates.exclusive_effect.conditional_zcql_is_sufficient, false);
  assert.equal(gates.exclusive_effect.claims_storage_engine_overlap, false);
});

// Synthetic evidence shapes exercise the comparator only. They never dispatch a
// contender or prove a hosted storage or delivery guarantee.
const hash = label => createHash('sha256').update('fixture/' + label).digest('hex');
function pair(primitive = 'unique_insert') {
  const expected = { scope: hash('scope'), operation: hash('notification'), baseline: hash('closed'),
    effect: hash('inbox-receipt'), reader: hash('auditor'), primitive };
  const { scope, operation, baseline, reader, effect } = expected;
  const clock = hash('common-clock');
  const sql = primitive === 'unique_insert';
  const winner = { scope, clock, operation, owner: hash('first'), worker: hash('A'), row: hash('slot'),
    dispatchCount: 1, dispatched: 1, firstResponse: 5, outcome: sql ? 'inserted' : 'Success',
    effectsDispatched: 1, effect, effectDispatchedAt: 8, ackLostAt: 9, effectAcknowledgment: 'lost' };
  const loser = { scope, clock, operation, effect, owner: hash('second'), worker: hash('B'),
    dispatchCount: 1, dispatched: 2, firstResponse: 4,
    outcome: sql ? 'duplicate_operation_key' : 'ConditionMismatch', effectsDispatched: 0 };
  const claim = { scope, clock, operation, owner: winner.owner, row: winner.row };
  const evidence = { scope, primitive, clock, attempts: [winner, loser],
    ownership: { ...claim, effect, reader, started: 6, finished: 7, claimCount: 1 },
    recovery: { ...claim, effect, worker: hash('reopened'), started: 10, finished: 11,
      effectsDispatched: 0, reconciled: true },
    readback: { ...claim, reader, started: 12, finished: 13, complete: true, claimCount: 1,
      durableStatus: 'reconciled', effectCount: 1, effect },
    restoration: { ...claim, reader, started: 14, finished: 15, baseline, inert: true, claimPreserved: true } };
  return { expected, evidence };
}

test('independent client overlap and a single recovered effect never claim engine overlap', () => {
  for (const primitive of ['unique_insert', 'conditional_item']) {
    const { expected, evidence } = pair(primitive);
    evidence.attempts.reverse();
    assert.deepEqual(assessExclusiveEffect(expected, evidence),
      { consistent: true, claimsStorageEngineOverlap: false });
  }
});

test('incomplete, conflicting, non-overlapping and replayed operations remain held', () => {
  const failures = [
    e => { e.scope = hash('different-deployment'); },
    e => { e.primitive = 'zcql_update'; },
    e => { e.attempts.length = 1; },
    e => { e.attempts[0] = null; },
    e => { e.attempts[1].clock = hash('other-worker-clock'); },
    e => { e.attempts[0].scope = hash('wrong-tenant'); },
    e => { e.attempts[1].effect = hash('wrong-recipient'); },
    e => { e.attempts[1].operation = hash('other-call'); },
    e => { e.attempts[1].dispatched = e.attempts[0].firstResponse; e.attempts[1].firstResponse = 8; },
    e => { e.attempts[1].worker = e.attempts[0].worker; },
    e => { e.attempts[0].dispatchCount = 2; },
    e => { e.attempts[1].outcome = 'inserted'; },
    e => { e.attempts[1].outcome = 'HTTP_409'; },
    e => { e.attempts[1].effectsDispatched = 1; },
    e => { e.attempts[1].effectDispatchedAt = 8; },
    e => { e.ownership.effect = hash('wrong-claim'); },
    e => { e.ownership.row = hash('different-row'); },
    e => { e.ownership.finished = e.attempts[0].effectDispatchedAt; },
    e => { e.attempts[0].ackLostAt = e.recovery.started; },
    e => { e.recovery.owner = e.attempts[1].owner; },
    e => { e.recovery.effect = hash('other-send'); },
    e => { e.recovery.worker = e.attempts[0].worker; },
    e => { e.recovery.effectsDispatched = 1; },
    e => { e.recovery.reconciled = false; },
    e => { e.readback.started = e.recovery.started; },
    e => { e.readback.owner = e.attempts[1].owner; },
    e => { e.readback.reader = e.attempts[0].worker; },
    e => { e.readback.durableStatus = 'pending'; },
    e => { e.readback.complete = false; },
    e => { e.readback.effect = hash('another-mailbox'); },
    e => { e.readback.effectCount = 0; },
    e => { e.readback.effectCount = 2; },
    e => { e.restoration.baseline = hash('other-route'); },
    e => { e.restoration.operation = hash('other-operation'); },
    e => { e.restoration.claimPreserved = false; },
    e => { delete e.restoration.finished; },
    e => { delete e.restoration; },
  ];
  for (const corrupt of failures) {
    const { expected, evidence } = pair();
    corrupt(evidence);
    assert.equal(assessExclusiveEffect(expected, evidence).consistent, false, String(corrupt));
  }
  const { expected, evidence } = pair('conditional_item');
  evidence.attempts[0].outcome = 'HTTP_200';
  assert.equal(assessExclusiveEffect(expected, evidence).consistent, false);
});
