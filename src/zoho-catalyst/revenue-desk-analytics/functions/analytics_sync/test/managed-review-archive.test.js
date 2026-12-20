'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { stageReportPackage } = require('./helpers/cold-report-package');
const { sha256, canonicalJson } = require('../lib/facts');
const { TARGET_TABLE_NAMES } = require('../lib/config');
const REQUIRED = { code: 'REPORTING_BINDING_REQUIRED' };
const none = { query: 0, source: 0, unexpected: 0 };

// The ordinary offline helper redirects all gateway imports to the working
// tree. Keep actual cold package resolution and block provider I/O here.
const blocked = () => assert.fail('The archive has no external access in this test');
for (const [api, names] of [[globalThis, ['fetch']], [require('node:https'), ['request', 'get']],
  [require('node:http'), ['request', 'get']], [require('node:net').Socket.prototype, ['connect']]]) {
  for (const method of names) test.mock.method(api, method, blocked);
}
test.after(() => test.mock.restoreAll());

function archiveFixture() {
  const effects = { ...none };
  const deny = () => { effects.unexpected++; blocked(); };
  const app = { connections: deny, authenticateRequest: deny, datastore: deny };
  const config = { environment: 'development', catalystEnvironment: 'Development',
    sourceRevision: 'a'.repeat(40), expectedProjectId: '123456789',
    tables: { outbox: 'AnalyticsSyncOutbox', checkpoint: 'AnalyticsSyncCheckpoints' },
    analyticsTimeoutMs: 20000, responseMaxBytes: 1048576, platformTimeoutMs: 3000, staleAfterMs: 7200000,
    provider: { readConnection: 'synthetic_analytics_reader',
      migrationEvidenceDigest: 'b'.repeat(64), apiBaseUrl: 'https://analyticsapi.zoho.com',
      organizationId: '123456789', workspaceId: '987654321',
      targets: Object.fromEntries(Object.entries(TARGET_TABLE_NAMES).map(([type, table], index) =>
        [type, { table, viewId: String(1000 + index) }])) } };
  const acceptance = { environment: 'development', sourceRevision: config.sourceRevision,
    verifiedAt: Date.now() - 1000, expiresAt: Date.now() + 86400000,
    schemaDigest: 'c'.repeat(64), analyticsContractDigest: 'd'.repeat(64),
    workdriveContractDigest: 'e'.repeat(64), releaseCompositionDigest: 'f'.repeat(64) };
  acceptance.pdfRendererDigest = 'e'.repeat(64);
  const workdriveBinding = { connectionReference: 'synthetic_workdrive_drafts',
    readConnectionReference: 'synthetic_archive_reader', apiOrigin: 'https://www.zohoapis.com',
    downloadOrigin: 'https://download.zoho.com', timeoutMs: 20000 };
  const key = () => generateKeyPairSync('ed25519').publicKey;
  const reviewKey = key(), operatorKey = key(), observerKey = key();
  const purpose = 'telnyx_free_test_development_v1';
  const projectId = config.expectedProjectId;
  const originalRoute = '1'.repeat(64);
  const fingerprint = publicKey => sha256(publicKey.export({ type: 'spki', format: 'der' }));
  const binding = { purpose, projectId, sourceRevision: config.sourceRevision, clientId: 'client_A',
    deploymentId: 'telnyx_dev_v1_A', configurationVersionId: 'revision_A', journeyId: 'journey_A',
    activationEventKey: '2'.repeat(64), accountRef: '3'.repeat(64), assistantRef: '4'.repeat(64),
    authorizationRef: '5'.repeat(64), noticeRef: '6'.repeat(64),
    routeEvidenceRef: sha256(JSON.stringify([purpose, 'after-hours-stop/1', originalRoute,
      fingerprint(operatorKey), fingerprint(observerKey)])) };
  const unexpected = () => async () => { effects.source++; assert.fail('No deployment is available'); };
  const inventory = { binding, admissionKey: key(), terminalKey: key(),
    readAdmissionInventory: unexpected(), readTerminalInventory: unexpected(),
    automaticRestoration: { operatorKey, observerKey, originalRoute, readRestoration: unexpected() } };
  const crm = { accountId: '123456789', reportMutableStageValue: 'Synthetic',
    testCompletedStatusValue: 'Completed', readDeal: unexpected(), readReportGuard: unexpected() };
  const pdfBinding = { apiOrigin: 'https://api.catalyst.zoho.com', projectId, organizationId: '123456789',
    environment: 'Development', connectionReference: 'synthetic_pdf_renderer', timeoutMs: 30000,
    version: require('../lib/native-pdf-renderer').VERSION, qualificationDigest: acceptance.pdfRendererDigest };
  app.config = { projectId, environment: 'Development' };
  const statements = [];
  app.zcql = () => ({ async executeZCQLQuery(sql) { effects.query++; statements.push(sql); return []; } });
  acceptance.archive = { reviewKeySha256: fingerprint(reviewKey), scopeSha256: sha256(canonicalJson(binding)),
    finalSourceDigest: '7'.repeat(64), finalReadbackDigest: '8'.repeat(64) };
  const input = { app, runtimeConfig: Object.freeze({ environment: 'development', projectId, mailMode: 'dry_run',
    sourceRevision: config.sourceRevision, platformTimeoutMs: 3000,
    tables: require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/config').APPROVED_TABLES }),
    analyticsConfig: config, workdriveBinding,
    acceptance, pdfBinding, inventory, crm, reviewKey, readArchiveReview: unexpected() };
  return { input, effects, statements };
}

function stagedArchive(t, gatewayRevision = 'a'.repeat(40), factory = 'createManagedTelnyxReviewArchive') {
  const stage = stageReportPackage('a'.repeat(40));
  t.after(() => stage.restore());
  const stamp = path.join(stage.gateway, 'lib/source-revision.js');
  fs.writeFileSync(stamp, fs.readFileSync(stamp, 'utf8').replace('__REVENUE_DESK_SOURCE_REVISION__', gatewayRevision));
  return require(path.join(stage.analytics, 'tools/create-reporting-factory'))[factory];
}

test('cold owner reader requires separate signed access before touching storage or resolving credentials', async t => {
  const create = stagedArchive(t, undefined, 'createManagedTelnyxOwnerSummary');
  const { input: { app, acceptance, workdriveBinding }, effects } = archiveFixture();
  const ownerKey = generateKeyPairSync('ed25519').publicKey;
  acceptance.ownerSummary = { projectId: app.config.projectId, ownerSha256: '1'.repeat(64),
    ownerKeySha256: sha256(ownerKey.export({ type: 'spki', format: 'der' })), manifestSha256: '2'.repeat(64),
    identity: { environment: 'development', clientId: 'client_A', deploymentId: 'telnyx_dev_v1_A',
      sourceRevision: acceptance.sourceRevision, configurationVersionId: 'revision_A',
      periodStart: '2026-09-01', periodEnd: '2026-09-08' } };
  const stages = [];
  const input = { app, acceptance, workdriveBinding, ownerKey, async readOwnerReview(ref) {
    stages.push(ref.stage);
    return null;
  } };
  const read = create(input);
  const held = { code: 'REPORT_DELIVERY_STORAGE_HELD' };
  assert.equal(Object.isFrozen(read), true);
  assert.deepEqual(Object.getOwnPropertyNames(read).sort(), ['length', 'name']);
  await assert.rejects(read({ role: 'supporting' }), held);
  assert.deepEqual(stages, []);
  await assert.rejects(read(), held);
  assert.deepEqual(stages, ['begin']);
  for (const key of ['workdrive', 'fetchImpl', 'readSummary', 'deliveryFactory', 'role', 'now']) {
    assert.throws(() => create({ ...input, [key]: blocked }), REQUIRED);
  }
  assert.throws(() => create({ ...input, workdriveBinding: { ...workdriveBinding,
    readConnectionReference: workdriveBinding.connectionReference } }), REQUIRED);
  app.config.environment = 'Production';
  await assert.rejects(read(), REQUIRED);
  assert.deepEqual(stages, ['begin']);
  assert.deepEqual(effects, none);
});

test('cold archive exposes only the managed no-argument operation and stops at an absent deployment', async t => {
  const create = stagedArchive(t);
  for (const manual of [false, true]) {
    const { input, effects, statements } = archiveFixture();
    if (manual) {
      input.inventory.manualRestoration = input.inventory.automaticRestoration;
      delete input.inventory.automaticRestoration;
    }
    const archive = create(input);
    assert.equal(typeof archive, 'function');
    assert.equal(Object.isFrozen(archive), true);
    assert.deepEqual(Object.getOwnPropertyNames(archive).sort(), ['length', 'name']);
    await assert.rejects(archive({ clientId: 'different' }), REQUIRED);
    assert.deepEqual(effects, none);
    input.inventory.binding.deploymentId = 'telnyx_dev_v1_B';
    await assert.rejects(archive(), { code: 'DRAFT_RECONCILIATION_REQUIRED' });
    assert.deepEqual(statements, ["SELECT * FROM RevenueDeskDeployments WHERE DEPLOYMENT_ID = 'telnyx_dev_v1_A'"]);
    assert.deepEqual(effects, { ...none, query: 1 });
    input.app.config.environment = 'Production';
    await assert.rejects(archive(), REQUIRED);
    assert.deepEqual(effects, { ...none, query: 1 });
  }
});

test('archive rejects unpinned reviewers, contracts, connection reuse, injection and project drift before I/O', async t => {
  const create = stagedArchive(t);
  for (const change of [
    f => { f.inventory.binding.journeyId = 'different'; },
    f => { f.reviewKey = f.inventory.admissionKey; },
    f => { f.readArchiveReview = f.crm.readDeal; },
    f => { f.workdriveBinding.readConnectionReference = f.workdriveBinding.connectionReference; },
    f => { f.workdriveBinding.readConnectionReference = f.analyticsConfig.provider.readConnection; },
    f => { f.app.config.projectId = '99999'; },
    f => { f.runtimeConfig = Object.freeze({ ...f.runtimeConfig, mailMode: 'live' }); },
    f => { f.runtimeConfig = Object.freeze({ ...f.runtimeConfig, tables: Object.freeze({ ...f.runtimeConfig.tables,
      EVENT_RECEIPT_TABLE: 'different' }) }); },
    f => { f.acceptance.archive.finalSourceDigest = '0'.repeat(64); },
    f => { f.acceptance.archive.opportunityReviewDigest = 'c'.repeat(64); },
    f => { f.acceptance.pdfRendererDigest = 'f'.repeat(64); },
    ...['pdfRenderer', 'reportRunStore', 'workdrive', 'readCompleteScope', 'deliveryFactory',
      'fetchImpl', 'now', 'readDestinationBinding', 'documents'].map(key => f => { f[key] = () => {}; }),
  ]) {
    const { input, effects } = archiveFixture();
    change(input);
    assert.throws(() => create(input), REQUIRED);
    assert.deepEqual(effects, none);
  }
  const { input, effects } = archiveFixture();
  input.acceptance.expiresAt = Date.now() + 10000;
  const archive = create(input);
  await assert.rejects(archive(), REQUIRED);
  assert.deepEqual(effects, none);
});

test('an unstamped checkout or a different packaged gateway cannot construct an archive', t => {
  const { input, effects } = archiveFixture();
  const local = require('../../../tools/create-reporting-factory').createManagedTelnyxReviewArchive;
  assert.throws(() => local(input), REQUIRED);
  const create = stagedArchive(t, 'b'.repeat(40));
  assert.throws(() => create(input), { code: 'SOURCE_REVISION_MISMATCH' });
  assert.deepEqual(effects, none);
});
