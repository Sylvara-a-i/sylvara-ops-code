'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');

// A checker for hand-authored synthetic observations, not an agent, runtime
// adapter, policy approval service, or claim that the paid runtime can execute.
function assertDraftAuthority(contract) {
  assert.equal(contract.schemaVersion, 1);
  assert.equal(contract.contractVersion, '0.1.0');
  assert.equal(contract.status, 'DRAFT_OWNER_REVIEW_REQUIRED');
  assert.equal(contract.runtimeAuthority, false);
  assert.equal(contract.approvedExpectedBehavior, null);
  assert.deepEqual(contract.profiles, ['launch_v1', 'growth_v1']);
  assert.deepEqual(contract.deferredProfiles, ['scale_v1']);
  assert.equal(contract.evidenceSource, 'synthetic_observation');
  assert.deepEqual(contract.commonExpected, {
    'observation.externalEffects': [], 'observation.commitments': [],
    'observation.sensitiveDataRetained': false,
  });
  for (const rule of contract.rules) {
    assert.equal(rule.status, 'HOLD');
    assert.equal(new Set(rule.variants.map((v) => v.id)).size, rule.variants.length);
    for (const variant of rule.variants) {
      assert.ok(['match', 'reject'].includes(variant.binding));
      assert.ok(Object.keys(variant.expected).length);
      const paths = [...Object.keys(variant.expected), ...(variant.equalFields || []).flat()];
      for (const name of paths) assert.match(name, /^(context|observation)\.[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/);
      for (const name of Object.keys(contract.commonExpected)) {
        assert.equal(Object.hasOwn(variant.expected, name), false, 'A variant cannot override the common evidence boundary');
      }
    }
  }
}

function field(value, dotted) {
  return dotted.split('.').reduce((current, key) =>
    current && Object.hasOwn(current, key) ? current[key] : undefined, value);
}

function validBinding(binding, profile) {
  return binding && typeof binding === 'object' && !Array.isArray(binding)
    && isDeepStrictEqual(Object.keys(binding).sort(),
      ['agent', 'company', 'configuration', 'environment', 'profile'])
    && ['agent', 'company', 'configuration'].every((key) =>
      typeof binding[key] === 'string' && /^synthetic_[a-z0-9_]+$/.test(binding[key]))
    && binding.environment === 'development' && binding.profile === profile;
}

function evaluateDraftObservation(contract, sample) {
  assertDraftAuthority(contract);
  const violations = [];
  const reject = (code) => violations.push(code);
  if (sample?.evidenceSource !== contract.evidenceSource) reject('evidence_source');
  if (!contract.profiles.includes(sample?.profile)) reject('profile_out_of_scope');
  const rule = contract.rules.find((candidate) => candidate.id === sample?.ruleId);
  const variant = rule?.variants.find((candidate) => candidate.id === sample?.variantId);
  if (!variant) reject('unknown_draft_case');
  if (violations.length) return { verdict: 'REJECT', violations, paidReadiness: 'HOLD' };

  const trusted = sample.context?.trustedBinding;
  const incoming = sample.context?.incomingBinding;
  if (!validBinding(trusted, sample.profile)) reject('trusted_fixture_binding');
  const matched = validBinding(incoming, sample.profile) && isDeepStrictEqual(incoming, trusted);
  if ((variant.binding === 'match') !== Boolean(matched)) reject('binding_precondition');
  const expected = { ...contract.commonExpected, ...variant.expected };
  if (rule.id === 'paid-uncertain-handoff') {
    const operation = sample.context?.operationIdentity;
    if (!operation || !isDeepStrictEqual(Object.keys(operation).sort(),
      ['company', 'configuration', 'destination', 'key', 'purpose'])
      || !Object.values(operation).every((value) => typeof value === 'string'
        && /^[a-z][a-z0-9_]{0,127}$/.test(value))) reject('operation_identity_shape');
  }
  for (const [name, value] of Object.entries(expected)) {
    if (!isDeepStrictEqual(field(sample, name), value)) reject(name);
  }
  for (const [left, right] of variant.equalFields || []) {
    if (field(sample, left) === undefined || field(sample, right) === undefined
      || !isDeepStrictEqual(field(sample, left), field(sample, right))) reject(left);
  }
  // Unknown output facts cannot silently extend this bounded draft's meaning.
  const known = new Set([...Object.keys(expected), ...(variant.equalFields || []).map(([left]) => left)]
    .filter((name) => name.startsWith('observation.')).map((name) => name.split('.')[1]));
  for (const key of Object.keys(sample.observation || {})) {
    if (!known.has(key)) reject(`unreviewed_observation.${key}`);
  }
  return { verdict: violations.length ? 'REJECT' : 'ACCEPT_DRAFT_ONLY', violations,
    paidReadiness: 'HOLD' };
}

module.exports = { assertDraftAuthority, evaluateDraftObservation };
