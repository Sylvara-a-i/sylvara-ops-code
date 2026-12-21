'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { tmpdir } = require('node:os');
const { buildManifest, inspectArtifact, verifyReadback } = require('../lib/release-manifest');
const { TARGET, successorContract, stampSuccessor, verifyArtifactPins } = require('../lib/development-outbox');
const canonical = require('../release-contract.json');
const contract = successorContract(canonical);
const runtime = require('../../revenue-desk-call-runtime/scripts/build-release');
const analytics = require('../../revenue-desk-analytics/tools/build-release-artifact');
const crm = require('../../crm-billing-orchestrator/scripts/build-development-artifact');
const billingFixture = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers');
const { environment } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/test/runtime-fixture');
const { callFact } = require('../../revenue-desk-analytics/functions/analytics_sync/test/helpers');
const revision = 'd'.repeat(40);
const digest = 'b'.repeat(64);
const previous = 'AnalyticsSyncOutbox';
const [,, gateway, worker, control, billing, sync] = contract.functions.map(item => item.name);

// Use the actual owner stamps, locks and function libraries. No private inputs,
// package installation or hosted services are required by this integration test.
function stage(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'outbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = {};
  for (const { name, source_root } of contract.functions) {
    const src = path.resolve(__dirname, '../../../..', source_root);
    const project = path.resolve(src, '../..');
    const dest = path.join(root, path.basename(project));
    roots[name] = dest;
    const folder = path.join(dest, 'functions', name);
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.join(project, 'catalyst.json'), path.join(dest, 'catalyst.json'));
    for (const file of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(src, file), path.join(folder, file));
    }
    if (contract.installation_scope.functions.includes(name)) {
      for (const dir of name === gateway ? ['lib', 'contracts'] : ['lib']) {
        if (fs.existsSync(path.join(src, dir))) fs.cpSync(path.join(src, dir), path.join(folder, dir), { recursive: true });
      }
    } else {
      fs.mkdirSync(path.join(folder, 'lib'));
      fs.writeFileSync(path.join(folder, 'lib/source-revision.js'), "const ARTIFACT_SOURCE_REVISION = '" + revision + "';");
    }
  }
  runtime.stampSource(roots[gateway], runtime.SOURCE_STAMP_PATH, '__REVENUE_DESK_SOURCE_REVISION__', revision);
  crm.stampArtifact(roots[billing], revision, billingFixture.SYNTHETIC_DEVELOPMENT_ZAID,
    billingFixture.DEVELOPMENT_RUNTIME_PROOF);
  analytics.stampArtifact(roots[sync], revision);
  for (const file of [runtime.ANALYTICS_STAMP_PATH, runtime.CONTROL_ANALYTICS_STAMP_PATH]) {
    const target = path.join(roots[worker], file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(roots[sync], 'functions/analytics_sync/lib/source-revision.js'), target);
  }
  for (const [name, component] of [[gateway, 'runtime'], [sync, 'analytics'], [billing, 'crm']]) {
    stampSuccessor(roots[name], component, revision);
  }
  return roots;
}

test('only a coordinated Development package and matching independent readback pass', t => {
  const roots = stage(t);
  const names = contract.functions.map(entry => entry.name);
  function inspect(entry) {
    return inspectArtifact({ root: roots[entry.name], functionContract: entry, sourceRevision: revision,
      sourceTreeSha256: digest, allowedTargets: names, successor: true });
  }
  const artifacts = Object.fromEntries(contract.functions.map(entry => [entry.name, inspect(entry)]));
  const options = { contract, sourceRevision: revision, environment: 'Development', artifacts,
    sourceTrees: Object.fromEntries(names.map(name => [name, digest])),
    contractDigests: Object.fromEntries(contract.contract_files.map(file => [file, digest])) };
  const manifest = buildManifest(options);
  assert.throws(() => buildManifest({ ...options, environment: 'Production' }));
  assert.throws(() => buildManifest({ ...options, contract: canonical,
    contractDigests: Object.fromEntries(canonical.contract_files.map(file => [file, digest])) }), /outbox profile/);
  assert.throws(() => crm.build({ deploy: true, successor: true, environment: {} }), /preparation only/);
  const readback = {
    source_revision: revision, environment: 'Development', mode: manifest.mode,
    functions: manifest.functions.map(({ name, source_revision, source_tree_sha256, artifact_sha256 }) =>
      ({ name, source_revision, source_tree_sha256, artifact_sha256 })),
    job_pools: manifest.job_pools, tables: manifest.tables, contract_sha256: manifest.contract_sha256,
    outbox: { table: TARGET, columns: structuredClone(contract.installation_scope.columns).reverse(),
      bindings: { [gateway]: TARGET, [control]: TARGET, [worker]: TARGET, [billing]: TARGET, [sync]: TARGET } },
  };
  assert.equal(readback.outbox.columns.length, 39);
  assert.ok(readback.outbox.columns.every(c => c.default_value === null));
  assert.equal(readback.outbox.columns.find(c => c.api_name === 'PAYLOAD_JSON').search_index_enabled, false);
  assert.equal(readback.outbox.columns.find(c => c.api_name === 'ROW_SCHEMA_VERSION').max_length, 19);
  verifyReadback(manifest, readback, contract);
  const missing = structuredClone(manifest);
  delete missing.contract_sha256[contract.contract_files.at(-1)];
  assert.throws(() => verifyReadback(missing, { ...readback, contract_sha256: missing.contract_sha256 },
    contract), /Manifest contract paths/);
  for (const mutate of [
    x => { delete x.outbox; },
    x => { x.outbox.bindings[worker] = previous; },
    x => { delete x.outbox.bindings[billing]; },
    x => { x.outbox.columns.pop(); },
    x => { x.outbox.columns.push({ api_name: 'Status' }); },
    x => { x.outbox.columns.find(c => c.api_name === 'PAYLOAD_JSON').type = 'text'; },
    x => { delete x.outbox.columns.find(c => c.api_name === 'PAYLOAD_JSON').search_index_enabled; },
    x => { x.outbox.columns.find(c => c.api_name === 'PAYLOAD_JSON').search_index_enabled = true; },
    x => { x.outbox.columns.find(c => c.api_name === 'SYNC_STATUS').default_value = 'Pending'; },
    x => { delete x.outbox.columns.find(c => c.api_name === 'SOURCE_REVISION').default_value; },
    x => { x.outbox.columns.find(c => c.api_name === 'ROW_SCHEMA_VERSION').max_length = null; },
    x => { x.outbox.columns.find(c => c.api_name === 'OUTBOX_KEY').unique = false; },
  ]) {
    const candidate = structuredClone(readback);
    mutate(candidate);
    assert.throws(() => verifyReadback(manifest, candidate, contract), /outbox release/);
  }
  for (const name of contract.installation_scope.functions) {
    assert.throws(() => verifyArtifactPins(roots[name], name, revision, false));
    assert.throws(() => verifyArtifactPins(roots[name], name, 'a'.repeat(40), true));
  }
  const form = contract.functions[0];
  const extraTarget = path.join(roots[form.name], 'catalyst.json');
  const descriptor = JSON.parse(fs.readFileSync(extraTarget, 'utf8'));
  descriptor.functions.targets.push(sync);
  fs.writeFileSync(extraTarget, JSON.stringify(descriptor));
  assert.throws(() => inspect(form), /outbox release/);
  for (const file of [runtime.ANALYTICS_STAMP_PATH, runtime.CONTROL_ANALYTICS_STAMP_PATH,
    'functions/revenue_desk_call_gateway/lib/catalyst-store.js']) {
    const target = path.join(roots[worker], file);
    const before = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, before.replace(TARGET, previous));
    assert.throws(() => inspect(contract.functions.find(entry => entry.name === worker)), /outbox release/);
    fs.writeFileSync(target, before);
  }
  fs.writeFileSync(path.join(roots[worker], 'mixed-export.js'), '');
  artifacts[worker] = inspect(contract.functions.find(entry => entry.name === worker));
  assert.throws(() => buildManifest(options), /outbox release/);
});

test('successor call, rollup and conversion share one queue after a lost insert acknowledgment', async t => {
  const roots = stage(t);
  const load = (name, file) => require(path.join(roots[name], 'functions', name, 'lib', file));
  const shared = { SOURCE_REVISION: revision, ANALYTICS_OUTBOX_TABLE: TARGET };
  const analyticsEnv = { ...shared, DEPLOYMENT_ENVIRONMENT: 'development', ANALYTICS_SYNC_MODE: 'disabled',
    EXPECTED_CATALYST_PROJECT_ID: '123456', ANALYTICS_JOB_POOL_ID: '654321',
    ANALYTICS_CHECKPOINT_TABLE: 'AnalyticsSyncCheckpoints' };
  const [voice, , reporting, commercial] = [
    [load(gateway, 'config').loadConfig, environment(shared)],
    [load(gateway, 'config').loadJobConfig, environment(shared)],
    [load(sync, 'config').loadConfig, analyticsEnv],
    [load(billing, 'config').loadConfig, billingFixture.baseEnvironment(shared)],
  ].map(([read, env]) => {
    assert.throws(() => read({ ...env, ANALYTICS_OUTBOX_TABLE: previous }));
    return read(env);
  });
  const transport = load(gateway, 'report-bootstrap-transport');
  const raw = JSON.stringify({ analyticsConfig: { tables: reporting.tables, sourceRevision: revision } });
  const encoded = transport.encodeReportBootstrap(raw, { format: 'deflate-v2' });
  assert.equal(transport.decodeReportBootstrap({ [transport.JSON_KEY]: encoded.marker, ...encoded.parts }), raw);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const columns = contract.installation_scope.columns;
  db.exec('CREATE TABLE ' + TARGET + ' (ROWID INTEGER PRIMARY KEY, ' + columns.map(c => c.api_name
    + (c.type === 'bigint' ? ' INTEGER' : ' TEXT') + (c.unique ? ' UNIQUE' : '')).join(',') + ')');
  let attempts = 0;
  let encrypted = true;
  async function verifyInsert(insert) {
    const before = attempts;
    encrypted = false;
    await assert.rejects(insert(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
    assert.equal(attempts, before);
    encrypted = true;
    await insert();
  }
  const app = {
    datastore: () => ({ table(name) {
      assert.equal(name, TARGET);
      return {
        identifier: name,
        getAllColumns: async () => columns.map(c => ({
          column_name: c.api_name, is_unique: c.unique, is_mandatory: c.mandatory,
          data_type: c.type === 'encrypted_text' ? (encrypted ? 'encrypted text' : 'text') : c.type,
          max_length: c.max_length, audit_consent: c.audit_consent, default_value: c.default_value,
          search_index_enabled: c.search_index_enabled,
        })),
        async insertRow(row) {
          attempts++;
          const keys = Object.keys(row);
          db.prepare('INSERT INTO ' + TARGET + ' (' + keys.join(',') + ') VALUES ('
            + keys.map(() => '?').join(',') + ')').run(...Object.values(row));
          if (attempts === 1) throw new Error('lost acknowledgment');
        },
      };
    } }),
    zcql: () => ({ executeZCQLQuery(sql) {
      assert.ok(sql.includes(' FROM ' + TARGET + ' '));
      return db.prepare(sql).all().map(row => ({ [TARGET]: { ...row } }));
    } }),
  };
  const now = '2026-08-24T12:06:00.000Z';
  const store = load(gateway, 'catalyst-store').createCatalystStore(app, voice);
  const { ensureOutboxRow } = load(gateway, 'analytics-outbox');
  const insertCall = () => ensureOutboxRow(store, voice, 'call', callFact(), now);
  await verifyInsert(insertCall);
  await insertCall();
  assert.equal(attempts, 1);
  const reader = load(sync, 'catalyst-store').createCatalystStore(app, reporting);
  const facts = load(sync, 'facts');
  const [first] = await reader.listDue('development', now, 10);
  const parsed = facts.parseOutboxRow(first, 'development');
  const daily = load(sync, 'daily-rollup').buildDailyMetricFact({ calls: [parsed.fact], reportingDateUtc: '2026-08-24',
    clientKey: 'b'.repeat(64), deploymentKey: 'c'.repeat(64), configurationVersion: 'config-v1',
    engagementType: 'free_test', environment: 'development', metricVersion: 'revenue_desk_metrics_v1',
    sourceRevision: revision });
  await verifyInsert(() => reader.ensureOutbox(facts.createOutboxRow('daily_metric', daily, now)));
  const conversion = load(billing, 'analytics-outbox').createAnalyticsOutboxStore(app, commercial);
  const evidence = { deal: { id: '100000000000001', Modified_Time: '2026-08-21T10:01:00-05:00',
    Billing_Automation_Status: 'Paid Verified', Subscription_Status: 'Active', Test_Status: 'Completed',
    Subscription_Acceptance_Status: 'Accepted' }, accountId: '100000000000002', deploymentId: 'deployment_A',
    configurationVersion: 'cfg_A_v1', billingStatus: 'Active' };
  await verifyInsert(() => conversion.ensureConversionStatus(evidence, now));
  const rows = await reader.listDue('development', now, 10);
  assert.deepEqual(rows.map(row => row.RECORD_TYPE).sort(), ['call', 'conversion_status', 'daily_metric']);
  for (const row of rows) facts.parseOutboxRow(row, 'development');
  assert.equal(attempts, 3);
});
