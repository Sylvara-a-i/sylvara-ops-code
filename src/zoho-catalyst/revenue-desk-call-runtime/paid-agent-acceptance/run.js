'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');
const scenarios = require('./fixtures/scenarios.json');
const draftContract = require('./fixtures/behavior-contract-v0.1.json');
const draftMatrix = require('./fixtures/behavior-matrix-v0.1.json');
const { assertDraftAuthority } = require('./draft-oracle');
const root = path.resolve(__dirname, '../../../..');
const gatewayTests = '../functions/revenue_desk_call_gateway/test/';

// Exact selectors make removed or renamed regressions a failure, never a
// zero-test green result. These tests remain owned by their existing suites.
const groups = [
  {
    id: 'paid-containment', scope: 'paid-profile-containment', file: 'acceptance.test.js',
    names: [
      'paid containment: retained draft inputs grant no behavior authority',
      ...scenarios.paidProfiles.flatMap(({ id }) => [
        `paid containment: ${id} rejects repeated inbound without effects`,
        `paid containment: ${id} rejects wrong or missing deployment binding`,
      ]),
      ...scenarios.unapprovedActionAttempts.map((action) =>
        `paid containment: caller cannot enable ${action} through inbound fields`),
    ],
  },
  {
    id: 'shared-service-area', scope: 'shared-runtime-supporting-evidence',
    file: `${gatewayTests}service-area-resolution.test.js`,
    names: [
      'explicit approved ZIP can qualify without inventing city or needing a postal lookup',
      'exact city and state distinguish Kansas City KS from MO under explicit locality policy',
      'matching and conflicting pairs report postal consistency separately from coverage',
      'missing/new ZIP, stale/future/invalid-date index, timeout and corruption cannot reject callers',
    ],
  },
  {
    id: 'shared-disabled-tool', scope: 'shared-runtime-supporting-evidence',
    file: `${gatewayTests}service-area-tool.test.js`,
    names: [
      'shipped route stays disabled before SDK access, even with an activation-like environment variable',
      'model authority, cross-tenant metadata, wrong number, version and unsigned ownership are rejected',
    ],
  },
  {
    id: 'shared-tenant-and-replay', scope: 'shared-runtime-supporting-evidence',
    file: `${gatewayTests}acceptance.test.js`,
    names: [
      'acceptance: two synthetic clients remain isolated through resolution, call, notification, and correlation',
      'acceptance: replay produces no duplicate canonical call, count, or notification',
      'acceptance: cross-client metadata/number contamination fails before call or notification persistence',
    ],
  },
  {
    id: 'shared-handoff-and-authority', scope: 'shared-runtime-supporting-evidence',
    file: `${gatewayTests}unit.test.js`,
    names: [
      'handoff: missing confirmation and uncertain requests remain visible without a callable number',
      'handoff: provider or caller instructions cannot replace server-owned recipient or identity',
      'handoff: malformed new payload fails before provider use; legacy pending mail is held',
      'unit: Retell cannot assert confirmed, booked, or internal estimated revenue',
    ],
  },
  {
    id: 'shared-uncertain-effects', scope: 'shared-runtime-supporting-evidence',
    file: `${gatewayTests}runtime.test.js`,
    names: [
      'integration: engagement, capability, and immutable configuration identity cannot cross call ownership',
      'integration: stale Mail invocation becomes ambiguous in notification and call state without resending',
      'integration: a late Mail acceptance cannot override stale-send containment',
      'integration: gateway exposes only the three exact Advanced I/O routes',
    ],
  },
];
const draftGroup = {
  id: 'draft-contract-oracle', scope: 'draft-oracle-validation', file: 'draft-contract.test.js',
  names: [
    'draft oracle: evidence and authority cannot be promoted',
    'draft oracle: all six holds have decisions and independent positive and negative vectors',
    ...scenarios.heldScenarios.map(({ id }) =>
      `draft oracle: ${id} accepts proposals and rejects contradictions for both plans`),
  ],
};
const launchGroup = {
  id: 'launch-catch-handoff', scope: 'launch-normalized-intake-build', file: 'launch-catch-handoff.test.js',
  names: [
    'reads the current greeting for each call and preserves disclosure when named',
    'requires complete final intake and independent callback confirmation before sending',
    'only an exact office acknowledgment advances a sent handoff without resending',
    'a stale office receipt cannot confirm an appointment update',
    'unavailable urgent escalation ends unresolved without a second destination',
    'restricts the QA store to one Development handoff table',
    'prepares only the enrolled QA envelope under one durable handoff ID',
    'captures minimal intake and sends only to the bound destination',
    'replays an accepted request after closing and reopening the store',
    'concurrent requests across connections share a single invocation',
    'changed destination configuration intake or rule conflicts with the original request',
    'companies and distinct logical requests have independent operations',
    'missing or wrong bindings and caller overrides hold before capture',
    'unresolved or mismatched eligibility holds before capture',
    'unsupported actions and arbitrary intake instructions hold before capture',
    'lost acknowledgment after an effect stays ambiguous across restart',
    'a late final review response cannot resume a timed out claim',
    'a late handoff response cannot resume a timed out claim',
    'malformed or mismatched receipts stay ambiguous',
    'an expired claim cannot start a handoff',
    'uncertain claim readback holds across restart without invocation',
    'lost insert acknowledgment with exact ownership permits one invocation',
    'lost settlement acknowledgment or readback holds until accepted state is reread',
    'malformed durable claim or acceptance evidence cannot authorize an effect or success',
  ].map((name) => `launch build: ${name}`).concat([
    'Launch holds property entry details before storage, eligibility or delivery',
    'only the winning claim can invoke after an unchanged office decision',
    'an unavailable urgent destination discovered after capture stays unresolved',
    'a delayed eligibility read cannot extend the claim or start a late handoff',
  ]),
};
const phoneGroup = {
  id: 'launch-phone-admission', scope: 'synthetic-signed-input-no-media', file: 'launch-phone-admission.test.js',
  names: [
    'binds one signed inbound through one office claim and an independent acknowledgment',
    'withholds history if the office changes during carrier or receipt readback',
    'rejects unauthenticated ambiguous and unassigned input without a default agent',
    'requires one active approval and matching carrier evidence',
    'requires complete playback then exactly one later keypad assent',
    'reserves all identities once across concurrent calls and changed signatures',
    'rejects reuse of any one identity under a different Journey or approval',
    'cannot infer admission from terminal metadata or the called number',
    'requires the same active evidence and one answered transfer at completion',
    'holds on uncertain admission or terminal writes even across restart',
    'preserves the single send after an ambiguous provider outcome',
    'a pause during office readback defers acknowledgment without repeating delivery',
    'keeps urgent unavailability and unconfirmed corrections out of the office queue',
    'rejects missing stale and default routes on both admission and completion',
    'bounds a stalled lookup and rejects an uncertain claim readback',
    'holds an old normalized receipt that lacks this admission and bridge',
  ].map(name => `phone: ${name}`),
};

function escaped(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function metric(tap, name) { return Number(tap.match(new RegExp(`^# ${name} (\\d+)$`, 'm'))?.[1] ?? NaN); }

function main() {
  assert.equal(process.versions.node, '24.19.0', 'Use the repository-pinned Node 24.19.0');
  assert.equal(process.argv.length, 2, 'This runner accepts no provider, native or fixture override arguments');
  assert.equal(scenarios.classification, 'synthetic-offline-containment-only');
  assert.equal(scenarios.heldScenarios.length, 6);
  assert.equal(new Set(scenarios.heldScenarios.map((s) => s.id)).size, 6);
  for (const scenario of scenarios.heldScenarios) {
    assert.equal(scenario.status, 'HOLD');
    assert.equal(scenario.expectedBehavior, null, 'Unapproved behavior must not acquire an invented oracle');
    assert.ok(scenario.missingRule && scenario.stimulus);
  }
  assertDraftAuthority(draftContract);

  const report = {
    schemaVersion: 1, evidenceType: 'offline-synthetic',
    sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    workingTreeDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()),
    nodeVersion: process.versions.node, paidReadiness: 'HOLD',
    nativeChecks: { status: 'NOT_RUN', providerCalls: 0, providerSimulations: 0 },
    offline: [], pendingPaidScenarios: scenarios.heldScenarios,
    launchBuild: {
      profile: 'launch_v1', contractVersion: require('../launch-catch-handoff').CONTRACT_VERSION,
      boundary: 'post-notice-greeting-and-verified-intake-to-local-office-readback',
      runtimeAuthority: false, nativeWiring: 'HOLD',
      implementationSha256: createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,
        '../launch-catch-handoff.js'))).digest('hex'),
      phoneAdmission: {
        nativeRoute: 'NOT_VERIFIED', mediaTest: 'NOT_RUN',
        implementationSha256: createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,
          '../launch-phone-admission.js'))).digest('hex'),
      },
      pending: ['caller language and notice', 'qualification and contact rules',
        'service-area and unsupported-request wording', 'escalation and transfer',
        'native binding, isolated persistence and adapter', 'delivery and human-response evidence'],
    },
    draftReview: {
      contractVersion: draftContract.contractVersion, approvalStatus: draftContract.status,
      evidenceSource: draftContract.evidenceSource, profiles: draftContract.profiles,
      deferredProfiles: draftContract.deferredProfiles,
      contractSha256: createHash('sha256').update(fs.readFileSync(path.join(__dirname,
        'fixtures/behavior-contract-v0.1.json'))).digest('hex'),
      matrixSha256: createHash('sha256').update(fs.readFileSync(path.join(__dirname,
        'fixtures/behavior-matrix-v0.1.json'))).digest('hex'),
      positiveObservations: draftMatrix.cases.length * draftContract.profiles.length,
      negativeObservations: draftMatrix.cases.reduce((n, c) => n + c.negativeCases.length, 0)
        * draftContract.profiles.length,
      matrix: draftContract.rules.map((rule) => ({ holdId: rule.id, decisionId: rule.decisionId,
        status: rule.status, proposedBehavior: rule.proposedBehavior,
        caseIds: draftMatrix.cases.filter((c) => c.ruleId === rule.id).map((c) => c.id),
        ownerDecision: rule.ownerDecision })),
    },
  };
  for (const group of [...groups, draftGroup, launchGroup, phoneGroup]) {
    const result = spawnSync(process.execPath, [
      '--test', '--test-isolation=none', '--test-reporter=tap',
      '--require', path.join(__dirname, 'offline-guard.cjs'),
      // Run both dedicated Launch files so omitted cases fail exactTests.
      ...([launchGroup, phoneGroup].includes(group) ? [] : [`--test-name-pattern=^(?:${group.names.map(escaped).join('|')})$`]),
      path.resolve(__dirname, group.file),
    ], {
      cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
      // No caller credentials, SDK settings, NODE_OPTIONS or preload code reach
      // test processes. Fixtures supply their own synthetic environment objects.
      env: { PATH: path.dirname(process.execPath), TZ: 'UTC', NODE_ENV: 'test' },
    });
    const tap = result.stdout || '';
    const names = [...tap.matchAll(/^# Subtest: (.+)$/gm)].map((match) => match[1]);
    const exactTests = JSON.stringify([...names].sort()) === JSON.stringify([...group.names].sort());
    const passed = !result.error && result.status === 0 && exactTests
      && metric(tap, 'tests') === group.names.length && metric(tap, 'pass') === group.names.length
      && ['fail', 'cancelled', 'skipped', 'todo'].every((name) => metric(tap, name) === 0);
    const evidence = { id: group.id, scope: group.scope, status: passed ? 'PASS' : 'FAIL',
      tests: group.names.length, passed: metric(tap, 'pass'), exitCode: result.status,
      sourceFile: path.relative(root, path.resolve(__dirname, group.file)).split(path.sep).join('/'),
      selectedTests: group.names };
    if (group === launchGroup) report.launchBuild.checks = evidence;
    else if (group === phoneGroup) report.launchBuild.phoneAdmission.checks = evidence;
    else if (group === draftGroup) report.draftReview.checks = evidence;
    else report.offline.push(evidence);
    if (!passed) {
      process.stderr.write(`Offline group failed: ${group.id}\n${result.error?.message || ''}\n${tap}${result.stderr || ''}`);
    }
  }
  report.offlineStatus = report.offline.every((g) => g.status === 'PASS') ? 'PASS' : 'FAIL';
  report.offlinePassedTests = report.offline.reduce((sum, g) => sum + (Number.isFinite(g.passed) ? g.passed : 0), 0);
  report.harnessStatus = report.offlineStatus === 'PASS' && report.draftReview.checks.status === 'PASS'
    && report.launchBuild.checks.status === 'PASS'
    && report.launchBuild.phoneAdmission.checks.status === 'PASS' ? 'PASS' : 'FAIL';
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.harnessStatus === 'PASS' ? 0 : 1;
}

try { main(); } catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
