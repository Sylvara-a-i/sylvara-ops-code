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
  assert.equal(gates.revision, 5);
  for (const profile of [require('../release-contract.json'), require('../setup-journey-release-contract.json'),
    require('../free-test-journey-core-v1-release-contract.json')]) {
    // Each generated manifest must bind the authoritative product revision.
    const path = 'docs/product/free-revenue-leak-test-release-contract.json';
    assert.equal(profile.contract_files.filter(file => file === path).length, 1);
  }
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
  assert.ok(candidate.evidence.includes('independently_verified_mailbox_receipt'));
  assert.ok(gates['v0.4'].required.includes('corrected_callback_and_real_inbox_receipt'));
  assert.ok(gates['v0.4'].required.includes('three_timed_demonstrations_on_device'));
  assert.ok(gates['v0.4'].required.includes('separate_prospect_participation_approval'));
  assert.deepEqual(product.shared_call_runtime.engagement_types, ['free_test', 'paid_service']);
  assert.equal(product.production_scope.traffic_activation_allowed, false);
  assert.deepEqual(gates['v1.0'].eligible_origins, ['reviewed_free_test', 'direct_paid']);
  assert.ok(gates['v1.0'].required.includes('billing_webhook_contained_or_verified_sync_only'));
  assert.equal(gates.exclusive_effect.conditional_zcql_is_sufficient, false);
  assert.equal(gates.exclusive_effect.claims_storage_engine_overlap, false);
});

test('each assisted or paid choice pins one priority without expanding older approval', () => {
  const policy = gates.coverage_policy;
  assert.equal(policy.revision, 'assisted_and_launch_v2');
  assert.equal(gates['v0.5'].initial_coverage_scope, 'engineering_check_only');
  for (const release of ['v0.5', 'v1.0']) assert.equal(gates[release].coverage_policy, policy.revision);
  assert.deepEqual(Object.keys(policy.choices), gates['v0.5'].authorized_coverage);
  for (const [mode, priorities] of Object.entries(policy.choices)) {
    assert.deepEqual(priorities, mode === 'NoAnswerOverflowOnly' ? ['unanswered'] : ['first', 'unanswered']);
  }
  assert.equal(policy.combined_office_priority, 'unanswered');
  assert.deepEqual(policy.overflow_conditions, ['no_answer', 'busy', 'either']);
  assert.equal(policy.schedule_change_resets_limits, false);
  assert.equal(policy.priority_change_resets_limits, false);
  assert.equal(policy.automatic_fallback_to_unverified_choice, false);
  assert.ok(policy.line_specific_proof.includes('restoration_and_next_call_outcome'));
});

test('only accepted monthly Launch terms can progress to manual paid review', () => {
  const { capabilities, capability_names: names, commercial_review: review } = gates['v1.0'];
  assert.deepEqual(Object.keys(names), capabilities);
  assert.deepEqual(Object.values(names), [
    'Flexible Coverage', 'Spam Filtering', 'Calendar Booking', 'CRM Integration',
    'Job Screening', 'Call Transfers', 'Callback Reviews', 'Monthly Performance Report',
  ]);
  assert.deepEqual(review, {
    eligible_plan: 'Launch', basis: 'per_location', frequency: 'monthly', meter: 'connected_ai_conversation',
    aggregate_before_pricing: true, requires: ['distinct_accepted_terms', 'verified_paid_start',
      'original_location_activation_and_policy', 'separate_setup_agreement', 'independent_period_readback',
      'manual_invoice_and_usage_review'],
    renewal: 'retain_accepted_base_allowance_and_rate', coverage_changes_price: false,
    setup_changes_recurring_price: false, automatic_upgrade: false, automatic_posting: false,
  });
});

test('only paid Launch requires one independently verified calendar and CRM pairing', () => {
  const launch = gates['v1.0'];
  assert.deepEqual(gates.receipts, {
    previous_revision: 4, previous_scope: 'historical_only', allow_automatic_promotion: false,
  });
  assert.deepEqual(launch.capabilities, [
    'coverage', 'spam_review', 'calendar_booking', 'crm_integration',
    'qualification', 'warm_transfer', 'managed_review', 'monthly_performance_report',
  ]);
  assert.deepEqual(launch.appointments, {
    supported_pairings: 1,
    enabled_by_default: false,
    eligible_work: 'approved_routine_only',
    requires: [
      'current_location_rules_and_permission',
      'confirmed_customer_property_job_and_corrected_contact',
      'current_availability_explicit_selection_and_recheck',
      'exclusive_slot_and_request_claim',
      'conditional_crm_save_preserving_office_edits',
      'independent_appointment_and_linked_crm_readback',
    ],
    partial_or_unknown: 'office_reconciliation_without_promise_or_replay',
  });
  assert.deepEqual(launch.eligible_origins, ['reviewed_free_test', 'direct_paid']);
  for (const criterion of [
    'both_paid_origins_and_explicit_terms_acceptance',
    'independent_company_configuration_without_redeployment',
    'concurrent_companies_and_isolated_rollback',
    'configured_route_verified_per_coverage_mode',
    'reversible_call_classification_separate_from_usage',
    'one_verified_appointment_and_linked_crm_record',
    'conflicting_slot_and_partial_save_recovery',
    'transfer_fallback_and_office_acknowledgment',
    'office_owner_backup_and_overdue_recovery',
    'approved_rule_change_retest_and_recurrence_review',
    'monthly_owner_review_with_verified_outcomes_and_unknowns',
    'one_private_performance_report_for_the_agreed_period',
    'billing_webhook_contained_or_verified_sync_only',
    'subscription_usage_invoice_and_books_reconciliation',
    'private_reporting_and_support_cost_review',
    'cancellation_offboarding_and_service_restoration',
    'separate_paid_customer_activation',
  ]) assert.ok(launch.required.includes(criterion), criterion);
  assert.deepEqual(gates.deferred, ['public Form 1', 'public Bookings', 'general calendar synchronization',
    'client portal', 'automatic usage posting', 'automated outreach']);
  const profiles = product.shared_call_runtime.capability_profiles;
  for (const profile of profiles.filter(p => p.engagement_type === 'paid_service')) {
    assert.equal(profile.runtime_activation_allowed, false);
    assert.equal(profile.billing_mode, 'disabled');
  }
  assert.ok(product.out_of_scope.includes('booking')); // The existing installation cannot grant a paid capability.
});

test('the monthly report reuses the paid office review without enabling delivery or widening the test', () => {
  assert.deepEqual(gates['v1.0'].monthly_performance_report, {
    source: 'managed_review',
    scope: 'one_location_one_agreed_period',
    requires: [
      'distinct_accepted_calls_and_reconciled_reasons',
      'eligible_requests_and_bookings_by_source',
      'open_closed_overdue_and_unknown_outcomes',
      'current_jobs_repeats_and_likely_spam',
      'backup_intervention_and_approved_change_history',
      'retest_recurrence_and_next_action',
      'independent_send_receipt_and_inspection_evidence',
    ],
    missing_payment_evidence: 'unknown',
    delivery_enabled: false,
  });
  for (const release of ['v0.4', 'v0.5']) {
    assert.equal(gates[release].monthly_performance_report, undefined);
  }
});

test('callback trials and private demonstrations have no appointment authority', () => {
  const pilot = gates['v0.5'];
  assert.equal(gates['v0.4'].booking_allowed, false);
  assert.equal(pilot.booking_allowed, false);
  assert.deepEqual(pilot.authorized_coverage, [
    'AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours',
  ]);
  assert.deepEqual(pilot.schedule_selection, {
    plans_per_test: 1, selection_activates_route: false, earlier_approvals_authorize_new_modes: false,
    combined_requires_both_paths: true, unanswered_requires_staff_ring_proof: true,
    first_answer_proves_missed_call: false,
  });
  for (const required of ['signed_schedule_and_independent_line_specific_checks',
    'separate_office_owner_and_verified_nonreturning_fallback',
    'separate_observed_route_and_unique_request_attribution']) assert.ok(pilot.required.includes(required));
  assert.equal(pilot.initial_coverage, pilot.authorized_coverage[0]);
  assert.equal(pilot.additional_coverage_requires_provider_timing_and_restoration, true);
  assert.ok(pilot.required.includes('distinct_connected_calls_including_repeats_and_spam'));
  assert.ok(pilot.required.includes('repeat_issue_link_and_accountable_callback_list'));
  assert.ok(pilot.required.includes('staff_outcomes_unknowns_and_comparable_results_review'));
  const [trial] = product.shared_call_runtime.capability_profiles;
  assert.equal(trial.engagement_type, 'free_test');
  assert.ok(trial.prohibited_capabilities.includes('booking'));
  assert.equal(trial.billing_mode, 'none');
  assert.equal(product.commercial_boundary.ends_on_first_limit, true);
  assert.equal(product.commercial_boundary.paid_acceptance_separate, true);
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
