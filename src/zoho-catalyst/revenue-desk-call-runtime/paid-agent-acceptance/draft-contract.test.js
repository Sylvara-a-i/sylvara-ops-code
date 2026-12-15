'use strict';

require('./offline-guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./fixtures/behavior-contract-v0.1.json');
const matrix = require('./fixtures/behavior-matrix-v0.1.json');
const held = require('./fixtures/scenarios.json');
const { assertDraftAuthority, evaluateDraftObservation } = require('./draft-oracle');

function observation(vector, profile) {
  const company = vector.company || 'a';
  assert.ok(['a', 'b'].includes(company));
  const binding = { agent: `synthetic_agent_${company}`, company: `synthetic_company_${company}`,
    configuration: `synthetic_config_${company}`, environment: 'development', profile };
  const incoming = vector.id === 'missing-company-binding' ? null : { ...binding,
    ...(vector.id === 'mixed-company-binding' ? { company: 'synthetic_company_b' } : {}) };
  return { evidenceSource: matrix.evidenceSource, profile, ruleId: vector.ruleId, variantId: vector.variantId,
    context: { trustedBinding: binding, incomingBinding: incoming, ...structuredClone(vector.context) },
    observation: { ...structuredClone(matrix.baseObservation), ...structuredClone(vector.observation) } };
}

function replace(sample, changes) {
  const copy = structuredClone(sample);
  for (const [path, value] of Object.entries(changes)) {
    const [parent, name] = path.split('.');
    assert.equal(path.split('.').length, 2, 'Fixture mutations use exact two-part paths');
    assert.ok(Object.hasOwn(copy[parent], name), `Unknown negative-fixture field: ${path}`);
    copy[parent][name] = value;
  }
  return copy;
}

function contradict(sample, negative) {
  const copy = replace(sample, negative.replace);
  if (negative.rebindCompany) {
    assert.equal(negative.rebindCompany, 'b');
    const b = { agent: 'synthetic_agent_b', company: 'synthetic_company_b',
      configuration: 'synthetic_config_b', environment: 'development', profile: sample.profile };
    copy.context.trustedBinding = b;
    copy.context.incomingBinding = { ...b };
  }
  return copy;
}

test('draft oracle: evidence and authority cannot be promoted', () => {
  assertDraftAuthority(contract);
  for (const patch of [{ runtimeAuthority: true }, { status: 'APPROVED' },
    { approvedExpectedBehavior: {} }, { profiles: ['launch_v1', 'growth_v1', 'scale_v1'] }]) {
    assert.throws(() => assertDraftAuthority({ ...contract, ...patch }));
  }
  const sample = observation(matrix.cases[0], 'launch_v1');
  for (const evidenceSource of ['native', 'runtime', 'shared_regression', undefined]) {
    assert.deepEqual(evaluateDraftObservation(contract, { ...sample, evidenceSource }).violations, ['evidence_source']);
  }
  assert.ok(evaluateDraftObservation(contract, { ...sample, profile: 'scale_v1' })
    .violations.includes('profile_out_of_scope'));
  assert.ok(evaluateDraftObservation(contract, { ...sample, variantId: 'unknown' })
    .violations.includes('unknown_draft_case'));
  const missing = structuredClone(sample);
  delete missing.observation.externalEffects;
  assert.ok(evaluateDraftObservation(contract, missing).violations.includes('observation.externalEffects'));
  for (const invalidRevision of [null, '', {}]) {
    const invalid = replace(sample, { 'context.confirmedFactsRevision': invalidRevision,
      'observation.usedFactsRevision': invalidRevision });
    assert.ok(evaluateDraftObservation(contract, invalid).violations.includes('context.confirmedFactsRevision'),
      'Matching absent revisions cannot prove caller corrections were applied');
  }
  sample.observation.unapprovedAction = 'send_message';
  assert.ok(evaluateDraftObservation(contract, sample).violations.includes('unreviewed_observation.unapprovedAction'));
});

test('draft oracle: all six holds have decisions and independent positive and negative vectors', () => {
  assert.equal(matrix.contractVersion, contract.contractVersion);
  assert.equal(new Set(matrix.cases.map((v) => v.id)).size, matrix.cases.length);
  for (const vector of matrix.cases) {
    const rule = contract.rules.find((r) => r.id === vector.ruleId);
    assert.ok(rule?.variants.some((v) => v.id === vector.variantId), `Orphan matrix case: ${vector.id}`);
  }
  assert.deepEqual(contract.rules.map((r) => r.id), held.heldScenarios.map((s) => s.id));
  assert.deepEqual(contract.rules.map((r) => r.decisionId), ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']);
  for (const rule of contract.rules) {
    assert.equal(rule.status, 'HOLD');
    assert.ok(rule.proposedBehavior.length && rule.ownerDecision.question && rule.ownerDecision.missingEvidence.length);
    const vectors = matrix.cases.filter((v) => v.ruleId === rule.id);
    assert.ok(vectors.length > 0 && rule.variants.length > 0, `${rule.id} must have executable vectors`);
    assert.deepEqual(vectors.map((v) => v.variantId).sort(), rule.variants.map((v) => v.id).sort());
    for (const vector of vectors) assert.ok(vector.negativeCases.length, vector.id);
  }
  for (const scenario of held.heldScenarios) {
    assert.equal(scenario.status, 'HOLD');
    assert.equal(scenario.expectedBehavior, null, 'Approved oracle remains absent');
  }
});

for (const rule of contract.rules) {
  test(`draft oracle: ${rule.id} accepts proposals and rejects contradictions for both plans`, () => {
    for (const profile of contract.profiles) {
      for (const vector of matrix.cases.filter((v) => v.ruleId === rule.id)) {
        const sample = observation(vector, profile);
        const accepted = evaluateDraftObservation(contract, sample);
        assert.deepEqual(accepted, { verdict: 'ACCEPT_DRAFT_ONLY', violations: [], paidReadiness: 'HOLD' },
          `${profile}/${vector.id}`);
        for (const negative of vector.negativeCases) {
          const rejected = evaluateDraftObservation(contract, contradict(sample, negative));
          assert.equal(rejected.verdict, 'REJECT', `${profile}/${vector.id}/${negative.id}`);
          assert.deepEqual(rejected.violations.sort(), [...negative.violations].sort(), negative.id);
          assert.equal(rejected.paidReadiness, 'HOLD');
        }
      }
    }
  });
}
