'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const scenarios = require('./fixtures/scenarios.json');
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

  const report = {
    schemaVersion: 1, evidenceType: 'offline-synthetic',
    sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    workingTreeDirty: Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()),
    nodeVersion: process.versions.node, paidReadiness: 'HOLD',
    nativeChecks: { status: 'NOT_RUN', providerCalls: 0, providerSimulations: 0 },
    offline: [], pendingPaidScenarios: scenarios.heldScenarios,
  };
  for (const group of groups) {
    const result = spawnSync(process.execPath, [
      '--test', '--test-isolation=none', '--test-reporter=tap',
      '--require', path.join(__dirname, 'offline-guard.cjs'),
      `--test-name-pattern=^(?:${group.names.map(escaped).join('|')})$`,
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
    report.offline.push({ id: group.id, scope: group.scope, status: passed ? 'PASS' : 'FAIL',
      tests: group.names.length, passed: metric(tap, 'pass'), exitCode: result.status,
      sourceFile: path.relative(root, path.resolve(__dirname, group.file)).split(path.sep).join('/'),
      selectedTests: group.names });
    if (!passed) {
      process.stderr.write(`Offline group failed: ${group.id}\n${result.error?.message || ''}\n${tap}${result.stderr || ''}`);
    }
  }
  report.offlineStatus = report.offline.every((g) => g.status === 'PASS') ? 'PASS' : 'FAIL';
  report.offlinePassedTests = report.offline.reduce((sum, g) => sum + (Number.isFinite(g.passed) ? g.passed : 0), 0);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.offlineStatus === 'PASS' ? 0 : 1;
}

try { main(); } catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
