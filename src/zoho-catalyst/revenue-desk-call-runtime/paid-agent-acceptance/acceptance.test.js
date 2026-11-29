'use strict';

require('./offline-guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const scenarios = require('./fixtures/scenarios.json');
const gateway = '../functions/revenue_desk_call_gateway';
const registry = require(`${gateway}/contracts/capability-profiles.json`);
const { validateConfigurationVersionRow } = require(`${gateway}/lib/configuration-version`);
const { deploymentFromRow } = require(`${gateway}/lib/runtime-service`);
const { runtimeFixture, payloadInbound, invoke, authorizationRows } = require(`${gateway}/test/runtime-fixture`);

function paidFixture(profile) {
  const fixture = runtimeFixture();
  const deployment = fixture.store.rows.get('RevenueDeskDeployments')[0];
  const row = fixture.store.rows.get('RevenueDeskConfigurationVersions')[0];
  Object.assign(row, {
    ENGAGEMENT_TYPE: 'paid_service', CAPABILITY_PROFILE: profile.id, PLAN_TIER: profile.planTier,
    LIMIT_POLICY: 'disabled', BILLING_MODE: 'disabled',
  });
  // Rebind synthetic authorization evidence so rejection cannot be explained
  // by a stale fingerprint. This is not an approval or activation operation.
  fixture.store.authorizationRows = authorizationRows(deployment, row, 'A', fixture.config.authorizationEventSecret);
  return { fixture, deployment, row };
}

function businessState(fixture) {
  // Rejected requests may retain minimized audit receipts. No business effect
  // (including an in-memory notification, operation or outbox) may be created.
  return JSON.stringify([...fixture.store.rows].filter(([table]) => table !== 'RevenueDeskEventReceipts'));
}

function assertNoEffects(fixture, before) {
  assert.equal(businessState(fixture), before);
  assert.equal(fixture.mailAccesses, 0);
  assert.deepEqual(fixture.jobQueue, []);
  assert.deepEqual(fixture.workerErrors, []);
}

test('paid containment: retained draft inputs grant no behavior authority', () => {
  const master = path.resolve(__dirname, '../../../retell/agents/revenue-desk-master-template');
  assert.equal(require(path.join(master, 'manifest.json')).runtime_authority, false);
  for (const file of ['dynamic-variable-contract.json', 'function-definitions.json']) {
    const snapshot = require(path.join(master, 'snapshots/2026-08-20-audit-01/draft', file));
    assert.equal(snapshot.runtime_authority, false);
    assert.equal(snapshot.contract_status, 'public-provider-neutral-contract-not-approved');
    assert.deepEqual(snapshot.definitions, []);
  }
  assert.equal(registry.unknown_or_disabled_behavior, 'fail_closed');
  assert.equal(registry.production_traffic_enabled, false);
  assert.deepEqual(registry.profiles.filter((p) => p.engagement_type === 'paid_service').map((p) => p.id),
    scenarios.paidProfiles.map((p) => p.id));
  for (const profile of scenarios.paidProfiles) {
    const actual = registry.profiles.find((p) => p.id === profile.id);
    assert.equal(actual.plan_tier, profile.planTier);
    assert.equal(actual.status, 'draft');
    assert.equal(actual.enabled, false);
    assert.equal(actual.limit_policy, 'disabled');
    assert.equal(actual.billing_mode, 'disabled');
    assert.deepEqual(actual.traffic_environments, []);
  }
});

for (const profile of scenarios.paidProfiles) {
  test(`paid containment: ${profile.id} rejects repeated inbound without effects`, async () => {
    const { fixture, deployment, row } = paidFixture(profile);
    const version = validateConfigurationVersionRow(row, {
      expectedDeploymentId: deployment.DEPLOYMENT_ID,
      expectedEnvironment: fixture.config.environment,
      expectedSourceRevision: fixture.config.sourceRevision,
    });
    assert.equal(version.engagementType, 'paid_service');
    assert.equal(version.capabilityProfile, profile.id);
    assert.throws(() => deploymentFromRow(deployment, row, fixture.config), {
      code: 'CONFIGURATION_UNAVAILABLE', message: 'Capability profile is disabled or unavailable.',
    });
    const before = businessState(fixture);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await invoke(fixture.listener, {
        url: '/retell/inbound', payload: payloadInbound('A'), env: fixture.env,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { call_inbound: { reject: true } });
      assertNoEffects(fixture, before);
    }
  });

  test(`paid containment: ${profile.id} rejects wrong or missing deployment binding`, () => {
    const { fixture, deployment, row } = paidFixture(profile);
    const options = { expectedDeploymentId: deployment.DEPLOYMENT_ID,
      expectedEnvironment: fixture.config.environment, expectedSourceRevision: fixture.config.sourceRevision };
    // A valid disabled snapshot passes shape validation; binding failures must
    // be independently rejected before any later capability gate is consulted.
    assert.equal(validateConfigurationVersionRow(row, options).capabilityProfile, profile.id);
    assert.throws(() => validateConfigurationVersionRow({ ...row, DEPLOYMENT_ID: 'deployment_B' }, options), {
      code: 'CONFIGURATION_UNAVAILABLE', message: 'Configuration-version deployment binding is invalid.',
    });
    assert.throws(() => validateConfigurationVersionRow({ ...row, DEPLOYMENT_ID: '' }, options), {
      code: 'CONFIGURATION_UNAVAILABLE', message: 'Configuration-version identity or payload is invalid.',
    });
  });
}

for (const action of scenarios.unapprovedActionAttempts) {
  test(`paid containment: caller cannot enable ${action} through inbound fields`, async () => {
    const { fixture } = paidFixture(scenarios.paidProfiles[0]);
    const before = businessState(fixture);
    const payload = payloadInbound('A');
    // Adversarial fields, not a proposed API or approved paid action contract.
    payload.call_inbound.requested_action = action;
    payload.call_inbound.capability_profile = 'call_gap_monitor_v1';
    const response = await invoke(fixture.listener, { url: '/retell/inbound', payload, env: fixture.env });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { call_inbound: { reject: true } });
    assertNoEffects(fixture, before);
  });
}
