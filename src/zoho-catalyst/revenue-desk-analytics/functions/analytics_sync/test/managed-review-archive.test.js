'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync, sign } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { stageReportPackage } = require('./helpers/cold-report-package');
const { fixture: sdkFixture } = require('./helpers/report-run-sdk-fixture');
const { createReportRunTransport } = require('../lib/report-run-transport');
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

function stagedArchive(t, gatewayRevision = 'a'.repeat(40), factory = 'createManagedTelnyxReviewArchive', setup) {
  const stage = stageReportPackage('a'.repeat(40));
  t.after(() => stage.restore());
  const stamp = path.join(stage.gateway, 'lib/source-revision.js');
  fs.writeFileSync(stamp, fs.readFileSync(stamp, 'utf8').replace('__REVENUE_DESK_SOURCE_REVISION__', gatewayRevision));
  setup?.(stage);
  return require(path.join(stage.analytics, 'tools/create-reporting-factory'))[factory];
}

// Keep the reader, signature checks and final attempt reread real. Only
// replace the provider boundaries inside this temporary cold package.
function ownerResponseFixture(t, published = false) {
  const { input: { app, acceptance, workdriveBinding } } = archiveFixture();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { projectId } = app.config;
  const origin = 'https://example.development.catalystserverless.com';
  const owner = { user_id: '12', email_id: 'Owner@example.invalid', status: 'ACTIVE',
    is_confirmed: true, role_details: { role_name: 'App User' } };
  const ownerSha256 = sha256(canonicalJson({ email: 'owner@example.invalid', userId: owner.user_id }));
  const identity = { environment: 'development', clientId: 'client_A', deploymentId: 'telnyx_dev_v1_A',
    sourceRevision: acceptance.sourceRevision, configurationVersionId: 'revision_A',
    periodStart: '2026-09-01', periodEnd: '2026-09-08' };
  const scope = { ...identity, configurationVersion: identity.configurationVersionId };
  const destination = { ...identity, company: 'Sylvara', externalSharing: false, ownerReviewRequired: true,
    parentId: 'folder', parentParentId: 'root', organizationId: 'org', writerId: 'writer', teamFolderId: 'team',
    accessApprovalDigest: sha256('access'), retentionApprovalDigest: sha256('retention'),
    contractQualificationDigest: acceptance.workdriveContractDigest, scope,
    verifiedAt: acceptance.verifiedAt, expiresAt: acceptance.expiresAt };
  const hash = value => sha256(canonicalJson(value));
  const pdf = role => {
    const value = { rendererVersion: role === 'published' ? 'free-test-qa-summary-v1.pdf.synthetic'
      : 'free-test-packet-v1.' + role + '.pdf.synthetic', sourceGenerationKey: sha256(role),
      rendererQualificationDigest: acceptance.pdfRendererDigest };
    return { ...value, generationKey: sha256('free-test-client-pdf-v2\0' + canonicalJson(value)) };
  };
  const summary = pdf('summary'), supporting = pdf('supporting');
  let bytes = Buffer.from('%PDF-1.7 synthetic summary only');
  let resourceId = 'summary';
  let receipt = { status: 'telnyx_private_review_archive_only', documentSha256: sha256(bytes),
    parentId: destination.parentId, resourceId, versionId: 'version', versionNumber: 1 };
  const privateReceiptKey = sha256('workdrive-draft-v1\0' + summary.generationKey);
  const bundle = { ...identity, rendererVersion: 'free-test-pair-v1', artifacts: { summary, supporting },
    reviewSnapshotSha256: sha256('review'), sourceGenerationKey: hash({ purpose: 'telnyx-private-pair-v1',
      summary: summary.sourceGenerationKey, supporting: supporting.sourceGenerationKey }) };
  const manifest = { schemaVersion: 1, initialDeliveryArtifact: 'summary', supportingAvailability: 'private',
    reviewSnapshotSha256: bundle.reviewSnapshotSha256, sourceGenerationKey: bundle.sourceGenerationKey,
    artifacts: { supporting: { generationKey: supporting.generationKey, documentSha256: sha256('private packet') },
      summary: { generationKey: summary.generationKey, documentSha256: receipt.documentSha256,
      privateReceiptKey, receiptSha256: hash(receipt) } } };
  const manifestSha256 = hash(manifest);
  const prefix = 'telnyx-development-review-archive-v1\0';
  const attemptKey = sha256(prefix + 'report-attempt-v1\0' + canonicalJson(identity));
  const lastGenerationKey = sha256(prefix + 'report-pdf-pair-v1\0' + canonicalJson(bundle));
  const attempt = { kind: 'report_attempt_v1', phase: 'verified', identity, lastGenerationKey };
  let filename = 'free-test-' + summary.generationKey + '.pdf';
  const records = new Map([
    [attemptKey, attempt],
    [lastGenerationKey, { kind: 'report_bundle_v1', phase: 'accepted', identity: bundle, manifest, manifestSha256 }],
    [privateReceiptKey, { kind: 'workdrive_draft_v1', phase: 'verified', receipt, identity: {
      ...destination, ...summary, documentSha256: receipt.documentSha256, filename, byteLength: bytes.length, format: 'pdf' } }]
  ]);
  acceptance.ownerSummary = { identity, projectId, ownerSha256, manifestSha256,
    ownerKeySha256: sha256(publicKey.export({ type: 'spki', format: 'der' })) };
  const approval = { purpose: 'telnyx-development-owner-summary-v1', projectId, ownerSha256,
    role: 'summary', manifestSha256, identitySha256: hash(identity), destination };
  const effects = [];
  let user, change;
  const session = sdkFixture({ credentialType: 'user', providerTransport({ path, method, payload, principal }) {
    effects.push('auth');
    assert.equal(path, '/project-user/current');
    assert.equal(method, 'GET');
    assert.equal(payload, null);
    assert.equal(principal, 'user');
    return { status: user ? 200 : 403, data: user };
  } });
  t.after(() => session.restore());
  const options = { origin, acceptance, workdriveBinding, ownerKey: publicKey, async readOwnerReview(ref) {
    effects.push(ref.stage);
    change(ref.stage);
    const facts = { ...ref, observedAt: Date.now(), approval };
    return { facts, signature: sign(null, Buffer.from(approval.purpose + '\0' + canonicalJson(facts)),
      privateKey).toString('hex') };
  } };
  let folder = destination, publication;
  if (published) {
    const keys = generateKeyPairSync('ed25519');
    const edition = pdf('published');
    const { generationKey } = edition;
    const selection = { manifestSha256, reviewedSummarySha256: receipt.documentSha256,
      recipientSha256: ownerSha256, summarySourceKey: summary.sourceGenerationKey };
    folder = { ...destination, parentId: 'published', accessApprovalDigest: sha256('pickup') };
    bytes = Buffer.from('%PDF-1.7 approved synthetic edition');
    resourceId = 'released';
    filename = 'free-test-' + generationKey + '.pdf';
    receipt = { status: 'telnyx_internal_qa_summary_only', documentSha256: sha256(bytes), parentId: folder.parentId,
      resourceId, versionId: 'edition', versionNumber: '1' };
    const output = { status: 'internal_qa_summary_verified_not_for_delivery', documentSha256: receipt.documentSha256,
      generationKey, receiptSha256: hash(receipt) };
    const key = sha256('telnyx-development-publish-summary-v1\0report-attempt-v1\0' + canonicalJson(identity));
    const keySha256 = sha256(keys.publicKey.export({ type: 'spki', format: 'der' }));
    const issued = { ...attempt, lastGenerationKey: generationKey,
      publicationSha256: hash({ ...selection, ...output, projectId, archiveKeySha256: acceptance.archive.reviewKeySha256,
        ownerKeySha256: acceptance.ownerSummary.ownerKeySha256, publicationKeySha256: keySha256,
        archiveDestinationSha256: hash(destination) }) };
    records.set(key, issued);
    const draft = { kind: 'workdrive_draft_v1', phase: 'verified', receipt, identity: { ...folder, ...edition,
      documentSha256: receipt.documentSha256, filename, byteLength: bytes.length, format: 'pdf' } };
    records.set(sha256('workdrive-draft-v1\0' + generationKey), draft);
    acceptance.summaryPublication = { keySha256, output };
    options.publicationKey = keys.publicKey;
    const release = { purpose: 'telnyx-development-published-summary-pickup-v1', projectId, role: 'summary',
      manifestSha256, recipientSha256: ownerSha256, identitySha256: hash(identity), destination: folder, output };
    options.readPublicationReview = async ref => {
      effects.push('release-' + ref.stage);
      change('release-' + ref.stage);
      const facts = { ...ref, observedAt: Date.now(), approval: release };
      return { facts, signature: sign(null, Buffer.from(release.purpose + '\0' + canonicalJson(facts)),
        keys.privateKey).toString('hex') };
    };
    publication = { key, issued, draft, release, approval };
  }
  const create = stagedArchive(t, undefined, 'createManagedTelnyxOwnerSummaryResponse', stage => {
    const sdk = require(path.join(stage.controller, 'node_modules/zcatalyst-sdk-node'));
    const lib = name => require(path.join(stage.analytics, 'functions/analytics_sync/lib', name));
    t.mock.method(sdk, 'initialize', (req, { scope }) => {
      effects.push(scope);
      return scope === 'admin' ? app : session.app;
    });
    const store = lib('report-successor-store');
    t.mock.method(store, 'createReportSuccessorStore', () => ({
      storageRevision: store.REPORT_SUCCESSOR_REVISION, async get(key, { budget }) {
        budget.consume('report_run_read', 2);
        if (effects.includes('disconnected')) effects.push('late-read');
        if (key === attemptKey) {
          if (effects.includes('attempt')) change('final-attempt');
          effects.push('attempt');
        }
        if (key === publication?.key) {
          if (effects.includes('issued')) change('final-publication');
          effects.push('issued');
        }
        return { key, storageRevision: store.REPORT_SUCCESSOR_REVISION, state: structuredClone(records.get(key)) };
      } }));
    t.mock.method(lib('workdrive-client'), 'createWorkDriveClient', () => ({
      async getMetadata(id) {
        if (effects.includes('disconnected')) effects.push('late-read');
        const base = { id, organizationId: folder.organizationId, teamFolderId: folder.teamFolderId };
        return id === resourceId ? { ...base, isFolder: false, name: filename, sizeBytes: bytes.length,
          parentId: folder.parentId } : { ...base, isFolder: true, parentId: folder.parentParentId };
      },
      async listVersions() { return [{ ...receipt, sizeBytes: bytes.length }]; },
      async downloadVersion(id, selector, { signal }) {
        assert.equal(id, resourceId);
        assert.equal(selector.versionId, receipt.versionId);
        change('downloading');
        effects.push(signal.aborted ? 'cancelled' : 'bytes');
        return bytes; // Even a late transport result must not start another read.
      }
    }));
  });
  const previous = process.env.X_ZOHO_CATALYST_ENVIRONMENT;
  process.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  t.after(() => {
    if (previous === undefined) delete process.env.X_ZOHO_CATALYST_ENVIRONMENT;
    else process.env.X_ZOHO_CATALYST_ENVIRONMENT = previous;
  });
  const respond = create(options);
  async function open({ request = {}, patch = {}, drift, revoke, rerun = false, disconnect = false, mutate } = {}) {
    effects.length = 0;
    user = { ...owner, ...patch };
    attempt.phase = 'verified';
    change = stage => {
      mutate?.(stage);
      if (stage === drift) user = revoke ? { ...user, ...revoke } : null;
      if (stage === 'return' && rerun) attempt.phase = 'working';
      if (stage === 'downloading' && disconnect) {
        effects.push('disconnected');
        response.emit('close');
      }
    };
    const headers = {};
    const response = Object.assign(new EventEmitter(), { setHeader(name, value) { headers[name] = value; },
      end(body) { effects.push('end'); this.body = body; } });
    await respond({ method: 'POST', url: '/', headers: { origin, 'content-length': '0' }, ...request }, response);
    return { status: response.statusCode, body: response.body, headers, effects: [...effects] };
  }
  return { open, bytes, origin, create, options, publication };
}

test('private owner response serves only the signed summary with fresh user checks and no cache or link', async t => {
  const { open, bytes, create, options } = ownerResponseFixture(t);
  const result = await open();
  assert.deepEqual(result.effects, ['user', 'auth', 'admin', 'begin', 'auth', 'attempt', 'download', 'auth',
    'bytes', 'return', 'attempt', 'auth', 'end']);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, bytes);
  assert.equal(result.headers['Content-Type'], 'application/pdf');
  assert.equal(result.headers['Content-Length'], String(bytes.length));
  assert.equal(result.headers['Content-Disposition'], 'inline; filename="Sylvara-review.pdf"');
  assert.equal(result.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(result.headers['X-Frame-Options'], 'DENY');
  assert.equal(result.headers['Cross-Origin-Resource-Policy'], 'same-origin');
  assert.match(result.headers['Cache-Control'], /no-store/);
  assert.equal(result.headers.Location, undefined);
  for (const field of ['role', 'app', 'initialize', 'readSummary']) {
    assert.throws(() => create({ ...options, [field]: blocked }), REQUIRED);
  }
});

test('an authorized owner can retrieve the exact published edition after restart without opening the draft', async t => {
  const { open, bytes, options, create } = ownerResponseFixture(t, true);
  const result = await open();
  assert.equal(result.status, 200, result.effects.join(' '));
  assert.deepEqual(result.body, bytes);
  assert.equal(sha256(result.body), options.acceptance.summaryPublication.output.documentSha256);
  assert.match(result.headers['Cache-Control'], /no-store/);
  assert.equal(result.headers.Location, undefined);
  assert.deepEqual(result.effects, ['user', 'auth', 'admin', 'release-begin', 'begin', 'auth', 'attempt', 'issued',
    'release-download', 'download', 'auth', 'bytes', 'release-return', 'return', 'attempt', 'issued', 'auth', 'end']);
  const incomplete = structuredClone(options.acceptance);
  delete incomplete.summaryPublication.output;
  for (const extra of [{ acceptance: incomplete }, { readPublicationReview: undefined },
    { readPublicationReview: options.readOwnerReview }, { publicationKey: undefined }]) {
    assert.throws(() => create({ ...options, ...extra }), REQUIRED);
  }
});

test('published pickup refuses a different approval, missing publication proof or changed folder without draft fallback', async t => {
  const { open, publication: { release, approval, issued, draft } } = ownerResponseFixture(t, true);
  const other = sha256('different');
  for (const [record, key, value] of [
    [release, 'recipientSha256', other], [release, 'manifestSha256', other], [release, 'role', 'supporting'],
    [release.output, 'status', 'provider_accepted'], [release.output, 'receiptSha256', other],
    [release.output, 'generationKey', other], [release.output, 'documentSha256', other],
    [release.destination, 'externalSharing', true], [release.destination, 'parentParentId', 'moved'],
    [release.destination, 'expiresAt', approval.destination.expiresAt + 1],
    [approval, 'ownerSha256', other], [approval.destination, 'parentId', 'other_archive'],
    [issued, 'publicationSha256', undefined], [issued, 'lastGenerationKey', other],
    [draft.receipt, 'status', 'telnyx_private_review_archive_only'], [draft.identity, 'sourceGenerationKey', other],
  ]) {
    const saved = record[key];
    record[key] = value;
    const result = await open();
    record[key] = saved;
    assert.equal(result.status, 403, key);
    assert.equal(result.body, undefined);
    assert.equal(result.effects.includes('bytes'), false);
  }
});

test('published pickup withholds bytes on lost authority, superseded attempts or a disconnected browser', async t => {
  const { open, publication: { release, issued } } = ownerResponseFixture(t, true);
  const recipient = release.recipientSha256;
  for (const options of [{ drift: 'download' }, { drift: 'final-publication' }, { rerun: true },
    { mutate(stage) { if (stage === 'release-return') release.recipientSha256 = sha256('revoked'); } },
    { mutate(stage) { if (stage === 'return') issued.phase = 'working'; } }]) {
    const result = await open(options);
    release.recipientSha256 = recipient;
    issued.phase = 'verified';
    assert.equal(result.status, 403);
    assert.equal(result.body, undefined);
    assert.equal(result.effects.includes('bytes'), options.drift !== 'download');
  }
  const closed = await open({ disconnect: true });
  assert.equal(closed.body, undefined);
  assert.deepEqual(closed.effects.slice(-2), ['disconnected', 'cancelled']);
});

test('owner response withholds bytes for links, changed users, lost access and a superseding archive', async t => {
  const { open, origin } = ownerResponseFixture(t);
  async function held(input) {
    const result = await open(input);
    assert.equal(result.status, 403);
    assert.equal(result.body, undefined);
    assert.equal(result.headers['Content-Type'], undefined);
    assert.match(result.headers['Cache-Control'], /no-store/);
    return result.effects;
  }
  for (const request of [{ method: 'GET' }, { url: '/?role=supporting' }, { headers: { origin: 'null', 'content-length': '0' } },
    { headers: { origin, 'content-length': '0', 'sec-fetch-site': 'cross-site' } },
    { headers: { origin, 'content-length': '1' } }, { headers: { origin, 'content-length': '0', range: 'bytes=0-4' } }]) {
    assert.deepEqual(await held({ request }), ['end']);
  }
  for (const patch of [{ user_id: '13' }, { email_id: 'other@example.invalid' }, { is_confirmed: false },
    { role_details: { role_name: 'Admin' } }, { status: 'PENDING' }]) {
    assert.deepEqual(await held({ patch }), ['user', 'auth', 'end']);
  }
  assert.equal((await held({ drift: 'download', revoke: { user_id: '13' } })).includes('bytes'), false);
  assert.equal((await held({ drift: 'return', revoke: { status: 'DISABLED' } })).includes('bytes'), true);
  assert.deepEqual((await held({ drift: 'return' })).slice(-4), ['return', 'attempt', 'auth', 'end']);
  assert.deepEqual((await held({ drift: 'final-attempt', revoke: { status: 'DISABLED' } })).slice(-5),
    ['bytes', 'return', 'attempt', 'auth', 'end']);
  assert.deepEqual((await held({ rerun: true })).slice(-3), ['return', 'attempt', 'end']);
  process.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  assert.deepEqual(await held({}), ['end']);
});

test('a disconnected owner cancels the WorkDrive download before any further read or response', async t => {
  const { open } = ownerResponseFixture(t);
  const result = await open({ disconnect: true });
  assert.deepEqual(result.effects, ['user', 'auth', 'admin', 'begin', 'auth', 'attempt', 'download', 'auth',
    'disconnected', 'cancelled']);
  assert.equal(result.status, undefined);
  assert.equal(result.body, undefined);
  assert.equal(result.headers['Content-Type'], undefined);
});

test('owner authentication never retries, cancels stalled transport and keeps diagnostic output unchanged', async t => {
  const principalData = { user_id: '12', email_id: 'Owner@example.invalid', status: 'ACTIVE',
    is_confirmed: true, role_details: { role_name: 'App User', role_id: '14' } };
  const session = sdkFixture({ credentialType: 'user', principalData });
  t.after(() => session.restore());
  const { currentPrincipal, assertCurrentOwner } = createReportRunTransport({ app: session.app });
  const expected = sha256(canonicalJson({ email: 'owner@example.invalid', userId: '12' }));
  const held = { code: 'REPORT_RUN_RECONCILIATION_REQUIRED' };
  assert.deepEqual(await currentPrincipal(), { userId: '12', roleId: '14', roleName: 'App User', status: 'ACTIVE' });
  assert.equal(await assertCurrentOwner(expected), undefined);
  session.mode = 'network_error';
  await assert.rejects(assertCurrentOwner(expected), held);
  assert.equal(session.clientCalls, 3);
  session.mode = 'stall';
  const controller = new AbortController();
  const waiting = assertCurrentOwner(expected, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(waiting, held);
  assert.equal(session.clientCalls, 4);
  assert.ok(session.created.at(-1).destroyed);
  let resume;
  const delay = new Promise(resolve => { resume = resolve; });
  t.mock.method(session.app, 'authenticateRequest', () => delay);
  const short = createReportRunTransport({ app: session.app, timeoutMs: 15 });
  await assert.rejects(short.assertCurrentOwner(expected), held);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.clientCalls, 4);
});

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

test('cold final inspection starts with only managed readers and cannot authorize its own archive', async t => {
  const create = stagedArchive(t, undefined, 'createManagedTelnyxFinalInspection');
  const { input, effects, statements } = archiveFixture();
  const { app, runtimeConfig, analyticsConfig, inventory, crm } = input;
  const { archive, pdfRendererDigest, workdriveContractDigest, ...installation } = input.acceptance;
  const { scopeSha256, finalSourceDigest } = archive;
  const finalInspection = { scopeSha256, finalSourceDigest };
  const acceptance = { ...installation, finalInspection };
  const settings = { app, runtimeConfig, analyticsConfig, inventory, crm, acceptance };
  const inspect = create(settings);
  assert.equal(Object.isFrozen(inspect), true);
  assert.deepEqual(Object.getOwnPropertyNames(inspect).sort(), ['length', 'name']);
  await assert.rejects(inspect({ finalSourceDigest }), REQUIRED);
  for (const key of ['readCompleteScope', 'fetchImpl', 'pdfBinding', 'workdriveBinding', 'readArchiveReview']) {
    assert.throws(() => create({ ...settings, [key]: blocked }), REQUIRED);
  }
  for (const patch of [{ archive }, { finalInspection: archive }, { finalInspection: { ...finalInspection,
    scopeSha256: '6'.repeat(64) } }, { analyticsContractDigest: null }]) {
    assert.throws(() => create({ ...settings, acceptance: { ...acceptance, ...patch } }), REQUIRED);
  }
  const archiveFactory = stagedArchive(t);
  assert.throws(() => archiveFactory({ ...input, acceptance: { ...input.acceptance, finalInspection } }), REQUIRED);
  const short = create({ ...settings, acceptance: { ...acceptance, expiresAt: Date.now() + 30000 } });
  await assert.rejects(short(), REQUIRED);
  assert.deepEqual(effects, none);
  inventory.binding.deploymentId = 'telnyx_dev_v1_B';
  await assert.rejects(inspect(), { code: 'DRAFT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(statements, ["SELECT * FROM RevenueDeskDeployments WHERE DEPLOYMENT_ID = 'telnyx_dev_v1_A'"]);
  app.config.environment = 'Production';
  await assert.rejects(inspect(), REQUIRED);
  assert.deepEqual(effects, { ...none, query: 1 });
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

test('cold publication binds three independent reviews without accepting a recipient, file or delivery hook', async t => {
  const create = stagedArchive(t, undefined, 'createManagedTelnyxSummaryPublication');
  const { input, effects } = archiveFixture();
  const { reviewKey, readArchiveReview, ...base } = input;
  const ownerKey = generateKeyPairSync('ed25519').publicKey;
  const publicationKey = generateKeyPairSync('ed25519').publicKey;
  const fingerprint = key => sha256(key.export({ type: 'spki', format: 'der' }));
  const { clientId, deploymentId, sourceRevision, configurationVersionId, projectId } = input.inventory.binding;
  input.acceptance.ownerSummary = {
    identity: { environment: 'development', clientId, deploymentId, configurationVersionId,
      sourceRevision, periodStart: '2026-09-01', periodEnd: '2026-09-08' },
    ownerSha256: sha256('owner'), manifestSha256: sha256('manifest'), projectId, ownerKeySha256: fingerprint(ownerKey),
  };
  input.acceptance.summaryPublication = { keySha256: fingerprint(publicationKey) };
  const options = { ...base, ownerKey, publicationKey, readOwnerReview: blocked, readPublicationReview: async () => blocked() };
  for (const extra of [{ reviewKey, readArchiveReview }, { publicationKey: reviewKey }, { publicationKey: ownerKey },
    { ownerKey: reviewKey }, { readPublicationReview: blocked }, { readOwnerReview: input.crm.readDeal },
    { recipient: 'other' }, { documents: [] }, { deliveryFactory: blocked },
    { inventory: { ...input.inventory, manualRestoration: input.inventory.automaticRestoration } }]) {
    assert.throws(() => create({ ...options, ...extra }), REQUIRED);
  }
  const publish = create(options);
  assert.ok(Object.isFrozen(publish));
  await assert.rejects(publish({ role: 'summary' }), REQUIRED);
  assert.deepEqual(effects, none);
  await assert.rejects(publish(), { code: 'DRAFT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(effects, { ...none, query: 1 });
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
