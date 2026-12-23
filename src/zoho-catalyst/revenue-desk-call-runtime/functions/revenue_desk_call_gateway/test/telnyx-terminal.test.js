'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { canonicalJson, sha256, deploymentFact, callFact, createOutboxRow, opaqueKeys } = require('../lib/analytics-outbox');
const { createRuntimeService, loadDeployment, resolverMetadata } = require('../lib/runtime-service');
const { createPilotConnections, createAssistedPilotConnections, assistedPilotScope,
  assistedAdmissionDigest, assistedReservation } =
  require('../lib/pilot-connections');
const { createAutomaticCutoffJobHandler } = require('../lib/job-handler');
const { officeReferences } = require('../lib/telnyx-office');
const { takeOfficeDraft, dispatchOfficeDraft } = require('../lib/telnyx-terminal');
const { createSafeConsoleLogger } = require('../lib/logging');
const { queryClientReport, isClientCallDetails, isTelnyxDraftDetails, telnyxDraftSnapshot,
  telnyxDraftCallbackRequests, telnyxDraftOfficeReceipts, telnyxDraftRequestKinds } = require('../lib/reporting');
const { projectRawUsageEvidence } = require('../lib/raw-usage-evidence');
const { createCatalystStore, createTelnyxFinalStore } = require('../lib/catalyst-store');
const { keyedDigest } = require('../lib/security');
const { DEPLOYMENT_CAS_FIELDS } = require('../lib/route-control-service');
const { authorizationReceiptRow } = require('../lib/approval-control');
const { authorizationEventHash, authorizationReceiptFingerprint } = require('../lib/authorization-receipt');
const { contract } = require('../lib/service-area-tool');
const { declarationFingerprint } = require('../lib/service-area-configuration');
const { loadPostalSnapshot } = require('../lib/postal-index-loader');
const manifest = require('../contracts/postal-snapshot.json');
const { runtimeFixture, retryJobRequest, authorizationRows, payloadInbound, eventPayload, NOW } = require('./runtime-fixture');
const { createAnalyticsClient } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/analytics-client');
const { TARGET_TABLE_NAMES } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/config');
const { parseOutboxRow, targetRow, readbackColumns } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/facts');
const { createAnalyticsSyncService } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/service');
const { MemoryStore, serviceConfig, viewColumns } = require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers');
const { createTelnyxSettledSourceReader, createTelnyxFinalSourceReader, createTelnyxCrmProjectionReader,
  createTelnyxPrivateDraftReader, createTelnyxOutcomeReader, createTelnyxPrivatePacketReader, takeTelnyxPacketSources } =
  require('../../../../revenue-desk-analytics/tools/read-reconciled-free-test-input');
const { isPreparedFreeTestDocument, pdfDocumentIdentity, preparePdfFromSource, prepareTelnyxPacketPdfs } =
  require('../../../../revenue-desk-analytics/tools/prepare-free-test-draft');
const { createWorkDriveDraftWriter } = require('../../../../revenue-desk-analytics/tools/prepare-workdrive-draft');
const { createTelnyxReviewArchive, createTelnyxSummaryPublication } =
  require('../../../../revenue-desk-analytics/tools/create-durable-report-composition');
const { createWorkDriveDraftFixture } =
  require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers/workdrive-draft-fixture');
const { fixture: reportRuns } =
  require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers/report-successor-fixture');
const { createReportDeliveryStorageReader, createArchiveOwnerSummaryReader } =
  require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-delivery-storage');
const { createNativePdfRenderer, VERSION: PDF_VERSION } =
  require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/native-pdf-renderer');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } =
  require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');
const { createReportCheckpointReattestor } =
  require('../../../../revenue-desk-analytics/tools/reattest-report-checkpoints');
const { createRestoredBatchReservation } =
  require('../../../../revenue-desk-analytics/tools/create-restored-batch-reservation');
const { createRestoredFinalHandoff } =
  require('../../../../revenue-desk-analytics/tools/create-restored-final-handoff');
const { createRestoredCrmHandoff } =
  require('../../../../revenue-desk-analytics/tools/create-restored-crm-handoff');
const { reportOperationStore } = require('../../../../revenue-desk-release/test/helpers/free-test-demo');
const { createLifecycleHandler } = require('../../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/lifecycle-handler');
const { factRowsetDigest, readbackRowsetDigest } = require('../../../../revenue-desk-analytics/tools/build-free-test-report');
const { parseReportSummary, reportSummaryPatch } =
  require('../../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/report-summary');
const { PROTECTED_FIELDS } = require('../../../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/versioned-report');
const { reportSummaryIdentity } = require('../lib/crm-report-outbox');

const purpose = 'telnyx_free_test_development_v1';
const admission = generateKeyPairSync('ed25519');
const terminal = generateKeyPairSync('ed25519');
const operatorVerifier = generateKeyPairSync('ed25519').publicKey;
const restorationVerifier = generateKeyPairSync('ed25519').publicKey;
const id = value => sha256(String(value));

function signed(kind, facts, key) {
  return [{ facts, signature: sign(null, Buffer.from(purpose + '/' + kind + '\0' + canonicalJson(facts)),
    key.privateKey).toString('hex') }];
}

function setup({ historical = false, legacyId = false, approvedZip = false, routeEvidenceRef, actualStartAt,
  requestKindRequired = false, connectionFenceRequired = false,
  terminalSigner = terminal, operatorKey = operatorVerifier, observerKey = restorationVerifier, originalRoute,
  zipConfirmedAt = '2026-08-20T11:30:00.000Z' } = {}) {
  const { config, store, clock, env, catalystSdk } = runtimeFixture();
  clock.value = NOW - 5000;
  const entries = new Map();
  const seals = new Map();
  function snapshot(index = 1, company = 'A') {
    const identity = company + index;
    if (!entries.has(identity)) {
      const current = rows('DEPLOYMENT_TABLE').find(row => row.CLIENT_ID === 'client_' + company);
      entries.set(identity, { consentedAt: clock.value - 1000, admittedAt: clock.value,
        handledCount: current.HANDLED_COUNT });
    }
    return entries.get(identity);
  }
  const rows = name => store.rows.get(config.tables[name]);
  // Exercise the real bounded selectors. Only the SDK
  // transport is substituted, backed by the fixture's durable receipt rows.
  const selectors = createCatalystStore({ datastore() { assert.fail(); },
    zcql: () => ({ async executeZCQLQuery(statement) {
      const pair = /^SELECT \* FROM RevenueDeskEventReceipts WHERE EVENT_KEY = '(approval_[a-f0-9]{64})' OR EVENT_KEY = '(activation_[a-f0-9]{64})' LIMIT 3$/.exec(statement);
      if (pair) {
        // The provider may return either order. Both reads use the same
        // durable rows as the single-key reader, including revocations.
        return [...rows('EVENT_RECEIPT_TABLE'), ...store.authorizationRows]
          .filter(row => row.EVENT_KEY === pair[1] || row.EVENT_KEY === pair[2])
          .sort((a, b) => a.EVENT_KEY.localeCompare(b.EVENT_KEY))
          .slice(0, 3).map(row => ({ RevenueDeskEventReceipts: structuredClone(row) }));
      }
      if (statement.includes("RECEIPT_KIND = 'telnyx_connection'") && statement.includes('WHERE EVENT_KEY =')) {
        const selector = /^SELECT \* FROM RevenueDeskEventReceipts WHERE EVENT_KEY = '(tel_[a-f0-9]{64})' OR EVENT_KEY = '(tel_[a-f0-9]{64})' OR \(DEPLOYMENT_ID = '(telnyx_dev_v1_\w+)' AND RECEIPT_KIND = 'telnyx_connection'(?: AND CALL_KEY = '(call_[a-f0-9]{64})')?\) LIMIT 100$/.exec(statement);
        assert.ok(selector);
        return rows('EVENT_RECEIPT_TABLE').filter(row => row.EVENT_KEY === selector[1] || row.EVENT_KEY === selector[2]
          || (row.DEPLOYMENT_ID === selector[3] && row.RECEIPT_KIND === 'telnyx_connection'
            && (!selector[4] || row.CALL_KEY === selector[4])))
          .toReversed().slice(0, 100).map(row => ({ RevenueDeskEventReceipts: structuredClone(row) }));
      }
      if (statement.includes('RECEIPT_KIND =')) {
        const selected = /^SELECT \* FROM RevenueDeskEventReceipts WHERE DEPLOYMENT_ID = '(telnyx_dev_v1_\w+)' AND \((RECEIPT_KIND = '\w+'(?: OR RECEIPT_KIND = '\w+'){1,3})\) ORDER BY RECEIVED_AT ASC, ROWID ASC LIMIT 100$/.exec(statement);
        assert.ok(selected);
        const kinds = [...selected[2].matchAll(/'(\w+)'/g)].map(match => match[1]);
        return rows('EVENT_RECEIPT_TABLE').filter(row => row.DEPLOYMENT_ID === selected[1]
          && kinds.includes(row.RECEIPT_KIND)).sort((a, b) => a.RECEIVED_AT.localeCompare(b.RECEIVED_AT)
            || Number(a.ROWID) - Number(b.ROWID)).slice(0, 100).map(row => ({ RevenueDeskEventReceipts: row }));
      }
      const match = /^SELECT EVENT_KEY FROM RevenueDeskEventReceipts WHERE EVENT_KEY = '(tel_[a-f0-9]{64})' OR EVENT_KEY = '(tel_[a-f0-9]{64})' LIMIT 1$/.exec(statement);
      assert.ok(match);
      return rows('EVENT_RECEIPT_TABLE').filter(row => row.EVENT_KEY === match[1] || row.EVENT_KEY === match[2])
        .slice(0, 1).map(({ EVENT_KEY }) => ({ RevenueDeskEventReceipts: { EVENT_KEY } }));
    } }),
  }, config);
  store.hasTelnyxAdmissionBlocker = selectors.hasTelnyxAdmissionBlocker;
  store.queryTelnyxReportGroup = selectors.queryTelnyxReportGroup;
  store.queryTelnyxReportAuthorizationPair = selectors.queryTelnyxReportAuthorizationPair;
  const [deployment] = rows('DEPLOYMENT_TABLE');
  const original = company => originalRoute ?? id('original after-hours handling ' + company);
  const verifierRefs = [operatorKey, observerKey].map(key => sha256(key.export({ format: 'der', type: 'spki' })));
  function candidate(index = 1, changes = {}) {
    const { company = 'A', pin, admitted, ended } = changes;
    const selected = rows('DEPLOYMENT_TABLE').find(row => row.CLIENT_ID === 'client_' + company);
    const binding = {
      purpose, projectId: config.projectId, sourceRevision: config.sourceRevision,
      clientId: selected.CLIENT_ID, deploymentId: selected.DEPLOYMENT_ID,
      configurationVersionId: selected.ACTIVE_CONFIGURATION_VERSION_ID, journeyId: 'journey_' + company.toLowerCase(),
      activationEventKey: selected.ACTIVATION_EVENT_KEY,
      routeEvidenceRef: routeEvidenceRef ?? id(JSON.stringify([purpose, 'after-hours-stop/1', original(company), ...verifierRefs])),
      accountRef: id('account'), assistantRef: id('assistant'), authorizationRef: id('authority'),
      noticeRef: id('notice'), ...(requestKindRequired ? { requestKindRequired: true } : {}),
      ...(connectionFenceRequired ? { connectionFenceRequired: true } : {}), ...pin,
    };
    const admissionRef = id('admission' + index);
    const entry = {
      scope: id(canonicalJson(binding)), admissionRef, sessionRef: id('session' + index),
      decision: 'after_hours_admitted', preConsentMedia: 'isolated', consent: 'full_notice_single_fresh_affirmative',
      legRef: id('leg' + index), consentRef: id('consent' + index),
      ...snapshot(index, company), ...admitted,
    };
    const connection = {
      admissionSeal: seals.get(company + index), admissionDigest: id(canonicalJson(entry)), sessionRef: entry.sessionRef, legRef: entry.legRef,
      conversationRef: id('conversation' + index), status: 'connected_ended', connectedAt: entry.admittedAt + 1000,
      conversationEndedAt: entry.admittedAt + 3000, disconnectedAt: entry.admittedAt + 4000, aiDurationMs: 1901, ...ended,
    };
    return { binding, admissionRef, admissionKey: admission.publicKey, terminalKey: terminalSigner.publicKey,
      readAdmission: async () => signed('admission', entry, admission),
      readTerminal: async () => signed('terminal', connection, terminalSigner), ...changes.sources };
  }
  if (approvedZip) {
    const [version] = rows('CONFIGURATION_VERSION_TABLE');
    const serviceArea = { cities: [], zips: ['66215'] };
    version.CONFIGURATION_JSON = JSON.stringify({ ...JSON.parse(version.CONFIGURATION_JSON), serviceArea,
      serviceAreaResolution: { schemaVersion: 1, approvedCoverage: { status: 'contractor_approved', ...serviceArea },
        policy: {}, snapshotSha256: manifest.sha256,
        confirmation: { confirmedAt: zipConfirmedAt, reference: 'synthetic_geography_review',
          declarationSha256: declarationFingerprint(serviceArea) } } });
  }
  if (!legacyId) {
    store.authorizationRows = rows('DEPLOYMENT_TABLE').flatMap((row, index) => {
      const version = rows('CONFIGURATION_VERSION_TABLE')[index];
      row.DEPLOYMENT_ID = 'telnyx_dev_v1_' + row.DEPLOYMENT_ID;
      version.DEPLOYMENT_ID = row.DEPLOYMENT_ID;
      version.CONFIGURATION_JSON = JSON.stringify({ ...JSON.parse(version.CONFIGURATION_JSON),
        deploymentId: row.DEPLOYMENT_ID });
      return authorizationRows(row, version, index === 0 ? 'A' : 'B', config.authorizationEventSecret);
    });
  }
  if (!historical) {
    const signers = [admission, terminalSigner].map(key => sha256(key.publicKey.export({ format: 'der', type: 'spki' })));
    store.authorizationRows = rows('DEPLOYMENT_TABLE').flatMap((row, index) => {
      const company = index === 0 ? 'A' : 'B';
      const scope = id(canonicalJson(candidate(1, { company }).binding));
      const readback = 'readback_' + id(JSON.stringify([purpose, 'route', row.APPROVED_ROUTE_FINGERPRINT,
        scope, ...signers]));
      // Mirror the two controller mutations represented by authorizationRows.
      row.COUNT_VERSION = 2;
      return authorizationRows(row, rows('CONFIGURATION_VERSION_TABLE')[index], company,
        config.authorizationEventSecret, readback, actualStartAt);
    });
  }
  entries.clear();
  const host = { config, store, now: () => clock.value };
  function admissionCandidate(i, changes) {
    return { ...candidate(i, changes), admissionRestoration: {
      operatorKey, observerKey, originalRoute: original(changes?.company ?? 'A'),
    } };
  }
  async function admit(i = 1, changes) {
    const result = await createRuntimeService({ ...host, telnyxTerminal: admissionCandidate(i, changes) }).admit();
    seals.set((changes?.company || 'A') + i, result.admissionSeal);
    return result;
  }
  async function run(i = 1, changes) {
    clock.value = Math.max(clock.value, snapshot(i, changes?.company).admittedAt + 5000);
    return createRuntimeService({ ...host, telnyxTerminal: candidate(i, changes) }).settle();
  }
  async function connected(i, changes) {
    await admit(i, changes);
    return run(i, changes);
  }
  return { host, env, catalystSdk, run, admit, connected, candidate, admissionCandidate, rows, clock, deployment, calls: rows('CANONICAL_CALL_TABLE'),
    receipts: rows('EVENT_RECEIPT_TABLE') };
}

// The external journals enumerate their own records. Do not build an expected
// inventory by scanning the same Catalyst rows the reader needs to verify.
function inventoryInput(f, indexes = [], terminalIndexes = indexes, company = 'A') {
  const { binding, admissionKey, terminalKey } = f.candidate(1, { company });
  const list = (kind, signer, refs) => async reference => {
    const entries = await Promise.all(refs.map(async index => {
      const candidate = f.candidate(index, { company });
      const [entry] = await (signer === admission ? candidate.readAdmission() : candidate.readTerminal());
      return entry.facts;
    }));
    const facts = { ...reference, observedAt: f.clock.value, status: 'closed_complete',
      count: entries.length, entriesDigest: id(JSON.stringify(entries.map(item => id(canonicalJson(item))))) };
    return [{ ...signed(kind, facts, signer)[0], entries }];
  };
  return { binding, admissionKey, terminalKey,
    readAdmissionInventory: list('admission_inventory', admission, indexes),
    readTerminalInventory: list('terminal_inventory', terminal, terminalIndexes) };
}

async function expire(f) {
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
}

const inventory = (f, input = inventoryInput(f)) => createRuntimeService({
  ...f.host, telnyxTerminal: input,
}).reconcileInventory();

// Use the actual Analytics metadata, export and stored-row verification
// against a synthetic transport. No outbox entry is persisted.
async function analyticsFixture(f, imported = null) {
  f.clock.value += 1000;
  const { store, config, now } = f.host;
  const deployment = await loadDeployment(store, f.deployment, config);
  function asStored(type, row) {
    return Object.fromEntries(readbackColumns(type).map(field => [field, row[field] ?? null]));
  }
  function project(type, fact) {
    const outbox = createOutboxRow(type, fact, new Date(now()).toISOString());
    return asStored(type, targetRow(parseOutboxRow(outbox, 'development')));
  }
  const closedAt = [f.deployment.STOPPED_AT, ...f.receipts
    .filter(row => row.RECEIPT_KIND === 'telnyx_terminal').map(row => row.PROCESSED_AT)].sort().at(-1);
  const data = imported ? Object.fromEntries(['deployment', 'call', 'final_test_result'].map(type =>
    [type, [...imported.get(type).values()].map(row => asStored(type, row))])) : {
    deployment: [project('deployment', deploymentFact(config, deployment, { ...f.deployment, UPDATED_AT: closedAt }))],
    call: f.calls.map(row => project('call', callFact(config, row, JSON.parse(row.CANONICAL_CALL_JSON)))),
    final_test_result: [],
  };
  const targets = Object.fromEntries(Object.keys(data).map((type, i) =>
    [type, { viewId: String(1000 + i), table: TARGET_TABLE_NAMES[type] }]));
  const provider = { apiBaseUrl: 'https://analytics.invalid', workspaceId: '5001', organizationId: '5101', targets };
  const reads = [];
  const client = createAnalyticsClient({ now,
    config: { ...config, provider, responseMaxBytes: 1048576, analyticsTimeoutMs: 2000 },
    readAuthorizationProvider: async () => 'synthetic',
    writeAuthorizationProvider: async () => assert.fail('No write authority'),
    fetchImpl: async (url, { method }) => {
      const type = Object.keys(targets).find(key => url.includes('/views/' + targets[key].viewId));
      const { viewId, table } = targets[type];
      assert.equal(method, 'GET');
      const query = new URL(url).searchParams.get('CONFIG');
      const readingFacts = new URL(url).pathname.endsWith('/data');
      if (readingFacts) {
        reads.push(type);
        assert.doesNotMatch(JSON.parse(query).criteria, /RECORD_KEY|CALL_KEY/);
      } else assert.deepEqual(JSON.parse(query), { withInvolvedMetaInfo: true });
      const body = readingFacts ? data[type] : { status: 'success', data: { views: {
        viewId, viewName: table, viewType: 'Table', workspaceId: provider.workspaceId, orgId: provider.organizationId,
        columns: viewColumns(type),
      } } };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    },
  });
  return { data, reads, read: client.readCompleteScope };
}

const reportSources = (f, input, readCompleteScope) => createRuntimeService({
  ...f.host, telnyxTerminal: { ...input, readCompleteScope },
});

const settledSources = (f, input, analyticsStore, readCompleteScope) => createRuntimeService({
  ...f.host, telnyxTerminal: { ...input, readCompleteScope,
    readSettledSources: createTelnyxSettledSourceReader({ analyticsStore, now: f.host.now }) },
});

const finalPreparation = (f, input, store, read, prepareForSettlementDigest) =>
  settledSources(f, { ...input, prepareForSettlementDigest }, store, read);

const preparation = (f, input, prepareForInventoryDigest) => createRuntimeService({
  ...f.host, telnyxTerminal: { ...input, prepareForInventoryDigest },
});

// Exercise the existing daily rollup, durable states and checkpoints. Only the
// remote job protocol and storage are replaced, and the tables start empty.
function syntheticSync(f, loseReply = false) {
  const store = new MemoryStore();
  const tables = new Map(['deployment', 'call', 'daily_metric', 'final_test_result'].map(type => [type, new Map()]));
  const jobs = new Map();
  const submissions = [];
  const job = rows => {
    const jobId = String(1000 + jobs.size);
    jobs.set(jobId, structuredClone(rows));
    return { jobId };
  };
  const adapter = {
    async submitBatch(type, rows) {
      submissions.push(type);
      for (const row of rows) tables.get(type).set(row.RECORD_KEY, structuredClone(row));
      if (loseReply && type === 'call') throw new Error('Synthetic lost import reply');
      return job(rows);
    },
    async pollImport(id) {
      const count = jobs.get(id).length;
      return { state: 'complete', totalRows: count, acceptedRows: count, rejectedRows: 0 };
    },
    async startReadback(type, rows) {
      return job(rows.map(row => tables.get(type).get(row.RECORD_KEY)));
    },
    async pollReadback(id) { return { state: 'complete', rows: jobs.get(id) }; },
  };
  async function sync(rows) {
    for (const row of rows) await store.ensureOutbox(row);
    const service = createAnalyticsSyncService({ store, adapter, now: f.host.now,
      config: serviceConfig({ sourceRevision: f.host.config.sourceRevision }) });
    for (let i = 0; i < 80; i += 1) {
      const result = await service.run();
      if (['Idle', 'ReconciliationRequired', 'TerminalFailure'].includes(result.state)) return result.state;
      f.clock.value += 30_000;
    }
    assert.fail('Analytics sync did not settle');
  }
  return { sync, tables, submissions, store };
}

test('Retell cannot claim a signed Telnyx deployment before or after its first admission', async () => {
  await assert.rejects(setup({ legacyId: true }).admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  for (const admitted of [false, true]) {
    const f = setup();
    if (admitted) await f.admit();
    const worker = createRuntimeService({ ...f.host, jobAdapter: {
      enqueueProcessEvent: async () => ({ jobId: 'synthetic' }),
    } });
    const inbound = await worker.resolveInbound(payloadInbound('A', f.clock.value), {
      signatureTimestamp: f.clock.value, requestFingerprint: id('synthetic-inbound'),
    });
    assert.deepEqual(inbound.response, { call_inbound: { reject: true } });
    const deployment = await loadDeployment(f.host.store, f.deployment, f.host.config);
    const metadata = resolverMetadata(f.host.config, deployment, 'corr_' + 'a'.repeat(32),
      new Date(f.clock.value).toISOString());
    for (const [index, binding] of [undefined, metadata].entries()) {
      const payload = eventPayload('call_ended', 'synthetic_' + index, binding);
      await worker.acceptEvent(payload, Buffer.from(JSON.stringify(payload)));
      await assert.rejects(worker.processEventReceipt(f.receipts.at(-1).EVENT_KEY),
        { code: 'CALL_OWNERSHIP_UNRESOLVED' });
    }
    await assert.rejects(worker.resolveServiceAreaForCall({ name: contract.name, args: {},
      call: { ...eventPayload('call_ended', 'synthetic_tool', metadata).call, start_timestamp: f.clock.value,
        call_type: 'phone_call', direction: 'inbound', call_status: 'ongoing' },
    }), { code: 'CALL_OWNERSHIP_UNRESOLVED' });
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
    if (!admitted) await f.admit();
    await f.run();
    assert.equal(f.deployment.HANDLED_COUNT, 1);
  }
});

test('direct reporting and expiry never project zero calls from orphaned Telnyx reservations', async () => {
  for (const removed of ['telnyx_session', 'telnyx_leg', 'telnyx_consent', 'telnyx_admission']) {
    const f = setup();
    await f.admit();
    f.receipts.splice(f.receipts.findIndex(row => row.RECEIPT_KIND === removed), 1);
    const id = f.deployment.DEPLOYMENT_ID;
    const worker = createRuntimeService(f.host);
    const report = () => queryClientReport(f.host.store, f.host.config, 'client_A', id, f.clock.value);
    await assert.rejects(report(), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
    await assert.rejects(worker.reconcileDeployment(id), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    await assert.rejects(report(), { code: 'REPORT_RECONCILIATION_REQUIRED' });
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
    assert.equal(f.rows('OPERATION_TABLE').length + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  }
});

test('a connected Telnyx hangup consumes one call without inventing intake, duration or dispatch', async () => {
  const f = setup();
  const service = createRuntimeService({ ...f.host, telnyxTerminal: f.admissionCandidate() });
  assert.deepEqual(Object.keys(service), ['admit', 'settle']);
  assert.equal(createRuntimeService(f.host).settle, undefined);
  assert.equal(createRuntimeService(f.host).admit, undefined);
  const admitted = await f.admit();
  assert.equal(admitted.status, 'AdmissionRecorded');
  assert.equal(admitted.duplicate, false);
  assert.match(admitted.admissionSeal, /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.admit(), { ...admitted, duplicate: true });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(await f.run(), { status: 'ConnectedIntakeHeld', duplicate: false });
  assert.deepEqual(await f.run(), { status: 'ConnectedIntakeHeld', duplicate: true });
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 6);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].PROCESSING_STATE, 'AwaitingAnalysis');
  const fact = JSON.parse(f.calls[0].CANONICAL_CALL_JSON);
  assert.equal(fact.provider, 'telnyx');
  assert.equal(fact.aiDurationMs, 1901);
  assert.equal(fact.connectedWindowMs, 2000);
  for (const key of ['durationMs', 'callbackNumber', 'value', 'callerName', 'transcript', 'sessionRef']) {
    assert.equal(Object.hasOwn(fact, key), false);
  }
  await f.connected(2, { ended: { aiDurationMs: null } });
  assert.equal(JSON.parse(f.calls[1].CANONICAL_CALL_JSON).aiDurationMs, null);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_OWNERSHIP_CONFLICT' });
  const usage = projectRawUsageEvidence({ rows: f.calls, complete: true, scope: {
    environment: 'development', clientId: fact.clientId, deploymentId: fact.deploymentId,
    configurationVersion: fact.configurationVersion, configurationVersionId: fact.configurationVersionId,
  } });
  assert.equal(usage.calls.length, 2);
  assert.ok(usage.calls.every(row => row.holds.includes('schema_unsupported') && row.durationMs === null));
  assert.equal(usage.billingAuthority, false);
  assert.equal(usage.billableMinutes, null);
  for (const table of ['NOTIFICATION_TABLE', 'ANALYTICS_OUTBOX_TABLE', 'OPERATION_TABLE']) {
    assert.equal(f.rows(table).length, 0);
  }
});

test('only two independent signed readbacks for one pinned Development admission are accepted', async () => {
  const f = setup();
  const make = options => createRuntimeService({ ...f.host, telnyxTerminal: f.admissionCandidate(), ...options });
  assert.throws(() => make({ config: { ...f.host.config, environment: 'production' } }));
  assert.throws(() => make({ mailAdapter: {} }));
  assert.throws(() => make({ telnyxTerminal: { ...f.candidate(), terminalKey: admission.publicKey } }));
  await assert.rejects(make().admit({ deploymentId: 'deployment_B' }));
  await assert.rejects(make().settle({ deploymentId: 'deployment_B' }));
  const altered = async () => {
    const response = await f.candidate().readTerminal();
    response[0].facts.aiDurationMs = 100;
    return response;
  };
  const other = generateKeyPairSync('ed25519');
  const resign = async () => signed('terminal', (await f.candidate().readTerminal())[0].facts, other);
  for (const changes of [
    { sources: { readTerminal: resign, terminalKey: other.publicKey } },
    { sources: { readAdmission: () => [] } },
    { sources: { readAdmission: () => f.candidate(2).readAdmission() } },
    { pin: { clientId: 'client_B' } }, { pin: { purpose: 'synthetic_demo_qa' } },
    { pin: { journeyId: 'journey_b' } }, { pin: { sourceRevision: 'b'.repeat(40) } },
    { pin: { routeEvidenceRef: id('other') } }, { pin: { accountRef: id('other') } },
    { admitted: { consentRef: null } }, { admitted: { consentedAt: NOW } },
    { admitted: { decision: 'refused' } }, { admitted: { consent: 'early_digit' } },
    { admitted: { preConsentMedia: 'shared' } },
    { admitted: { admittedAt: Date.parse(f.deployment.EXPIRES_AT) } },
    { admitted: { handledCount: 25 } }, { admitted: { handledCount: 1 } },
  ]) await assert.rejects(f.admit(1, changes), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 0);
  await f.admit();
  for (const changes of [
    { sources: { readTerminal: altered } }, { sources: { readTerminal: () => f.candidate(2).readTerminal() } },
    { sources: { readAdmission: () => [] } }, { admitted: { consentRef: id('changed') } },
    { ended: { admissionSeal: id('other') } }, { ended: { status: 'not_connected' } },
    { ended: { sessionRef: id('other') } }, { ended: { legRef: id('other') } },
    { ended: { disconnectedAt: NOW + 1 } }, { ended: { aiDurationMs: 2001 } },
    { ended: { aiDurationMs: '1901' } }, { ended: { transcript: 'unexpected' } },
  ]) await assert.rejects(async () => f.run(1, changes), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('reused session, admission or earlier customer evidence cannot change a settled count', async () => {
  const f = setup();
  await f.connected();
  const original = structuredClone(f.calls);
  await assert.rejects(f.admit(1, { company: 'B' }));
  await assert.rejects(f.run(1, { ended: { aiDurationMs: 1700 } }));
  await assert.rejects(f.admit(2, { admitted: { sessionRef: id('session1') } }));
  await assert.rejects(f.admit(1, { admitted: { sessionRef: id('new-session') } }));
  assert.deepEqual(f.calls, original);
  assert.equal(f.receipts.length, 6);
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 0]);
  await f.connected(2, { company: 'B' });
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 1]);
  f.calls[0].CANONICAL_CALL_JSON = JSON.stringify({ schemaVersion: 2 });
  await assert.rejects(f.admit(3));
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a lost count acknowledgment recovers from the same receipt without a second count or Retell retry', async () => {
  const f = setup();
  const mutate = f.host.store.mutate.bind(f.host.store);
  let lost = false;
  f.host.store.mutate = async (...args) => {
    const result = await mutate(...args);
    if (!lost && args[3] === 'COUNT_VERSION') {
      lost = true;
      throw new Error('lost response');
    }
    return result;
  };
  await f.admit();
  await assert.rejects(f.run(), /lost response/);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal((await f.run()).status, 'Processing');
  f.clock.value += 31_000;
  const worker = createRuntimeService(f.host);
  assert.equal((await worker.retryDueEvents()).examined, 0);
  assert.equal((await f.run()).status, 'ConnectedIntakeHeld');
  assert.equal(f.calls[0].HANDLED_RECORDED, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 6);
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('leg, consent and conversation ownership survive fresh sessions and simultaneous claimants', async () => {
  for (const shared of [
    { admitted: { legRef: id('leg1') } }, { admitted: { consentRef: id('consent1') } },
    { ended: { conversationRef: id('conversation1') } },
  ]) {
    const f = setup();
    const results = await Promise.allSettled([f.connected(1), f.connected(2, shared)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(f.deployment.HANDLED_COUNT, 1);
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.connected(3, { ...shared, company: 'B' }), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(f.rows('DEPLOYMENT_TABLE')[1].HANDLED_COUNT, 0);
  }
});

test('lost reservation replies require the exact owner and missing evidence cannot be recreated on replay', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].EVENT_TYPE?.endsWith('_owner') || args[2].EVENT_TYPE === 'admitted') throw new Error('lost confirmation');
    return result;
  };
  await f.connected();
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  f.receipts.splice(f.receipts.findIndex(row => row.RECEIPT_KIND === 'telnyx_consent'), 1);
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 5);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a partial reservation holds the report before canonical insertion or counting', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_consent') throw new Error('no durable owner');
    return insert(...args);
  };
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.host.store.insertUnique = insert;
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 2);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT + f.rows('OPERATION_TABLE').length, 0);
});

test('a stop during readback preserves earlier admissions and rejects admissions at the cutoff', async () => {
  for (const offset of [-5000, -4000]) {
    const f = setup();
    await f.admit();
    const stoppedAt = new Date(NOW + offset).toISOString();
    const sources = { readTerminal: async () => {
      Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested', STOPPED_AT: stoppedAt });
      return f.candidate().readTerminal();
    } };
    if (offset === -5000) {
      await assert.rejects(f.run(1, { sources }), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.receipts.length, 4);
      assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
    } else {
      await f.run(1, { sources });
      assert.equal(f.deployment.HANDLED_COUNT, 1);
    }
    await assert.rejects(f.admit(2));
    assert.equal(f.deployment.STOP_REASON, 'operator_requested');
    assert.equal(f.deployment.STOPPED_AT, stoppedAt);
  }
});

test('closed report history and existing Retell ownership never acquire new calls', async () => {
  const old = setup({ historical: true });
  await assert.rejects(old.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(old.receipts.length + old.calls.length + old.deployment.HANDLED_COUNT, 0);
  const f = setup();
  f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'inbound_resolution' });
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.receipts.pop();
  Object.assign(f.deployment, { TEST_STATUS: 'Completed', STOP_REASON: 'seven_day_limit_reached',
    STOPPED_AT: f.deployment.EXPIRES_AT, REPORT_RECONCILIATION_STATUS: 'Completed', REPORT_RECONCILIATION_VERSION: 1 });
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 1;
  await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length + f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('hangup cannot backfill admission or predate its final receipt, even with a valid earlier signature', async () => {
  const f = setup();
  let terminalReads = 0;
  await assert.rejects(f.run(1, { sources: { readTerminal() { terminalReads += 1; } } }),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(terminalReads + f.receipts.length + f.calls.length, 0);
  // A late decision cannot retroactively admit the already ended call.
  await f.admit();
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 4);
  assert.equal(f.deployment.HANDLED_COUNT, 0);

  const onTime = setup();
  await onTime.admit();
  await onTime.run(1, { ended: { connectedAt: NOW - 5000 }, sources: {
    async readTerminal(reference) {
      assert.equal(Object.hasOwn(reference, 'admissionSeal'), false);
      return onTime.candidate(1, { ended: { connectedAt: NOW - 5000 } }).readTerminal();
    },
  } });
  assert.equal(onTime.deployment.HANDLED_COUNT, 1);
});

test('a first delayed terminal survives the expiry scanner with no empty report or further admission', async () => {
  const f = setup();
  await f.admit();
  const worker = createRuntimeService(f.host);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(worker.reconcileDeployment(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(f.rows('OPERATION_TABLE').length + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  await assert.rejects(f.admit(2));
  await f.run();
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.deployment.STOP_REASON, 'seven_day_limit_reached');
  assert.equal(f.deployment.STOPPED_AT, f.deployment.EXPIRES_AT);
});

test('a competing admission or changed signer cannot take over the first reservation', async () => {
  const f = setup();
  const results = await Promise.allSettled([f.admit(), f.admit()]);
  assert.equal(results.filter(r => r.status === 'fulfilled' && !r.value.duplicate).length, 1);
  assert.equal(f.receipts.length, 4);
  await f.run();
  await assert.rejects(f.admit(2, { admitted: { handledCount: 0 } }), { code: 'TELNYX_EVIDENCE_HELD' });
  const second = f.candidate(2);
  let reads = 0;
  await assert.rejects(f.admit(2, { sources: { readAdmission: () => {
    reads += 1;
    return reads === 1 ? second.readAdmission() : f.candidate(2, { admitted: { legRef: id('changed') } }).readAdmission();
  } } }), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_admission').length, 1);
  await assert.rejects(f.run(2));
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('stop or expiry during reservation leaves no usable admission or connection', async () => {
  for (const reason of ['stop', 'expiry']) {
    const f = setup();
    const insert = f.host.store.insertUnique.bind(f.host.store);
    f.host.store.insertUnique = async (...args) => {
      const result = await insert(...args);
      if (args[2].RECEIPT_KIND === 'telnyx_consent') {
        if (reason === 'expiry') f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
        else Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested',
          STOPPED_AT: new Date(++f.clock.value).toISOString() });
      }
      return result;
    };
    await assert.rejects(f.admit());
    assert.equal(f.receipts.length, 3);
    await assert.rejects(f.run());
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  }
});

test('missing, replaced, or mixed-source owner evidence cannot settle or become a new admission', async () => {
  for (const change of ['missing', 'replaced', 'timestamp', 'revision']) {
    const f = setup();
    await f.admit();
    const proof = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_admission');
    if (change === 'missing') f.receipts.splice(f.receipts.indexOf(proof), 1);
    if (change === 'replaced') f.receipts[0].ROWID = '999';
    if (change === 'timestamp') proof.PROCESSED_AT = new Date(f.clock.value - 1).toISOString();
    if (change === 'revision') f.receipts[1].SOURCE_REVISION = 'a'.repeat(40);
    const saved = structuredClone(f.receipts);
    await assert.rejects(f.admit(), { code: 'TELNYX_EVIDENCE_HELD' });
    await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.receipts, saved);
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  }
});

test('a conflicting source arriving during the terminal write holds the count and the report', async () => {
  const f = setup();
  await f.admit();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[0] === f.host.config.tables.CANONICAL_CALL_TABLE) {
      f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'provider_event', STATUS: 'Completed' });
    }
    return result;
  };
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.deployment.HANDLED_COUNT, 0);
  assert.equal(f.calls[0].HANDLED_RECORDED, false);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, NOW),
    { code: 'REPORT_OWNERSHIP_CONFLICT' });
});

test('the same counter closes at 25 or expiry and holds incomplete intake during terminal settlement', async () => {
  for (const expired of [false, true]) {
    const f = setup();
    // Exercise the real adapter's column and ordering allowlists with no SDK I/O.
    const local = f.host.store.queryBounded.bind(f.host.store);
    const checked = createCatalystStore({ datastore() { assert.fail(); },
      zcql: () => ({ executeZCQLQuery: async () => [] }) }, f.host.config);
    f.host.store.queryBounded = async (...args) => {
      await checked.queryBounded(...args);
      return local(...args);
    };
    for (let i = 1; i <= 24; i += 1) await f.connected(i);
    await Promise.all([f.admit(25), f.admit(26)]);
    const end = Date.parse(f.deployment.EXPIRES_AT);
    f.clock.value = end + (expired ? 1 : -1);
    await Promise.all([f.run(25), f.run(25), f.run(26)]);
    assert.equal(f.deployment.HANDLED_COUNT, 26);
    assert.equal(f.deployment.STOP_REASON, expired ? 'seven_day_limit_reached' : 'call_limit_reached');
    assert.equal(f.deployment.STOPPED_AT, new Date(expired ? end : end - 1).toISOString());
    assert.equal(f.receipts.length, 156);
    const refs = Array.from({ length: 26 }, (_, i) => i + 1);
    const result = await inventory(f, inventoryInput(f, refs, refs.toReversed()));
    assert.equal(result.connectedCalls, 26);
    assert.equal(result.inFlightOvershoot, 1);
    assert.equal(result.status, 'InventoryVerifiedReportHeld');
    const analytics = await analyticsFixture(f);
    const matched = await reportSources(f, inventoryInput(f, refs), analytics.read).reconcileReportSources();
    assert.equal(matched.inventoryDigest, result.inventoryDigest);
    assert.equal(matched.inFlightOvershoot, 1);
    await assert.rejects(f.admit(27));
    assert.equal(f.calls.length, 26);
    assert.equal((await f.run(26)).duplicate, true);
    const owner = f.receipts.at(-1);
    const fingerprint = owner.PAYLOAD_FINGERPRINT;
    owner.PAYLOAD_FINGERPRINT = id('wrong owner');
    await assert.rejects(f.run(26), { code: 'TELNYX_EVIDENCE_HELD' });
    owner.PAYLOAD_FINGERPRINT = fingerprint;
    f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'provider_event' });
    await assert.rejects(f.run(26), { code: 'TELNYX_EVIDENCE_HELD' });
    f.receipts.pop();
    const worker = createRuntimeService(f.host);
    await assert.rejects(worker.reconcileDeployment(f.deployment.DEPLOYMENT_ID),
      { code: 'REPORT_RECONCILIATION_REQUIRED' });
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
    assert.equal(f.rows('OPERATION_TABLE').length, 0);
  }
});

for (const replay of [false, true]) {
  test(`the 25th count during the blocker lookup withholds a ${replay ? 'replayed' : 'new'} seal`, async () => {
    const f = setup();
    for (let i = 1; i <= 24; i += 1) await f.connected(i);
    await f.admit(25);
    if (replay) await f.admit(26);
    const { store } = f.host;
    const blocked = store.hasTelnyxAdmissionBlocker;
    store.hasTelnyxAdmissionBlocker = async (...keys) => {
      await f.run(25);
      return blocked(...keys);
    };
    await assert.rejects(f.admit(26), evidenceHeld);
    const cutoff = f.deployment.STOPPED_AT;
    assert.equal(f.deployment.STOP_REASON, 'call_limit_reached');
    assert.equal(f.deployment.HANDLED_COUNT, 25);
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_admission').length, 26);
    store.hasTelnyxAdmissionBlocker = blocked;
    await assert.rejects(f.admit(26), { code: 'CONFIGURATION_UNAVAILABLE' });
    // Only a seal actually returned before closure can support late settlement.
    if (replay) {
      assert.equal((await f.run(26)).duplicate, false);
      assert.equal((await f.run(26)).duplicate, true);
      assert.equal(f.deployment.HANDLED_COUNT, 26);
      assert.equal(f.deployment.STOPPED_AT, cutoff);
    } else {
      await assert.rejects(f.run(26), evidenceHeld);
      assert.equal(f.calls.length, 25);
    }
  });
}

test('a seal tied with the 25th count has no independent proof of earlier ownership', async () => {
  const f = setup();
  for (let i = 1; i <= 24; i += 1) await f.connected(i);
  await f.admit(25);
  f.clock.value += 5000;
  await f.admit(26);
  const recorded = f.receipts.at(-1).PROCESSED_AT;
  await f.run(25);
  assert.equal(f.deployment.STOPPED_AT, recorded);
  await assert.rejects(f.run(26), evidenceHeld);
  assert.equal(f.deployment.HANDLED_COUNT, 25);
  const refs = Array.from({ length: 26 }, (_, i) => i + 1);
  await assert.rejects(inventory(f, inventoryInput(f, refs)), evidenceHeld);
});

test('a true zero needs independent current signed empties and never closes a client report', async () => {
  const f = setup();
  const input = inventoryInput(f);
  const service = createRuntimeService({ ...f.host, telnyxTerminal: input });
  assert.deepEqual(Object.keys(service), ['reconcileInventory']);
  assert.equal(createRuntimeService(f.host).reconcileInventory, undefined);
  await assert.rejects(service.reconcileInventory(), { code: 'TELNYX_EVIDENCE_HELD' });
  await expire(f);
  const before = structuredClone(f.host.store.rows);
  const result = await service.reconcileInventory();
  assert.equal(result.status, 'InventoryVerifiedReportHeld');
  assert.equal(result.connectedCalls + result.inFlightOvershoot, 0);
  assert.match(result.inventoryDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await inventory(f), result);
  await assert.rejects(service.reconcileInventory({ stopReason: 'operator_requested' }));
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', f.deployment.DEPLOYMENT_ID, f.clock.value),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.deepEqual(f.host.store.rows, before);
});

test('an empty cache, stale challenge or unapproved signer cannot attest a closed journal', async () => {
  const f = setup();
  await expire(f);
  const input = inventoryInput(f);
  const other = generateKeyPairSync('ed25519');
  assert.throws(() => inventory(f, { ...input, readTerminalInventory: undefined }));
  assert.throws(() => inventory(f, { ...input, readTerminalInventory: input.readAdmissionInventory }));
  assert.throws(() => inventory(f, { ...input, ...f.candidate() }));
  assert.throws(() => createRuntimeService({ ...f.host, telnyxTerminal: input, mailAdapter: {} }));
  const cached = await input.readAdmissionInventory({
    scope: id(canonicalJson(input.binding)), challenge: id('previous'), stoppedAt: f.deployment.STOPPED_AT,
    stopReason: f.deployment.STOP_REASON,
  });
  const changed = (patch, signer = admission) => async ref => {
    const [{ facts, entries }] = await input.readAdmissionInventory(ref);
    return [{ ...signed('admission_inventory', { ...facts, ...patch }, signer)[0], entries }];
  };
  for (const reader of [
    () => [], () => [...cached, ...cached], () => cached, changed({}, terminal),
    changed({ scope: id('other deployment') }), changed({ status: 'partial' }), changed({ count: 1 }),
    changed({ entriesDigest: id('foreign') }), changed({ stoppedAt: null }), changed({ stopReason: 'other' }),
    changed({ observedAt: f.clock.value - 1 }), changed({ observedAt: f.clock.value + 1 }),
    changed({ unexpected: true }), () => { throw new Error('private vendor detail'); },
  ]) await assert.rejects(inventory(f, { ...input, readAdmissionInventory: reader }),
    { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(inventory(f, { ...input, terminalKey: other.publicKey }), { code: 'TELNYX_EVIDENCE_HELD' });
  const stalled = createRuntimeService({ ...f.host, config: { ...f.host.config, platformTimeoutMs: 10 },
    telnyxTerminal: { ...input, readTerminalInventory: () => new Promise(() => {}) } });
  await assert.rejects(stalled.reconcileInventory(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
});

test('unanswered and lost local admissions hold reconciliation until exact late settlement', async () => {
  const f = setup();
  await f.admit();
  await expire(f);
  await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  const original = f.receipts.splice(0);
  await assert.rejects(inventory(f, inventoryInput(f, [1], [])), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(inventory(f, inventoryInput(f, [], [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  f.receipts.push(...original);
  await f.run();
  const result = await inventory(f, inventoryInput(f, [1]));
  assert.equal(result.connectedCalls, 1);
  assert.equal(result.status, 'InventoryVerifiedReportHeld');
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.rows('NOTIFICATION_TABLE').length + f.rows('OPERATION_TABLE').length
    + f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
});

test('an operator stop still needs exact completed rollback evidence before inventory review', async () => {
  const f = setup();
  Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested',
    STOPPED_AT: new Date(f.clock.value).toISOString(), GO_LIVE_APPROVAL_STATUS: 'Revoked',
    COUNT_VERSION: f.deployment.COUNT_VERSION + 1 });
  await assert.rejects(inventory(f), { code: 'REPORT_RECONCILIATION_REQUIRED' });
});

test('automatic completion requires the approved state and every post-activation counter advance', async () => {
  const f = setup();
  await expire(f);
  for (const approval of ['Revoked', 'Unapproved', 'Pending']) {
    f.deployment.GO_LIVE_APPROVAL_STATUS = approval;
    await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  f.deployment.GO_LIVE_APPROVAL_STATUS = 'Approved';
  for (const version of [0, 2]) {
    f.deployment.COUNT_VERSION = version;
    await assert.rejects(inventory(f), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const counted = setup();
  await counted.connected(1);
  const beforeScan = counted.deployment.COUNT_VERSION;
  await expire(counted);
  assert.equal(counted.deployment.COUNT_VERSION, beforeScan + 1);
  assert.equal((await inventory(counted, inventoryInput(counted, [1]))).connectedCalls, 1);
  for (const version of [beforeScan - 1, beforeScan]) {
    counted.deployment.COUNT_VERSION = version;
    await assert.rejects(inventory(counted, inventoryInput(counted, [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const late = setup();
  await late.admit();
  late.clock.value = Date.parse(late.deployment.EXPIRES_AT);
  await late.run();
  assert.equal(late.deployment.COUNT_VERSION, beforeScan);
  assert.equal((await inventory(late, inventoryInput(late, [1]))).connectedCalls, 1);
});

test('the 25th append must explain the recorded cutoff even when a later admission settles first', async () => {
  const f = setup();
  for (let i = 1; i <= 23; i += 1) await f.connected(i);
  await f.admit(24);
  await f.admit(25);
  await f.run(25);
  f.clock.value += 1000;
  await f.run(24);
  const input = inventoryInput(f, Array.from({ length: 25 }, (_, i) => i + 1));
  const cutoff = f.deployment.STOPPED_AT;
  const keys = JSON.parse(f.deployment.COUNTED_CALL_KEYS_JSON);
  assert.equal(f.deployment.STOP_REASON, 'call_limit_reached');
  assert.equal((await inventory(f, input)).connectedCalls, 25);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  for (const offset of [-1, 1]) {
    f.deployment.STOPPED_AT = new Date(Date.parse(cutoff) + offset).toISOString();
    await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  f.deployment.STOP_REASON = 'seven_day_limit_reached';
  f.deployment.STOPPED_AT = f.deployment.EXPIRES_AT;
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  f.deployment.STOP_REASON = 'call_limit_reached';
  f.deployment.STOPPED_AT = cutoff;
  [keys[23], keys[24]] = [keys[24], keys[23]];
  f.deployment.COUNTED_CALL_KEYS_JSON = JSON.stringify(keys);
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('two independent inventories reconcile identities in any order and reject duplicate or foreign facts', async () => {
  const f = setup();
  await f.connected(1);
  await f.connected(2);
  await expire(f);
  const input = inventoryInput(f, [1, 2]);
  const before = structuredClone(f.host.store.rows);
  const result = await inventory(f, input);
  assert.equal(result.connectedCalls, 2);
  assert.deepEqual(await inventory(f, inventoryInput(f, [2, 1], [1, 2])), result);
  for (const bad of [
    inventoryInput(f, [1]), inventoryInput(f, [1, 1]), inventoryInput(f, [1, 2], [1, 1]),
    inventoryInput(f, [1, 2], []), inventoryInput(f, [1, 3]),
    { ...input, readAdmissionInventory: inventoryInput(f, [1, 2], [], 'B').readAdmissionInventory },
    { ...input, readTerminalInventory: async ref => {
      const signed = await input.readTerminalInventory(ref);
      signed[0].entries[1].aiDurationMs = null;
      return signed;
    } },
  ]) await assert.rejects(inventory(f, bad), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.host.store.rows, before);
});

test('readback requires each durable owner, unchanged canonical content and a stable closed window', async () => {
  for (const alter of [
    f => f.receipts.shift(),
    f => { f.receipts[0].ROWID = '999'; },
    f => { f.receipts[0].EVENT_KEY = id('foreign'); },
    f => { f.receipts.find(r => r.RECEIPT_KIND === 'telnyx_terminal').STATUS = 'Processing'; },
    f => { f.receipts.push({ ...f.receipts[0], ROWID: '998' }); },
    f => { f.calls[0].CANONICAL_CALL_JSON = f.calls[0].CANONICAL_CALL_JSON.replace('"aiDurationMs":1901', '"aiDurationMs":1900'); },
    f => { f.calls[0].CALL_VERSION += 1; },
    f => { f.calls[0].CALL_VERSION = '02'; },
    f => { f.calls[0].HANDLED_RECORDED = false; },
    f => { f.rows('NOTIFICATION_TABLE').push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID }); },
    f => { f.deployment.COUNTED_CALL_KEYS_JSON = JSON.stringify(['call_' + id('foreign')]); },
    f => { f.deployment.STOP_REASON = 'call_limit_reached'; },
    f => { f.deployment.STOPPED_AT = new Date(f.clock.value - 1).toISOString(); },
  ]) {
    const f = setup();
    await f.connected();
    await expire(f);
    alter(f);
    await assert.rejects(inventory(f, inventoryInput(f, [1])), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  const f = setup();
  await f.connected();
  await expire(f);
  const input = inventoryInput(f, [1]);
  await assert.rejects(inventory(f, { ...input, readAdmissionInventory: ref => {
    f.deployment.COUNT_VERSION += 1;
    return input.readAdmissionInventory(ref);
  } }), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('taking over a later receipt in the same tick preserves the call revision sequence', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const entry = args[2];
    if (entry.RECEIPT_KIND === 'telnyx_terminal') {
      await insert(args[0], args[1], { ...entry, RECEIVED_AT: new Date(++f.clock.value).toISOString() }, args[3]);
    }
    return insert(...args);
  };
  await f.connected(1);
  assert.equal(Date.parse(f.calls[0].UPDATED_AT), f.clock.value + 1);
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('matching Analytics copies cannot validate a call watermark outside its settlement window', async () => {
  const f = setup();
  await f.connected(1);
  await expire(f);
  const input = inventoryInput(f, [1]);
  const event = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_terminal');
  const [call] = f.calls;
  const processed = Date.parse(event.PROCESSED_AT);
  assert.equal(Date.parse(call.UPDATED_AT), processed + 1);
  assert.equal((await inventory(f, input)).connectedCalls, 1);
  for (const at of [call.ENDED_AT, event.RECEIVED_AT, new Date(processed + 2).toISOString()]) {
    call.UPDATED_AT = at;
    const analytics = await analyticsFixture(f);
    await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
    await assert.rejects(reportSources(f, input, analytics.read).reconcileReportSources(),
      { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(analytics.reads, []);
  }
});

test('a late count advances the deployment watermark past expiry even when the call ended earlier', async () => {
  const f = setup();
  await f.admit(1);
  await expire(f);
  f.clock.value += 5000;
  await f.run(1);
  const input = inventoryInput(f, [1]);
  const valid = await analyticsFixture(f);
  assert.equal((await reportSources(f, input, valid.read).reconcileReportSources()).connectedCalls, 1);
  f.deployment.UPDATED_AT = f.deployment.STOPPED_AT;
  const stale = await analyticsFixture(f);
  await assert.rejects(inventory(f, input), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(reportSources(f, input, stale.read).reconcileReportSources(),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(stale.reads, []);
});

test('verified closed inventories match complete Analytics sources without projecting intake or CRM success', async () => {
  for (const refs of [[], [1, 2]]) {
    const f = setup();
    for (const ref of refs) await f.connected(ref);
    await expire(f);
    const input = inventoryInput(f, refs);
    const analytics = await analyticsFixture(f);
    const before = structuredClone(f.host.store.rows);
    const service = reportSources(f, input, analytics.read);
    assert.deepEqual(Object.keys(service), ['reconcileReportSources']);
    assert.equal(createRuntimeService(f.host).reconcileReportSources, undefined);
    await assert.rejects(service.reconcileReportSources({ rows: [] }), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(analytics.reads.length, 0);
    const result = await service.reconcileReportSources();
    assert.deepEqual(analytics.reads, ['deployment', 'call', 'final_test_result']);
    assert.deepEqual(result, { ...await inventory(f, input), status: 'AnalyticsSourcesMatchedReportHeld',
      reportSourceDigest: result.reportSourceDigest });
    assert.match(result.reportSourceDigest, /^[0-9a-f]{64}$/);
    assert.equal(result.connectedCalls, refs.length);
    for (const call of analytics.data.call) {
      assert.equal(call.OUTCOME, 'unresolved');
      for (const field of ['DURATION_MILLISECONDS', 'DURATION_SECONDS', 'OFFICE_FOLLOW_UP_REQUIRED',
        'NOTIFICATION_STATE', 'BOOKABLE_OPPORTUNITY', 'VALUE_MINOR_UNITS']) assert.equal(call[field], null);
    }
    analytics.data.call.reverse();
    assert.deepEqual(await service.reconcileReportSources(), result);
    assert.deepEqual(f.host.store.rows, before);
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  }
});

test('closed Telnyx calls reach Analytics through the existing outbox without releasing a report', async () => {
  for (const [size, late] of [[0, false], [25, false], [25, true], [26, false]]) {
    const f = setup();
    const refs = Array.from({ length: size }, (_, i) => i + 1);
    for (const i of refs.slice(0, 24)) await f.connected(i);
    for (const i of refs.slice(24)) await f.admit(i);
    if (late || !size) await expire(f);
    await Promise.all(refs.slice(24).map(i => f.run(i)));
    f.clock.value += 1000;
    const input = inventoryInput(f, refs);
    const before = structuredClone(f.host.store.rows);
    const proof = await inventory(f, input);
    const service = preparation(f, input, proof.inventoryDigest);
    assert.deepEqual(Object.keys(service), ['prepareReportSources']);
    const prepared = await service.prepareReportSources();
    assert.equal(prepared.status, 'AnalyticsSourcesPreparedReportHeld');
    assert.equal(prepared.connectedCalls, size);
    assert.equal(prepared.inFlightOvershoot, size > 25 ? 1 : 0);
    assert.ok(Object.isFrozen(prepared.candidates) && prepared.candidates.every(Object.isFrozen));
    assert.equal(prepared.candidates.length, size + 1);
    const batch = syntheticSync(f);
    assert.equal(await batch.sync(prepared.candidates), 'Idle');
    assert.ok(batch.store.rows.every(row => row.SYNC_STATUS === 'Succeeded'));
    assert.equal(batch.tables.get('final_test_result').size, 0);
    const reads = await analyticsFixture(f, batch.tables);
    assert.equal(reads.data.call.length, size);
    assert.equal(reads.data.deployment[0].HANDLED_COUNT, size);
    assert.equal(reads.data.deployment[0].STOP_REASON, late || !size ? 'seven_day_limit_reached' : 'call_limit_reached');
    assert.ok(reads.data.call.every(row => row.OUTCOME === 'unresolved'
      && row.NOTIFICATION_STATE === null && row.OFFICE_FOLLOW_UP_REQUIRED === null
      && row.BOOKABLE_OPPORTUNITY === null && row.DURATION_MILLISECONDS === null));
    if (size) {
      const [day] = batch.tables.get('daily_metric').values();
      assert.equal(day.UNRESOLVED_CALLS, size);
      assert.equal(day.TOTAL_CALLS_HANDLED, size);
    }
    const matched = await reportSources(f, input, reads.read).reconcileReportSources();
    assert.equal(matched.status, 'AnalyticsSourcesMatchedReportHeld');
    assert.equal(matched.inventoryDigest, proof.inventoryDigest);
    const settled = await settledSources(f, input, batch.store, reads.read).reconcileSettledSources();
    assert.equal(settled.callbackRequests, size ? null : 0);
    assert.equal(settled.reportSourceDigest, matched.reportSourceDigest);
    const submitted = batch.submissions.length;
    const repeated = await preparation(f, inventoryInput(f, refs.toReversed()),
      proof.inventoryDigest).prepareReportSources();
    assert.equal(await batch.sync(repeated.candidates), 'Idle');
    assert.equal(batch.submissions.length, submitted);
    assert.deepEqual(f.host.store.rows, before);
  }
});

test('an ambiguous Analytics import is held through fresh source preparation without a second submission', async () => {
  const f = setup();
  await f.connected();
  await expire(f);
  f.clock.value += 1000;
  const input = inventoryInput(f, [1]);
  const proof = await inventory(f, input);
  const service = preparation(f, input, proof.inventoryDigest);
  const batch = syntheticSync(f, true);
  assert.equal(await batch.sync((await service.prepareReportSources()).candidates), 'ReconciliationRequired');
  await batch.sync((await service.prepareReportSources()).candidates);
  assert.equal(batch.submissions.filter(type => type === 'call').length, 1);
  assert.equal(batch.store.rows.find(row => row.RECORD_TYPE === 'call').SYNC_STATUS, 'ReconciliationRequired');
  assert.equal(batch.tables.get('final_test_result').size, 0);
  const reads = await analyticsFixture(f, batch.tables);
  assert.equal((await reportSources(f, input, reads.read).reconcileReportSources()).status,
    'AnalyticsSourcesMatchedReportHeld');
  reads.reads.length = 0;
  await assert.rejects(settledSources(f, input, batch.store, reads.read).reconcileSettledSources(),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(reads.reads, []);
  assert.equal(batch.submissions.filter(type => type === 'call').length, 1);
});

test('a routine retry scan cannot create a new Telnyx deployment fact or invalidate settled evidence', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await intakeService(f).recordIntake();
  await expire(f);
  f.clock.value += 1000;
  const input = inventoryInput(f, [1]);
  const proof = await inventory(f, input);
  const prepare = preparation(f, input, proof.inventoryDigest);
  const batch = syntheticSync(f);
  const first = await prepare.prepareReportSources();
  assert.equal(await batch.sync(first.candidates), 'Idle');
  const reads = await analyticsFixture(f, batch.tables);
  const service = settledSources(f, input, batch.store, reads.read);
  const before = await service.reconcileSettledSources();
  const cursor = f.deployment.UPDATED_AT;
  f.clock.value += 60_000;
  await createRuntimeService(f.host).reconcileDueDeployments();
  assert.ok(f.deployment.UPDATED_AT > cursor);
  f.clock.value += 1000;
  const next = await prepare.prepareReportSources();
  const identities = rows => rows.map(row => [row.OUTBOX_KEY, row.PAYLOAD_HASH]);
  assert.deepEqual(identities(next.candidates), identities(first.candidates));
  assert.deepEqual(await service.reconcileSettledSources(), before);
  assert.equal(batch.submissions.filter(type => type === 'deployment').length, 1);
  f.deployment.GO_LIVE_APPROVAL_STATUS = 'Revoked';
  await assert.rejects(prepare.prepareReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('Telnyx settlement verifies all import versions and detects changes across provider reads', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await expire(f);
  f.clock.value += 1000;
  const input = inventoryInput(f, [1]);
  const batch = syntheticSync(f);
  async function syncCurrent() {
    const proof = await inventory(f, input);
    const prepared = await preparation(f, input, proof.inventoryDigest).prepareReportSources();
    assert.equal(await batch.sync(prepared.candidates), 'Idle');
    return analyticsFixture(f, batch.tables);
  }
  const initial = await syncCurrent();
  assert.equal((await settledSources(f, input, batch.store, initial.read).reconcileSettledSources()).callbackRequests, null);
  await intakeService(f).recordIntake();
  const reads = await syncCurrent();
  const successful = await settledSources(f, input, batch.store, reads.read).reconcileSettledSources();
  assert.equal(successful.connectedCalls, 1);
  assert.equal(successful.callbackRequests, 1);
  assert.equal([...batch.tables.get('daily_metric').values()][0].TOTAL_CALLS_HANDLED, 1);
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const original = structuredClone(batch.store.rows);
  reads.reads.length = 0;
  for (const change of [
    (rows, old) => { old.SYNC_STATUS = 'ReconciliationRequired'; },
    (rows, old) => { old.READBACK_ROW_COUNT = 0; },
    (rows, old, latest) => rows.splice(rows.indexOf(latest), 1),
    (rows, old, latest) => rows.push({ ...latest }),
    (rows, old, latest) => {
      const key = id('another call');
      const extra = createOutboxRow('call', { ...JSON.parse(latest.PAYLOAD_JSON), CALL_KEY: key, RECORD_KEY: key },
        latest.CREATED_AT);
      rows.push({ ...latest, OUTBOX_KEY: extra.OUTBOX_KEY, RECORD_KEY: key,
        PAYLOAD_JSON: extra.PAYLOAD_JSON, PAYLOAD_HASH: extra.PAYLOAD_HASH });
    },
  ]) {
    const store = { async listReportRows(...args) {
      const rows = await batch.store.listReportRows(...args);
      change(rows, ...rows.filter(row => row.RECORD_TYPE === 'call'));
      return rows;
    } };
    await assert.rejects(settledSources(f, input, store, reads.read).reconcileSettledSources(), held);
  }
  assert.deepEqual(reads.reads, []);
  let moved = false;
  const changingStore = { async listReportRows(...args) {
    const rows = await batch.store.listReportRows(...args);
    if (moved) rows.find(row => row.RECORD_TYPE === 'call').UPDATED_AT = new Date(f.clock.value).toISOString();
    return rows;
  } };
  const changing = settledSources(f, input, changingStore, async (...args) => {
    const reply = await reads.read(...args);
    if (args[1] === 'call') moved = true;
    return reply;
  });
  await assert.rejects(changing.reconcileSettledSources(), held);
  assert.deepEqual(reads.reads, ['deployment', 'call', 'final_test_result']);
  assert.deepEqual(batch.store.rows, original);
});

test('preparation requires the same signed closed inventory again and never accepts raw facts', async () => {
  const f = setup();
  await f.connected();
  const input = inventoryInput(f, [1]);
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const wrong = id('other cohort');
  assert.equal(createRuntimeService(f.host).prepareReportSources, undefined);
  assert.throws(() => preparation(f, input, null), held);
  assert.throws(() => preparation(f, { ...input, readCompleteScope: () => assert.fail() }, wrong), held);
  await assert.rejects(preparation(f, input, wrong).prepareReportSources(), held);
  await expire(f);
  const proof = await inventory(f, input);
  const before = structuredClone(f.host.store.rows);
  const service = preparation(f, input, proof.inventoryDigest);
  await assert.rejects(service.prepareReportSources({ rows: [] }), held);
  await assert.rejects(preparation(f, input, wrong).prepareReportSources(), held);
  await assert.rejects(preparation(f, inventoryInput(f), proof.inventoryDigest).prepareReportSources(), held);
  assert.deepEqual(f.host.store.rows, before);
  f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_terminal').STATUS = 'Processing';
  await assert.rejects(service.prepareReportSources(), held);
});

test('partial, stale, duplicate and self-consistent but foreign Analytics results never reconcile', async () => {
  const f = setup();
  await f.connected(1);
  await f.connected(2);
  await expire(f);
  const input = inventoryInput(f, [1, 2]);
  const { read } = await analyticsFixture(f);
  const before = structuredClone(f.host.store.rows);
  assert.throws(() => reportSources(f, input, null));
  assert.throws(() => reportSources(f, f.candidate(), read));
  assert.throws(() => reportSources(f, input, input.readTerminalInventory));
  for (const [target, edit] of [
    ['deployment', result => { result.rows.length = 0; }],
    ['deployment', result => { result.rows[0].HANDLED_COUNT = 1; }],
    ['call', result => { result.recordType = 'deployment'; }],
    ['call', result => { result.observedAt = new Date(f.clock.value - 1).toISOString(); }],
    ['call', result => { result.observedAt = new Date(f.clock.value + 1).toISOString(); }],
    ['call', result => { result.scope.CLIENT_KEY = id('other'); }],
    ['call', result => { result.scope.CONFIGURATION_VERSION = 'wrong'; }],
    ['call', result => { result.bindingVerified = false; }],
    ['call', result => { result.complete = false; }],
    ['call', result => { result.next = 'truncated'; }],
    ['call', result => { result.rows.pop(); }],
    ['call', result => { result.rows[1] = result.rows[0]; }],
    ['call', result => { result.rows[0].PAYLOAD_HASH = id('wrong'); }],
    ['call', result => {
      const fact = result.rows[0];
      delete fact.PAYLOAD_HASH;
      fact.OUTCOME = 'potential_job';
      fact.PAYLOAD_HASH = id(canonicalJson(fact));
    }],
    ['final_test_result', result => { result.rows.push({}); }],
    ['final_test_result', result => { result.complete = false; }],
  ]) {
    const service = reportSources(f, input, async (scope, type, options) => {
      const result = structuredClone(await read(scope, type, options));
      if (type === target) edit(result);
      return result;
    });
    await assert.rejects(service.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  assert.deepEqual(f.host.store.rows, before);
});

test('provider comparison cancels on timeout, rejects moving sources and requires fresh journals first', async () => {
  const f = setup();
  await f.connected();
  await expire(f);
  const input = inventoryInput(f, [1]);
  const analytics = await analyticsFixture(f);
  const missing = reportSources(f, inventoryInput(f), analytics.read);
  await assert.rejects(missing.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(analytics.reads, []);
  let aborted = false;
  const timed = reportSources({ ...f, host: { ...f.host, config: { ...f.host.config, platformTimeoutMs: 20 } } },
    input, (_scope, _type, { signal }) => new Promise(() => {
      signal.addEventListener('abort', () => { aborted = true; });
    }));
  await assert.rejects(timed.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(aborted, true);
  const failed = reportSources(f, input, () => { throw new Error('sensitive provider error'); });
  await assert.rejects(failed.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD',
    message: 'Telnyx evidence is unavailable or inconsistent.' });
  const expired = reportSources(f, input, async (...args) => {
    const result = await analytics.read(...args);
    f.clock.value += f.host.config.maxSignatureAgeMs + 1;
    return result;
  });
  await assert.rejects(expired.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(analytics.reads, ['deployment']);
  const changing = reportSources(f, input, async (...args) => {
    const result = await analytics.read(...args);
    if (args[1] === 'final_test_result') f.calls[0].UPDATED_AT = new Date(f.clock.value).toISOString();
    return result;
  });
  await assert.rejects(changing.reconcileReportSources(), { code: 'TELNYX_EVIDENCE_HELD' });
});

function intakeInput(f, index = 1, { intake, confirmation, capture } = {}) {
  const candidate = f.candidate(index);
  const read = (kind, signer) => async (reference, signal) => {
    assert.ok(Object.isFrozen(reference) && signal instanceof AbortSignal && !signal.aborted);
    const [{ facts: connection }] = await candidate.readTerminal();
    assert.deepEqual(reference, { scope: id(canonicalJson(candidate.binding)),
      admissionDigest: connection.admissionDigest, challenge: reference.challenge });
    assert.match(reference.challenge, /^[a-f0-9]{64}$/);
    const facts = { ...reference, observedAt: f.clock.value, admissionSeal: connection.admissionSeal,
      terminalDigest: id(canonicalJson(connection)), conversationRef: connection.conversationRef,
      requestRef: id('request-' + index), callbackRef: id('callback-' + index), confirmedAt: connection.connectedAt + 500 };
    const fields = kind === 'intake' ? { status: 'complete', service: 'water heaters', zip: '66215',
      addressKind: 'physical', customerType: 'new', urgency: 'routine', requestedAction: 'callback',
      capturedAt: connection.connectedAt + 1000, ...intake } : { status: 'confirmed_final', ...confirmation };
    const result = signed(kind, { ...facts, ...fields }, signer);
    if (capture) capture[kind] = result;
    return result;
  };
  return { ...candidate, postalSnapshot: loadPostalSnapshot({ allowSynthetic: true }),
    readIntake: read('intake', terminal), readConfirmation: read('confirmation', admission) };
}

const intakeService = (f, telnyxTerminal = intakeInput(f)) => createRuntimeService({ ...f.host, telnyxTerminal });
const intakeReceipts = f => f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_intake');
const requestOwners = f => f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_request');
const disputes = f => f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_dispute');

test('signed intake respects approved geography and service fit through the real Analytics rollup', async () => {
  const f = setup({ approvedZip: true });
  const cases = [
    [{}, 'potential_job'], [{ urgency: 'urgent' }, 'urgent_potential_job'],
    [{ zip: '66212' }, 'out_of_area'], [{ service: 'septic pumping' }, 'unsupported_service'],
    [{ customerType: 'existing' }, 'existing_customer'], [{ service: 'unlisted' }, 'unresolved'],
    [{ requestedAction: 'information' }, 'other_general_inquiry'], [{ requestedAction: 'none' }, 'unresolved'],
  ];
  const indexes = cases.map((_, i) => i + 1);
  for (const index of indexes) {
    const [intake, outcome] = cases[index - 1];
    await f.connected(index);
    f.clock.value += 1000;
    const deployment = structuredClone(f.deployment);
    assert.deepEqual(await intakeService(f, intakeInput(f, index, { intake })).recordIntake(),
      { status: 'IntakeVerifiedReportHeld', duplicate: false });
    assert.deepEqual(f.deployment, deployment);
    const row = f.calls.at(-1);
    const canonical = JSON.parse(row.CANONICAL_CALL_JSON);
    assert.equal(row.CALL_VERSION, 3);
    assert.equal(row.PROCESSING_STATE, 'Analyzed');
    assert.equal(row.HANDLED_RECORDED, true);
    assert.equal(row.OUTCOME, outcome);
    assert.equal(canonical.outcome, outcome);
    assert.equal(canonical.urgency, intake.urgency || 'routine');
    assert.equal(canonical.callbackRequested, (intake.requestedAction ?? 'callback') === 'callback');
    if (outcome === 'other_general_inquiry') assert.equal(canonical.officeFollowUpRequired, false);
    if (outcome === 'potential_job') assert.equal(canonical.officeFollowUpRequired, true);
    assert.equal(Object.hasOwn(canonical, 'bookableOpportunity'), false);
    assert.equal(intakeReceipts(f).length, index);
    assert.equal(requestOwners(f).length, index);
    const stored = JSON.stringify([canonical, JSON.parse(intakeReceipts(f).at(-1).EVENT_DATA_JSON),
      JSON.parse(requestOwners(f).at(-1).EVENT_DATA_JSON)]);
    assert.doesNotMatch(stored, /water heaters|septic pumping|unlisted|"6621[25]"|callbackRef|requestRef|transcript|callerName|callbackNumber/);
    for (const key of ['request-', 'callback-']) assert.ok(!stored.includes(id(key + index)));
  }
  await expire(f);
  const input = inventoryInput(f, indexes);
  const proof = await inventory(f, input);
  assert.equal(proof.connectedCalls, cases.length);
  // Expiry and the report hold advance the source watermark in the same tick.
  assert.ok(Date.parse(f.deployment.UPDATED_AT) > f.clock.value);
  await assert.rejects(preparation(f, input, proof.inventoryDigest).prepareReportSources(),
    { code: 'TELNYX_EVIDENCE_HELD' });
  f.clock.value += 1000;
  const prepared = await preparation(f, input, proof.inventoryDigest).prepareReportSources();
  const batch = syntheticSync(f);
  assert.equal(await batch.sync(prepared.candidates), 'Idle');
  const [day] = batch.tables.get('daily_metric').values();
  assert.equal(day.TOTAL_CALLS_HANDLED, cases.length);
  assert.equal(day.QUALIFIED_OPPORTUNITIES, 2);
  assert.equal(day.URGENT_REQUESTS, 1);
  assert.equal(day.EXISTING_CUSTOMER_CALLS, 1);
  assert.equal(day.WRONG_FIT_CALLS, 2);
  assert.equal(day.GENERAL_INQUIRY_CALLS, 1);
  assert.equal(day.UNRESOLVED_CALLS, 2);
  assert.equal(day.OFFICE_FOLLOW_UP_CALLS, 7);
  const reads = await analyticsFixture(f, batch.tables);
  assert.deepEqual(reads.data.call.map(row => row.OUTCOME).sort(), cases.map(([, outcome]) => outcome).sort());
  assert.ok(reads.data.call.every(row => row.BOOKABLE_OPPORTUNITY === null && row.NOTIFICATION_STATE === null
    && row.DURATION_MILLISECONDS === null && row.VALUE_MINOR_UNITS === null));
  assert.equal(reads.data.call.find(row => row.OUTCOME === 'urgent_potential_job').OFFICE_FOLLOW_UP_REQUIRED, true);
  const matched = await reportSources(f, input, reads.read).reconcileReportSources();
  assert.equal(matched.status, 'AnalyticsSourcesMatchedReportHeld');
  assert.equal(Object.hasOwn(matched, 'callbackRequests'), false);
  const service = settledSources(f, input, batch.store, reads.read);
  assert.deepEqual(Object.keys(service), ['reconcileSettledSources']);
  await assert.rejects(service.reconcileSettledSources({ calls: [] }), { code: 'TELNYX_EVIDENCE_HELD' });
  const settled = await service.reconcileSettledSources();
  assert.deepEqual(settled, { ...matched, status: 'AnalyticsSourcesSettledReportHeld',
    callbackRequests: 6, settlementDigest: settled.settlementDigest });
  assert.match(settled.settlementDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await service.reconcileSettledSources(), settled);
  const final = await finalPreparation(f, input, batch.store, reads.read, settled.settlementDigest).prepareFinalSources();
  const { fact } = parseOutboxRow(final.finalResultCandidate, 'development');
  const summary = parseReportSummary(final.crmSummaryCandidate);
  assert.equal(final.callbackRequests, 6);
  for (const [field, key, count] of [
    ['CALLS_CAPTURED', 'callsCaptured', 8], ['QUALIFIED_OPPORTUNITIES', 'qualifiedOpportunities', 2],
    ['EXISTING_CUSTOMER_CALLS', 'existingCustomerCalls', 1], ['WRONG_FIT_CALLS', 'outOfAreaOrWrongFitCalls', 2],
    ['URGENT_REQUESTS', 'urgentRequests', 1], ['OFFICE_FOLLOW_UP_CALLS', 'officeFollowUpCalls', 7],
  ]) {
    assert.equal(fact[field], count);
    assert.equal(summary[key], count);
  }
  assert.equal(fact.DURATION_WITHHELD_CALLS, 8);
  assert.equal(fact.DURATION_EVIDENCE_COMPLETE, false);
  assert.equal(fact.ANALYSIS_EVIDENCE_COMPLETE, false);
  assert.equal(fact.WORKFLOW_FAILURE_EVIDENCE_COMPLETE, false);
  for (const [field, key] of [
    ['BOOKABLE_OPPORTUNITIES', 'bookableOpportunities'], ['OBSERVED_WORKFLOW_FAILURES', 'observedWorkflowFailures'],
    ['ACTUAL_AVERAGE_CALL_DURATION_MILLISECONDS', 'actualAverageCallDurationSeconds'],
    ['RECOMMENDED_COVERAGE_MODE', 'recommendedPaidCoverage'],
    ['EXPECTED_MONTHLY_CONNECTED_MINUTES_MIN_HUNDREDTHS', 'expectedMonthlyConnectedMinutesMin'],
    ['EXPECTED_MONTHLY_CONNECTED_MINUTES_MAX_HUNDREDTHS', 'expectedMonthlyConnectedMinutesMax'],
  ]) {
    assert.ok(!Object.hasOwn(fact, field));
    assert.equal(summary[key], null);
  }
  assert.deepEqual(summary.sourceVersions, f.calls.map(row => ['c:' + row.CALL_KEY.slice(5), 3]).sort());
  assert.doesNotMatch(JSON.stringify(final), /callbackRef|requestRef|callbackNumber|water heaters|"66215"|operationKey/);
  assert.doesNotMatch(JSON.stringify(prepared.candidates), /callbackRequested|callbackRef|requestRef|water heaters/);
  assert.equal(batch.tables.get('final_test_result').size, 0);
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  for (const table of ['NOTIFICATION_TABLE', 'ANALYTICS_OUTBOX_TABLE', 'OPERATION_TABLE']) {
    assert.equal(f.rows(table).length, 0);
  }
});

async function closedSources(f, indexes, input = inventoryInput(f, indexes), reviewed = null) {
  f.clock.value += 1000;
  const proof = reviewed ?? await inventory(f, input);
  const prepared = await preparation(f, input, proof.inventoryDigest).prepareReportSources();
  const batch = syntheticSync(f);
  assert.equal(await batch.sync(prepared.candidates), 'Idle');
  const reads = await analyticsFixture(f, batch.tables);
  const settled = await settledSources(f, input, batch.store, reads.read).reconcileSettledSources();
  const service = finalPreparation(f, input, batch.store, reads.read, settled.settlementDigest);
  return { input, batch, reads, settled, service };
}

test('final sources recheck the approved closed cohort and match both consumers without any writes', async () => {
  const f = setup({ approvedZip: true });
  await f.connected(1);
  await expire(f);
  f.clock.value += 5000;
  await intakeService(f).recordIntake();
  const { batch, reads, settled, service } = await closedSources(f, [1]);
  const before = structuredClone([f.host.store.rows, batch.store.rows, batch.submissions]);
  assert.deepEqual(Object.keys(service), ['prepareFinalSources']);
  await assert.rejects(service.prepareFinalSources({ calls: [] }), { code: 'TELNYX_EVIDENCE_HELD' });
  const result = await service.prepareFinalSources();
  const { finalResultCandidate, crmSummaryCandidate, finalSourceDigest } = result;
  assert.equal(result.status, 'FinalSourcesPreparedReportHeld');
  assert.equal(result.settlementDigest, settled.settlementDigest);
  assert.match(finalSourceDigest, /^[a-f0-9]{64}$/);
  assert.ok(![settled.inventoryDigest, settled.reportSourceDigest, settled.settlementDigest].includes(finalSourceDigest));
  assert.ok([result, finalResultCandidate, crmSummaryCandidate, crmSummaryCandidate.sourceVersions,
    ...crmSummaryCandidate.sourceVersions].every(Object.isFrozen));
  const parsed = parseOutboxRow(finalResultCandidate, 'development');
  const summary = parseReportSummary(crmSummaryCandidate);
  assert.equal(finalResultCandidate.RECORD_TYPE, 'final_test_result');
  assert.equal(parsed.fact.TEST_END_REASON, 'seven_day_limit_reached');
  assert.equal(parsed.fact.TEST_ENDED_AT, f.deployment.STOPPED_AT);
  assert.equal(parsed.fact.SOURCE_MODIFIED_AT, f.calls[0].UPDATED_AT);
  assert.ok(parsed.fact.SOURCE_MODIFIED_AT > parsed.fact.TEST_ENDED_AT);
  assert.equal(summary.testEndReason, 'Seven-Day Limit Reached');
  assert.equal(summary.testStatus, 'Completed');
  assert.equal(summary.testStartAt, parsed.fact.TEST_STARTED_AT);
  assert.equal(summary.testEndAt, parsed.fact.TEST_ENDED_AT);
  assert.equal(summary.deploymentId, f.deployment.DEPLOYMENT_ID);
  // CRM retains the signed business label. Analytics identifies the exact runtime row.
  assert.equal(summary.configurationVersion, f.rows('CONFIGURATION_VERSION_TABLE')[0].CONFIGURATION_VERSION);
  assert.equal(parsed.fact.CONFIGURATION_VERSION, f.deployment.ACTIVE_CONFIGURATION_VERSION_ID);
  assert.notEqual(summary.configurationVersion, parsed.fact.CONFIGURATION_VERSION);
  f.clock.value += 60000;
  const repeat = await service.prepareFinalSources();
  assert.equal(repeat.finalSourceDigest, finalSourceDigest);
  assert.equal(repeat.finalResultCandidate.OUTBOX_KEY, finalResultCandidate.OUTBOX_KEY);
  assert.deepEqual(repeat.crmSummaryCandidate, summary);
  assert.deepEqual(reads.reads, Array(3).fill(['deployment', 'call', 'final_test_result']).flat());
  assert.deepEqual([f.host.store.rows, batch.store.rows, batch.submissions], before);
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  // Only the synthetic harness imports this candidate. Its presence alone
  // must block the pre-final reader from producing another candidate.
  assert.equal(await batch.sync([finalResultCandidate]), 'Idle');
  assert.deepEqual([...batch.tables.get('final_test_result').values()], [targetRow(parsed)]);
  await assert.rejects(service.prepareFinalSources(), { code: 'TELNYX_EVIDENCE_HELD' });
});

async function importedSources(empty = false) {
  const f = setup({ approvedZip: true });
  if (!empty) await f.connected(1);
  await expire(f);
  f.clock.value += 1000;
  if (!empty) await intakeService(f).recordIntake();
  const sources = await closedSources(f, empty ? [] : [1]);
  return importFinal(f, sources, await sources.service.prepareFinalSources());
}

async function importFinal(f, { input, batch }, prepared, staged = null) {
  const { finalSourceDigest, finalResultCandidate, crmSummaryCandidate: summary } = prepared;
  if (!staged) assert.equal(await batch.sync([finalResultCandidate]), 'Idle');
  const reads = await analyticsFixture(f, batch.tables);
  const { config, now } = f.host;
  const { operationKey, operationFingerprint } = reportSummaryIdentity(config, summary);
  const at = new Date(now()).toISOString();
  // Isolated readback tests start with a pending operation. The integrated
  // case below supplies the actual staged row. Both exercise the v3 handler.
  const operation = staged ?? { ROWID: '995', OPERATION_VERSION: 1, OPERATION_KEY: operationKey,
    OPERATION_FINGERPRINT: operationFingerprint, ACTION: 'sync_report_summary', CRM_DEAL_ID: summary.dealId,
    SOURCE_ENVIRONMENT: config.environment, SOURCE_REVISION: config.sourceRevision, STATUS: 'pending',
    OPERATION_PAYLOAD_JSON: JSON.stringify(summary), LAST_OUTCOME: 'terminal_report_ready',
    CREATED_AT: at, UPDATED_AT: at };
  if (!staged) f.rows('OPERATION_TABLE').push(operation);
  const crm = { testCompletedStatusValue: 'Completed', reportMutableStageValue: 'Test Live', accountId: '500000001' };
  const deal = { id: summary.dealId, Account_Name: { id: crm.accountId }, Stage: crm.reportMutableStageValue,
    Deployment_Record_ID: summary.deploymentId, Configuration_Version: summary.configurationVersion,
    ...Object.fromEntries(PROTECTED_FIELDS.map(field => [field, null])), Test_Status: 'Live' };
  if (summary.testStatus === 'Rolled Back') {
    const { Test_Status, Test_Start_At, Test_End_At, Test_End_Reason } = reportSummaryPatch(crm, summary);
    Object.assign(deal, { Test_Status, Test_Start_At, Test_End_At, Test_End_Reason,
      Stage: 'Closed Lost', Rollback_Completed_At: summary.testEndAt });
  }
  const owner = { accountId: crm.accountId, dealId: deal.id, deploymentId: summary.deploymentId,
    configurationVersion: summary.configurationVersion };
  const operationStore = reportOperationStore(f.host);
  let writes = 0;
  const lifecycle = createLifecycleHandler({ ...crm, deploymentEnvironment: config.environment,
    analyticsPartitionSecret: config.analyticsPartitionSecret, reportOwnerBindings: [owner],
    revenueDeskPipelineValue: 'Revenue Desk Sales', freeTestEntryOfferValue: 'Free test', initialSaleTypeValue: 'Initial Sale',
  }, { now, operationStore, crmClient: {
    async getContext(key) {
      assert.equal(key, deal.id);
      return { deal: { ...structuredClone(deal), Deal_Name: 'ZZZ SYNTHETIC test', Pipeline: 'Revenue Desk Sales',
        Entry_Offer: 'Free test', Type: 'Initial Sale' }, account: { id: crm.accountId, Account_Name: 'ZZZ SYNTHETIC client' } };
    },
    async updateDealReportSummary(current, patch, options) {
      assert.equal(current.id, deal.id);
      assert.equal(options.requireExactAck, true);
      assert.deepEqual(patch, reportSummaryPatch(crm, summary));
      Object.assign(deal, patch);
      writes++;
    },
  } });
  const payload = { action: 'sync_report_summary', operationKey, dealId: deal.id };
  assert.deepEqual(await lifecycle.handle(payload), { outcome: 'report_summary_readback_confirmed', duplicate: false });
  assert.equal((await lifecycle.handle(payload)).duplicate, true);
  assert.equal(writes, 1);
  const guard = { schemaVersion: 1, ...await operationStore.readReportGuard(owner) };
  const observations = [];
  const crmReaders = { ...crm, now,
    async readDeal(key, { signal }) {
      assert.equal(key, deal.id);
      assert.ok(signal instanceof AbortSignal && !signal.aborted);
      observations.push(key);
      return { deal, bindingVerified: true, observedAt: now() };
    },
    async readReportGuard(binding) {
      assert.deepEqual(Object.keys(binding).sort(), ['accountId', 'configurationVersion', 'dealId', 'deploymentId']);
      return guard;
    },
  };
  const readCrmProjection = createTelnyxCrmProjectionReader(crmReaders);
  const options = { ...input, readCompleteScope: reads.read, readCrmProjection,
    readSettledSources: createTelnyxFinalSourceReader({ analyticsStore: batch.store, now }),
    reconcileForFinalSourceDigest: finalSourceDigest };
  const review = overrides => createRuntimeService({ ...f.host, telnyxTerminal: { ...options, ...overrides } });
  const draft = { runtimeStore: f.host.store, runtimeConfig: config, analyticsStore: batch.store,
    readCompleteScope: reads.read, inventory: input, crm: crmReaders, finalSourceDigest, now };
  return { f, batch, reads, deal, guard, operation, options, observations, review, draft };
}

const draftHeld = { code: 'DRAFT_RECONCILIATION_REQUIRED' };
async function preview(draft, limits = {}, signal) {
  const budget = createReportAttemptBudget({ signal, timeoutMs: 10000,
    limits: { ...REPORT_ATTEMPT_MAXIMUMS, ...limits } });
  try {
    const result = await createTelnyxPrivateDraftReader(draft)({ budget });
    return { result, used: budget.snapshot() };
  } finally { budget.close(); }
}

test('final inspection reads signed restoration, settled Analytics and CRM without authorizing a packet', async t => {
  const { createTelnyxFinalInspectionReader } =
    require('../../../../revenue-desk-analytics/tools/read-reconciled-free-test-input');
  for (const [count, manual] of [[0, false], [25, false], [1, true]]) await t.test(
    (manual ? 'operator Stop' : 'automatic') + ' with ' + count + ' connections', async child => {
      const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(child, count, manual);
      await bind().stageSummary();
      const { draft, guard, reads, batch } = await importFinal(f, sources, prepared, rows[0]);
      const options = { ...draft, inventory };
      const unchanged = () => structuredClone([f.host.store.rows, batch.store.rows, batch.store.checkpoints, batch.submissions]);
      const before = unchanged();
      const inspect = createTelnyxFinalInspectionReader(options);
      const run = async reader => {
        const budget = packetBudget();
        try { return await reader({ budget }); }
        finally { budget.close(); }
      };
      reads.reads.length = 0;
      const result = await run(inspect);
      assert.deepEqual(reads.reads, ['deployment', 'call', 'final_test_result']);
      assert.deepEqual(result, { status: 'FinalSourcesReconciledReportHeld', connectedCalls: count, inFlightOvershoot: 0,
        finalSourceDigest: prepared.finalSourceDigest, finalReadbackDigest: result.finalReadbackDigest });
      assert.match(result.finalReadbackDigest, /^[a-f0-9]{64}$/);
      assert.throws(() => telnyxDraftSnapshot(result, result.finalReadbackDigest, draft.now()));
      assert.throws(() => createTelnyxFinalInspectionReader({ ...options, finalReadbackDigest: result.finalReadbackDigest }), draftHeld);
      assert.throws(() => createTelnyxPrivatePacketReader(options), draftHeld);
      const packet = createTelnyxPrivatePacketReader({ ...options, finalReadbackDigest: result.finalReadbackDigest });
      assert.equal((await run(packet)).status, 'PrivatePacketSourcesHeld');
      const checkpoint = [...batch.store.checkpoints.values()].find(row => row.RECORD_TYPE === 'deployment');
      const originalCheckpoint = structuredClone(checkpoint);
      for (const patch of [{ LAST_RECORD_KEY: id('wrong watermark') }, {
        REPORT_VERIFICATION_DIGEST: id('unrelated'), VERSION: Number(checkpoint.VERSION) + 1,
        STALE_AFTER_AT: new Date(Date.parse(checkpoint.STALE_AFTER_AT) + 60000).toISOString(),
      }]) {
        Object.assign(checkpoint, patch);
        await assert.rejects(run(inspect), draftHeld);
        delete checkpoint.REPORT_VERIFICATION_DIGEST;
        Object.assign(checkpoint, originalCheckpoint);
      }
      const original = guard.confirmedOperationKey;
      guard.confirmedOperationKey = id('superseding operation');
      await assert.rejects(run(inspect), draftHeld);
      guard.confirmedOperationKey = original;
      reads.data.final_test_result[0].PAYLOAD_HASH = id('changed since inspection');
      await assert.rejects(run(packet), draftHeld);
      assert.deepEqual(unchanged(), before);
    });
});

test('Telnyx private draft renders exact held synthetic ledger including a verified empty cohort', async () => {
  for (const empty of [false, true]) {
    const { f, batch, draft, review, reads } = await importedSources(empty);
    const { finalReadbackDigest } = await review().reconcileFinalSources();
    const before = structuredClone([f.host.store.rows, batch.store.rows, batch.submissions, batch.store.checkpoints]);
    reads.reads.length = 0;
    const { result, used } = await preview({ ...draft, finalReadbackDigest });
    assert.deepEqual(Object.keys(result), ['status', 'html']);
    assert.equal(result.status, 'PrivateDraftHeld');
    assert.match(result.html, /Private Review Draft - Not for delivery/);
    assert.match(result.html, /Synthetic Demo — No Live Calls/);
    assert.doesNotMatch(result.html, /telnyx_dev_v1_|call_[0-9a-f]|client_A|400000001|[0-9a-f]{64}/);
    assert.match(result.html, empty ? /callback \(0\)/ : /callback \(1\)/);
    if (empty) assert.doesNotMatch(result.html, /C-0001|Callback requested/);
    else {
      assert.match(result.html, /C-0001/);
      assert.match(result.html, /Callback requested<\/th><td>Yes/);
      assert.match(result.html, /Withheld — sensitive-data minimization/);
      assert.match(result.html, /Observed trigger<\/th><td>Unknown/);
    }
    assert.deepEqual(reads.reads, ['deployment', 'call', 'final_test_result']);
    assert.equal(used.analytics_read, 6);
    assert.ok(used.source_read > 12);
    assert.equal(used.checkpoint_write + used.workdrive_write + used.report_run_write, 0);
    assert.deepEqual([f.host.store.rows, batch.store.rows, batch.submissions, batch.store.checkpoints], before);
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  }
});

test('Telnyx private draft keeps equal-time callback choices on the signed calls across reordered reads', async () => {
  const f = setup({ approvedZip: true });
  await f.admit(1);
  await f.admit(2);
  await f.run(1);
  await f.run(2);
  assert.equal(f.calls[0].STARTED_AT, f.calls[1].STARTED_AT);
  // Both calls require follow-up and have the same outcome. Store updates
  // run in reverse display order, so an index join would swap the choices.
  const [first, second] = [1, 2].sort((a, b) => f.calls[a - 1].CALL_KEY.localeCompare(f.calls[b - 1].CALL_KEY));
  for (const index of [second, first]) {
    f.clock.value += 1000;
    await intakeService(f, intakeInput(f, index, { intake: { customerType: 'existing',
      requestedAction: index === first ? 'information' : 'callback' } })).recordIntake();
  }
  assert.ok(f.calls[second - 1].UPDATED_AT < f.calls[first - 1].UPDATED_AT);
  await expire(f);
  const sources = await closedSources(f, [1, 2], inventoryInput(f, [2, 1], [1, 2]));
  const prepared = await sources.service.prepareFinalSources();
  const { review, draft, reads } = await importFinal(f, sources, prepared);
  const verified = await review().reconcileFinalSources();
  const { finalReadbackDigest } = verified;
  assert.equal(verified.callbackRequests, 1);
  assert.doesNotMatch(JSON.stringify([sources.settled, prepared, verified, reads.data]), /callbackRequestsByKey|callbackRequested/);
  const render = () => preview({ ...draft, finalReadbackDigest });
  const { result } = await render();
  const records = result.html.split('<section class="call-detail">').slice(1);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.match(record, /Outcome<\/th><td>Existing Customer/);
    assert.match(record, /Flagged for Office Follow-Up<\/th><td>Yes/);
    assert.match(record, /Completed Follow-Up<\/th><td>Unknown/);
  }
  assert.match(records[0], /C-0001.*Callback requested<\/th><td>No/);
  assert.match(records[1], /C-0002.*Callback requested<\/th><td>Yes/);
  // The same total cannot legitimize a different assignment.
  for (const row of f.calls) {
    const canonical = JSON.parse(row.CANONICAL_CALL_JSON);
    canonical.callbackRequested = !canonical.callbackRequested;
    row.CANONICAL_CALL_JSON = JSON.stringify(canonical);
  }
  await assert.rejects(render(), draftHeld);
});

test('Telnyx groups repeats only for a current private review without changing raw call outcomes', async () => {
  const f = setup({ approvedZip: true });
  const callbackRef = id('one protected callback');
  for (const i of [1, 2]) {
    await f.connected(i);
    f.clock.value += 1000;
    await intakeService(f, intakeInput(f, i, { intake: { callbackRef }, confirmation: { callbackRef } })).recordIntake();
  }
  await expire(f);
  const sources = await closedSources(f, [1, 2]);
  const final = await sources.service.prepareFinalSources();
  assert.equal(final.crmSummaryCandidate.qualifiedOpportunities, 2);
  const { draft, review } = await importFinal(f, sources, final);
  const verified = await review().reconcileFinalSources();
  const { finalReadbackDigest } = verified;
  const { cohort } = telnyxDraftSnapshot(verified, finalReadbackDigest, f.host.now());
  const baseline = await preview({ ...draft, finalReadbackDigest });
  assert.match(baseline.result.html, /Potential new-job calls not yet grouped: 2/);
  const evidence = { schemaVersion: 1, methodId: 'contractor-documented-opportunity-value', methodVersion: 1,
    scope: cohort.partition, callRowsetDigest: factRowsetDigest('call', cohort.calls),
    review: { status: 'reviewed', reviewedAt: new Date(f.host.now()).toISOString(), reviewerReference: id('operator') },
    groups: [{ groupKey: id('group'), callKeys: cohort.calls.map(call => call.CALL_KEY),
      reviewStatus: 'qualified', knownJobValue: null, averageJobValue: null }] };
  const run = (packet, approved = packet) => preview({ ...draft, finalReadbackDigest,
    opportunityReviewDigest: sha256(JSON.stringify({ finalReadbackDigest, purpose: 'telnyx-opportunity-review-v1', review: approved })),
    readOpportunityReview: async () => ({ finalReadbackDigest, bindingVerified: true, observedAt: f.host.now(), review: packet }) });
  const { result, used } = await run(evidence);
  assert.equal(result.status, 'PrivateDraftHeld');
  assert.equal(used.source_read, baseline.used.source_read + 1);
  assert.match(result.html, /<dt>Potential New-Job Calls<\/dt><dd>2<\/dd>/);
  assert.match(result.html, /<dt>Reviewed Opportunity Groups<\/dt><dd>1<\/dd>/);
  assert.match(result.html, /C-0001, C-0002/);
  assert.match(result.html, /callback \(2\)/);
  assert.doesNotMatch(result.html, /[0-9a-f]{64}|\$0/);
  await assert.rejects(run({ ...evidence, groups: [] }, evidence), draftHeld);
  await assert.rejects(run({ ...evidence, callRowsetDigest: id('stale') }), draftHeld);
  await assert.rejects(run({ ...evidence, groups: [...evidence.groups, { ...evidence.groups[0], groupKey: id('repeat') }] }), draftHeld);
});

test('Telnyx private draft details require a fresh original result, never a copy, replay or ordinary writer', async () => {
  const { f, review } = await importedSources();
  const result = await review().reconcileFinalSources();
  const read = (proof, digest = result.finalReadbackDigest, at = f.host.now()) => telnyxDraftSnapshot(proof, digest, at);
  assert.throws(() => read(structuredClone(result)));
  const { cohort, details } = read(result);
  assert.throws(() => read(result));
  assert.equal(isClientCallDetails(details), false);
  assert.equal(isTelnyxDraftDetails(details, cohort.deployment, cohort.finalResult), true);
  assert.equal(isTelnyxDraftDetails(structuredClone(details), cohort.deployment, cohort.finalResult), false);
  assert.equal(isTelnyxDraftDetails(details, { ...cohort.deployment, CLIENT_KEY: id('other') }, cohort.finalResult), false);
  assert.equal(isTelnyxDraftDetails(details, cohort.deployment, { ...cohort.finalResult, CALLS_CAPTURED: 2 }), false);
  const [row] = details.rows;
  const callbacks = telnyxDraftCallbackRequests(details, cohort.deployment, cohort.finalResult);
  assert.equal(telnyxDraftRequestKinds(details, cohort.deployment, cohort.finalResult), null);
  assert.ok(Object.isFrozen(callbacks));
  assert.equal(callbacks[row.fact.CALL_KEY], true);
  assert.equal(telnyxDraftCallbackRequests(structuredClone(details), cohort.deployment, cohort.finalResult), null);
  assert.doesNotMatch(JSON.stringify([cohort, details]), /callbackRequested|callbackRequestsByKey/);
  assert.ok([cohort, cohort.deployment, cohort.finalResult, details, details.rows, row, row.fact].every(Object.isFrozen));
  assert.deepEqual({ ...row, fact: undefined }, { fact: undefined, sourceVersion: 3,
    callerIntent: null, coverageTrigger: null, issueSummary: null, contentWithheld: true });
  for (const field of ['WORKFLOW_FAILURE_CODE', 'BOOKABLE_OPPORTUNITY', 'NOTIFICATION_STATE', 'DURATION_MILLISECONDS']) {
    assert.equal(Object.hasOwn(row.fact, field), false);
  }
  for (const [digest, offset] of [[id('wrong'), 0], [undefined, -1], [undefined, 300001]]) {
    const proof = await review().reconcileFinalSources();
    assert.throws(() => read(proof, digest, f.host.now() + offset), { code: 'REPORT_RECONCILIATION_REQUIRED' });
  }
});

test('Telnyx private draft holds an unapproved or changed history, checkpoint or provider partition', async () => {
  const { f, batch, review, draft, deal, reads } = await importedSources();
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const run = overrides => preview({ ...draft, finalReadbackDigest, ...overrides });
  await assert.rejects(run({ finalReadbackDigest: id('other') }), draftHeld);
  await assert.rejects(run({ finalSourceDigest: id('wrong') }), draftHeld);
  await assert.rejects(run({ inventory: { ...draft.inventory, binding: { ...draft.inventory.binding,
    deploymentId: 'deployment_A' } } }), draftHeld);
  const latest = batch.store.rows.find(row => row.RECORD_TYPE === 'final_test_result');
  const changed = async (row, field, value) => {
    const original = row[field];
    row[field] = value;
    await assert.rejects(run(), draftHeld, field);
    row[field] = original;
  };
  await changed(latest, 'POLL_COUNT', 3);
  await changed(deal, 'Test_Calls_Reaching_Route', 0);
  await changed(reads.data, 'call', []);
  const checkpoint = [...batch.store.checkpoints.values()].find(item => item.RECORD_TYPE === 'call');
  await changed(checkpoint, 'LAST_PROVIDER_JOB_ID', '90001');
  await changed(checkpoint, 'LAST_ACCEPTED_ROW_COUNT', 2);
  await changed(checkpoint, 'STALE_AFTER_AT', new Date(f.host.now() - 1).toISOString());
  await changed(checkpoint, 'LAST_RECONCILED_AT', new Date(f.host.now() + 1).toISOString());
  await changed(checkpoint, 'CREATED_AT', new Date(Date.parse(checkpoint.LAST_SYNC_AT) + 1).toISOString());
  await changed(checkpoint, 'CREATED_AT', new Date(f.host.now() + 1).toISOString());
  await changed(checkpoint, 'UPDATED_AT', new Date(f.host.now() + 1).toISOString());
  await changed(checkpoint, 'UPDATED_AT', new Date(Date.parse(checkpoint.LAST_RECONCILED_AT) - 1).toISOString());
  const original = structuredClone(checkpoint);
  const verifiedAt = new Date(f.host.now()).toISOString();
  Object.assign(checkpoint, { REPORT_VERIFICATION_DIGEST: id('unrelated'), LAST_RECONCILED_AT: verifiedAt,
    UPDATED_AT: verifiedAt, VERSION: checkpoint.VERSION + 1 });
  await assert.rejects(run(), draftHeld);
  delete checkpoint.REPORT_VERIFICATION_DIGEST;
  Object.assign(checkpoint, original);
  await assert.rejects(run({ readCompleteScope: async (...args) => {
    if (args[1] === 'call') checkpoint.VERSION++;
    return reads.read(...args);
  } }), draftHeld);
});

test('Telnyx private draft accepts only an exact complete checkpoint re-attestation from the same cohort', async () => {
  const { f, batch, review, draft, reads } = await importedSources();
  const { now } = f.host;
  f.clock.value += 7_200_001;
  const verified = await review().reconcileFinalSources();
  const { finalReadbackDigest } = verified;
  const run = () => preview({ ...draft, finalReadbackDigest });
  await assert.rejects(run(), draftHeld);
  const { cohort, details } = telnyxDraftSnapshot(verified, finalReadbackDigest, now());
  const { partition: scope, fullHistoryDigest: sourceDigest } = cohort;
  const recordTypes = {}, checkpoints = {};
  for (const [type, facts] of Object.entries({ deployment: [cohort.deployment], call: cohort.calls,
    final_test_result: [cohort.finalResult] })) {
    checkpoints[type] = await batch.store.getReportCheckpoint(scope, type);
    const observed = await reads.read(scope, type);
    recordTypes[type] = { observedAt: observed.observedAt, rowCount: facts.length,
      factDigest: factRowsetDigest(type, facts), readbackDigest: readbackRowsetDigest(type, observed.rows),
      lastSourceModifiedAt: facts[0].SOURCE_MODIFIED_AT, lastRecordKey: facts[0].RECORD_KEY };
  }
  const reattest = createReportCheckpointReattestor({ analyticsStore: batch.store, now, freshnessMs: 600_000 });
  await reattest({ scope, sourceDigest, checkpoints, recordTypes, verifiedAt: new Date(now()).toISOString(),
    canonicalDigest: sha256(JSON.stringify({ ...details, capturedAt: null })) });
  assert.equal((await run()).result.status, 'PrivateDraftHeld');
  const row = batch.store.checkpoints.get(checkpoints.call.CHECKPOINT_KEY);
  const saved = structuredClone(row);
  for (const change of [{ REPORT_VERIFICATION_DIGEST: id('other') }, { STALE_AFTER_AT: new Date(now() + 500_000).toISOString() },
    { LAST_RECONCILED_AT: new Date(now() - 1).toISOString(), UPDATED_AT: new Date(now() - 1).toISOString() }]) {
    Object.assign(row, change);
    await assert.rejects(run(), draftHeld);
    Object.assign(row, saved);
  }
  Object.assign(row, checkpoints.call);
  delete row.REPORT_VERIFICATION_DIGEST;
  await assert.rejects(run(), draftHeld);
});

test('Telnyx private draft shares its bounded attempt and stops subsequent reads after cancellation', async () => {
  const { draft, review, reads, observations } = await importedSources();
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const approved = { ...draft, finalReadbackDigest };
  const reader = createTelnyxPrivateDraftReader(approved);
  reads.reads.length = 0;
  observations.length = 0;
  await assert.rejects(reader({ budget: {} }), draftHeld);
  await assert.rejects(preview(approved, { source_read: 1 }), draftHeld);
  assert.deepEqual(reads.reads, []);
  await assert.rejects(preview(approved, { analytics_read: 1 }), draftHeld);
  assert.deepEqual(reads.reads, []);
  const controller = new AbortController();
  const readCompleteScope = async (...args) => {
    const observed = await reads.read(...args);
    controller.abort();
    return observed;
  };
  await assert.rejects(preview({ ...approved, readCompleteScope }, {}, controller.signal), draftHeld);
  assert.deepEqual(reads.reads, ['deployment']);
  assert.deepEqual(observations, []);
});

test('post-import review binds exact Analytics, confirmed CRM guard and fresh Deal without publishing', async () => {
  const { f, batch, reads, options, observations, review } = await importedSources();
  const service = review();
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const before = structuredClone([f.host.store.rows, batch.store.rows, batch.submissions]);
  assert.deepEqual(Object.keys(service), ['reconcileFinalSources']);
  assert.throws(() => review({ prepareForSettlementDigest: id('other') }), held);
  await assert.rejects(service.reconcileFinalSources({}), held);
  await assert.rejects(review({ reconcileForFinalSourceDigest: id('other') }).reconcileFinalSources(), held);
  assert.equal(observations.length, 0);
  reads.reads.length = 0;
  const result = await service.reconcileFinalSources();
  assert.equal(result.status, 'FinalSourcesReconciledReportHeld');
  assert.equal(result.connectedCalls, 1);
  assert.equal(result.finalSourceDigest, options.reconcileForFinalSourceDigest);
  assert.match(result.finalReadbackDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(reads.reads, ['deployment', 'call', 'final_test_result']);
  assert.equal(observations.length, 2);
  assert.ok(Object.isFrozen(result));
  assert.doesNotMatch(JSON.stringify(result), /dealId|Candidate|readCrm|operationKey|callDetails/);
  assert.deepEqual(await service.reconcileFinalSources(), result);
  assert.deepEqual([f.host.store.rows, batch.store.rows, batch.submissions], before);
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
});

test('final readback rejects changed history, extra final, uncertain operation and stale or superseded CRM', async () => {
  const { batch, reads, deal, guard, operation, options, review } = await importedSources();
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const check = async (object, field, value) => {
    const saved = object[field];
    object[field] = value;
    await assert.rejects(review().reconcileFinalSources(), held, field);
    object[field] = saved;
  };
  const [final] = reads.data.final_test_result;
  await check(reads.data, 'final_test_result', []);
  await check(reads.data, 'final_test_result', [final, final]);
  await check(final, 'PAYLOAD_HASH', id('wrong'));
  await check(batch.store.rows.find(row => row.RECORD_TYPE === 'call'), 'POLL_COUNT', 99);
  await check(operation, 'OPERATION_FINGERPRINT', id('changed'));
  await check(operation, 'STATUS', 'reconciliation_required');
  await check(operation, 'OPERATION_VERSION', 2);
  await check(operation, 'CREATED_AT', JSON.parse(operation.OPERATION_PAYLOAD_JSON).testEndAt);
  const sources = batch.store.rows.filter(row => ['deployment', 'call'].includes(row.RECORD_TYPE));
  const latestSource = Math.max(...sources.map(row => Date.parse(row.UPDATED_AT)));
  const pending = Math.max(...sources.map(row => Date.parse(row.RECONCILED_AT)));
  assert.ok(pending < latestSource);
  await check(operation, 'CREATED_AT', new Date(pending).toISOString());
  await check(operation, 'CREATED_AT', new Date(latestSource - 1).toISOString());
  await check(guard, 'inflightOperationKey', id('busy'));
  await check(guard, 'confirmedOperationKey', id('replaced'));
  await check(deal, 'Configuration_Version', 'stale');
  await check(deal, 'Account_Name', { id: '500000002' });
  await check(deal, 'Test_Calls_Reaching_Route', 0);
  await check(deal, 'Test_Actual_Avg_Call_Duration_Seconds', 0);
  await check(deal, 'Subscription_Status', 'active');
  const stale = async (...args) => ({ ...await options.readCrmProjection(...args), observedAt: 0 });
  await assert.rejects(review({ readCrmProjection: stale }).reconcileFinalSources(), held);
  const changed = async (...args) => {
    if (args[1] === 'final_test_result') {
      const row = batch.store.rows.find(item => item.RECORD_TYPE === 'final_test_result');
      row.POLL_COUNT = Number(row.POLL_COUNT) + 1;
    }
    return options.readCompleteScope(...args);
  };
  await assert.rejects(review({ readCompleteScope: changed }).reconcileFinalSources(), held);
  const readCompleteScope = async (...args) => {
    if (args[1] === 'final_test_result') operation.OPERATION_VERSION++;
    return options.readCompleteScope(...args);
  };
  await assert.rejects(review({ readCompleteScope }).reconcileFinalSources(), held);
});

test('final sources and the private draft preserve all 26 calls when two settle at the limit', async () => {
  const { f, automatic, cutoff } = stopFixture({ approvedZip: true });
  const indexes = Array.from({ length: 26 }, (_, i) => i + 1);
  for (const index of indexes.slice(0, 24)) await f.connected(index);
  await f.admit(25);
  await f.admit(26);
  await Promise.all([f.run(25), f.run(26)]);
  const original = structuredClone(f.deployment);
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), { status: 'AutomaticCutoffRestorationRequired',
    connectedCalls: 26, inFlightOvershoot: 1, stoppedAt: original.STOPPED_AT, stopReason: 'call_limit_reached' });
  assert.deepEqual(f.deployment, original);
  f.clock.value += 1000;
  for (const index of indexes) await intakeService(f, intakeInput(f, index)).recordIntake();
  const journal = inventoryInput(f, indexes.toReversed());
  const reviewed = await automatic(journal).observeAutomaticRestoration();
  assert.equal(reviewed.status, 'AutomaticRestorationObservedReportHeld');
  assert.equal(reviewed.inFlightOvershoot, 1);
  assert.equal(reviewed.connectedCalls, 26);
  const sources = await closedSources(f, indexes, journal, reviewed);
  const result = await sources.service.prepareFinalSources();
  const { fact } = parseOutboxRow(result.finalResultCandidate, 'development');
  const summary = parseReportSummary(result.crmSummaryCandidate);
  assert.equal(fact.CALL_LIMIT, 25);
  assert.equal(fact.IN_FLIGHT_OVERSHOOT, 1);
  assert.equal(fact.CALLS_CAPTURED, 26);
  assert.equal(fact.TEST_END_REASON, 'call_limit_reached');
  assert.equal(summary.testEndReason, 'Call Limit Reached');
  assert.equal(summary.callsCaptured, 26);
  assert.equal(summary.sourceVersions.length, 26);
  assert.equal(result.callbackRequests, 26);
  const { draft, review } = await importFinal(f, sources, result);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const { result: held, used } = await preview({ ...draft, finalReadbackDigest });
  assert.equal(held.status, 'PrivateDraftHeld');
  assert.match(held.html, /1 already-admitted call.*above the 25-call limit/);
  assert.match(held.html, /callback \(26\)/);
  assert.equal(held.html.match(/Callback requested<\/th><td>Yes/g).length, 26);
  assert.deepEqual([...new Set(held.html.match(/C-\d{4}/g))].sort(),
    indexes.map(index => 'C-' + String(index).padStart(4, '0')));
  assert.equal(used.analytics_read, 6);
  assert.equal(used.report_run_write + used.workdrive_write + used.checkpoint_write, 0);
});

test('final sources hold mismatched approvals, missing readers, stale imports and changing evidence', async () => {
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const f = setup();
  await f.connected(1);
  await intakeService(f).recordIntake();
  await expire(f);
  const { input, batch, reads, settled, service } = await closedSources(f, [1]);
  const { settlementDigest } = settled;
  assert.throws(() => reportSources(f, { ...input, prepareForSettlementDigest: settlementDigest }, reads.read), held);
  assert.throws(() => finalPreparation(f, input, batch.store, reads.read, undefined), held);
  for (const value of [settled.inventoryDigest, settled.reportSourceDigest, id('different settlement')]) {
    await assert.rejects(finalPreparation(f, input, batch.store, reads.read, value).prepareFinalSources(), held);
  }
  const prior = await service.prepareFinalSources();
  const [row] = batch.store.rows;
  row.SYNC_STATUS = 'ReconciliationRequired';
  await assert.rejects(service.prepareFinalSources(), held);
  row.SYNC_STATUS = 'Succeeded';
  reads.data.final_test_result.push(targetRow(parseOutboxRow(prior.finalResultCandidate, 'development')));
  await assert.rejects(service.prepareFinalSources(), held);
  reads.data.final_test_result.pop();
  const changing = finalPreparation(f, input, batch.store, async (...args) => {
    const result = await reads.read(...args);
    if (args[1] === 'final_test_result') f.calls[0].UPDATED_AT = new Date(f.clock.value).toISOString();
    return result;
  }, settlementDigest);
  await assert.rejects(changing.prepareFinalSources(), held);
  assert.equal(f.rows('OPERATION_TABLE').length, 0);
  assert.equal(f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
});

const disconnected = Object.freeze({ status: 'disconnected_before_connection', conversationRef: null,
  connectedAt: null, conversationEndedAt: null, aiDurationMs: null });
const evidenceHeld = { code: 'TELNYX_EVIDENCE_HELD' };

// Build a complete independent journal, including admissions that never
// acquired a conversation. Never infer that outcome from the local rows.
function disconnectJournal(f, indexes, hungUp = indexes) {
  return inventoryInput({ ...f, candidate: (i, changes) =>
    f.candidate(i, hungUp.includes(i) ? { ...changes, ended: disconnected } : changes) }, indexes);
}

test('pre-connection journal reserves no 100th admission while preserving eligible replays and settlement', async () => {
  const f = setup();
  const first = await f.admit();
  for (let i = 2; i <= 99; i += 1) await f.admit(i);
  const insert = f.host.store.insertUnique.bind(f.host.store);
  let writes = 0;
  f.host.store.insertUnique = async (...args) => {
    writes += 1;
    return insert(...args);
  };
  await assert.rejects(f.admit(100), evidenceHeld);
  assert.equal(writes, 0);
  assert.equal(f.receipts.length, 99 * 4);
  assert.deepEqual(await f.admit(), { ...first, duplicate: true });
  // Disjoint incomplete admissions occupy two places even though every
  // individual group now has fewer than 99 rows.
  const tail = f.receipts.splice(-8);
  f.receipts.push(tail[0], tail[5]);
  await assert.rejects(f.admit(100), evidenceHeld);
  assert.equal(writes, 0);
  f.receipts.splice(-2, 2, ...tail);
  assert.deepEqual(await f.run(1, { ended: disconnected }), { status: 'DisconnectedBeforeConnection', duplicate: false });
  assert.equal(writes, 1);
  assert.equal(f.deployment.HANDLED_COUNT, 0);
});

test('pre-connection admission rechecks hangup after deployment readback and time after the final lookup', async () => {
  for (const interruption of ['disconnect', 'stale', 'expiry']) {
    const f = setup();
    await f.admit();
    const { store, config } = f.host;
    const unique = store.unique.bind(store);
    let reads = 0;
    let interrupted = false;
    store.unique = async (table, column, key) => {
      const result = await unique(table, column, key);
      if (interrupted) return result;
      if (table === config.tables.DEPLOYMENT_TABLE && ++reads === 2 && interruption === 'disconnect') {
        interrupted = true;
        await f.run(1, { ended: disconnected });
      }
      return result;
    };
    const blocked = store.hasTelnyxAdmissionBlocker;
    store.hasTelnyxAdmissionBlocker = async (...keys) => {
      const result = await blocked(...keys);
      if (!interrupted && reads === 2) {
        interrupted = true;
        f.clock.value = interruption === 'expiry' ? Date.parse(f.deployment.EXPIRES_AT)
          : f.clock.value + config.maxSignatureAgeMs + 1;
      }
      return result;
    };
    await assert.rejects(f.admit(), interruption === 'expiry' ? { code: 'CONFIGURATION_UNAVAILABLE' } : evidenceHeld);
    assert.equal(interrupted, true);
    assert.equal(f.receipts.length, interruption === 'disconnect' ? 5 : 4);
    assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
  }
});

test('the deployment read after the blocker lookup must match and finish before expiry', async () => {
  for (const change of ['missing', 'version', 'expiry']) {
    const f = setup();
    const { store, config } = f.host;
    const blocked = store.hasTelnyxAdmissionBlocker;
    const unique = store.unique.bind(store);
    store.hasTelnyxAdmissionBlocker = async (...keys) => {
      const result = await blocked(...keys);
      store.unique = async (...args) => {
        const row = await unique(...args);
        if (args[0] !== config.tables.DEPLOYMENT_TABLE) return row;
        if (change === 'missing') return null;
        if (change === 'version') return { ...row, COUNT_VERSION: row.COUNT_VERSION + 1 };
        f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
        return row;
      };
      return result;
    };
    await assert.rejects(f.admit(), change === 'expiry' ? { code: 'CONFIGURATION_UNAVAILABLE' } : evidenceHeld);
    assert.equal(f.receipts.length, 4);
    assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  }
});

test('pre-connection settlement needs an explicit signed disposition for the committed admission', async () => {
  const f = setup();
  await assert.rejects(f.run(1, { ended: disconnected }), evidenceHeld);
  assert.equal(f.receipts.length, 0);
  // Commit later than the signed admission to distinguish the two clocks.
  await f.admit();
  const committed = f.clock.value;
  for (const patch of [
    { status: 'not_connected' }, { status: 'unknown' }, { status: 'connected_ended' },
    { conversationRef: id('other') }, { connectedAt: committed }, { conversationEndedAt: committed },
    { aiDurationMs: 0 }, { aiDurationMs: 1 }, { disconnectedAt: null }, { disconnectedAt: committed - 1 },
    { disconnectedAt: committed + 10000 }, { sessionRef: id('other') }, { legRef: id('other') },
    { admissionDigest: id('other') }, { admissionSeal: id('other') }, { detail: 'unexpected' },
  ]) await assert.rejects(f.run(1, { ended: { ...disconnected, disconnectedAt: committed, ...patch } }), evidenceHeld);
  const [record] = await f.candidate(1, { ended: { ...disconnected, disconnectedAt: committed } }).readTerminal();
  for (const readTerminal of [
    () => [], () => [record, record], () => signed('terminal', record.facts, admission),
    () => [{ ...record, facts: { ...record.facts, disconnectedAt: committed + 1 } }],
  ]) await assert.rejects(f.run(1, { sources: { readTerminal } }), evidenceHeld);
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('pre-connection receipt recovers a lost reply and blocks re-admission, late intake and contradictory evidence', async () => {
  const f = setup();
  await f.admit();
  const before = structuredClone(f.deployment);
  const insert = f.host.store.insertUnique.bind(f.host.store);
  let attempts = 0;
  f.host.store.insertUnique = async (...args) => {
    attempts += 1;
    await insert(...args);
    throw new Error('lost reply');
  };
  const recovered = { status: 'DisconnectedBeforeConnection', duplicate: true };
  assert.deepEqual(await f.run(1, { ended: disconnected }), recovered);
  const snapshot = structuredClone(f.host.store.rows);
  f.clock.value += 1;
  assert.deepEqual(await f.run(1, { ended: disconnected }), recovered);
  await assert.rejects(f.admit(), evidenceHeld);
  await assert.rejects(f.run(), evidenceHeld);
  await assert.rejects(f.run(1, { ended: { ...disconnected, disconnectedAt: NOW } }), evidenceHeld);
  await assert.rejects(intakeService(f).recordIntake(), evidenceHeld);
  await assert.rejects(intakeService(f, { ...intakeInput(f),
    readTerminal: f.candidate(1, { ended: disconnected }).readTerminal }).recordIntake(), evidenceHeld);
  assert.equal(attempts, 1);
  assert.equal(f.receipts.length, 5);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.deployment, before);
  assert.deepEqual(f.host.store.rows, snapshot);
});

test('pre-connection and connected outcomes compete for one admission key before any conversation claim', async () => {
  for (const first of ['connected_ended', disconnected.status, 'duplicate']) {
    const f = setup();
    await f.admit();
    const insert = f.host.store.insertUnique.bind(f.host.store);
    const arrived = Promise.withResolvers();
    const committed = Promise.withResolvers();
    f.host.store.insertUnique = async (...args) => {
      const row = args[2];
      if (row.RECEIPT_KIND !== 'telnyx_terminal' || first === 'duplicate') return insert(...args);
      if (row.EVENT_TYPE === first) {
        await arrived.promise;
        const result = await insert(...args);
        committed.resolve();
        return result;
      }
      arrived.resolve();
      await committed.promise;
      return insert(...args);
    };
    const outcomes = await Promise.allSettled([f.run(1, { ended: disconnected }),
      f.run(1, first === 'duplicate' ? { ended: disconnected } : {})]);
    if (first === 'duplicate') {
      assert.deepEqual(outcomes.map(result => result.value.duplicate).sort(), [false, true]);
    } else {
      assert.equal(outcomes.filter(result => result.status === 'rejected').length, 1);
      assert.equal(outcomes[first === 'connected_ended' ? 1 : 0].status, 'fulfilled');
    }
    const connected = Number(first === 'connected_ended');
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_terminal').length, 1);
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_conversation').length, connected);
    assert.equal(f.calls.length, connected);
    assert.equal(f.deployment.HANDLED_COUNT, connected);
    assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  }
});

test('pre-connection hangups require a complete stable journal and cannot bypass a missing restoration', async () => {
  const f = setup();
  await f.admit();
  await f.run(1, { ended: disconnected });
  await expire(f);
  const input = disconnectJournal(f, [1]);
  const result = await inventory(f, input);
  assert.equal(result.connectedCalls + result.inFlightOvershoot, 0);
  const cached = await input.readTerminalInventory({ scope: id(canonicalJson(input.binding)), challenge: id('old'),
    stoppedAt: f.deployment.STOPPED_AT, stopReason: f.deployment.STOP_REASON });
  for (const invalid of [inventoryInput(f), inventoryInput(f, [1]), disconnectJournal(f, [2]),
    { ...input, readTerminalInventory: () => cached }]) await assert.rejects(inventory(f, invalid), evidenceHeld);
  const receipt = f.receipts.at(-1);
  for (const patch of [{ STATUS: 'Pending' }, { RECEIPT_VERSION: 2 }, { EVENT_TYPE: 'connected_ended' },
    ...['LEASE_TOKEN', 'LEASE_EXPIRES_AT', 'LAST_ERROR_CODE', 'NEXT_ATTEMPT_AT',
      'JOB_REFERENCE', 'ENQUEUED_AT'].map(field => ({ [field]: 'unexpected worker state' })),
    { ROWID: f.receipts[0].ROWID },
    { RECEIVED_AT: f.deployment.STOPPED_AT, PROCESSED_AT: f.deployment.STOPPED_AT }]) {
    f.receipts[f.receipts.length - 1] = { ...receipt, ...patch };
    await assert.rejects(inventory(f, input), evidenceHeld);
  }
  f.receipts.pop();
  await assert.rejects(inventory(f, input), evidenceHeld);
  f.receipts.push(receipt);
  assert.deepEqual(await inventory(f, input), result);
  const stopped = setup();
  await stopped.admit();
  await stopped.run(1, { ended: disconnected });
  Object.assign(stopped.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested',
    STOPPED_AT: new Date(stopped.clock.value).toISOString(), GO_LIVE_APPROVAL_STATUS: 'Revoked',
    COUNT_VERSION: stopped.deployment.COUNT_VERSION + 1 });
  await assert.rejects(inventory(stopped, disconnectJournal(stopped, [1])), { code: 'REPORT_RECONCILIATION_REQUIRED' });
});

test('pre-connection hangups never trigger the 25-call cutoff or inflate in-flight overshoot', async () => {
  const f = setup();
  for (let i = 1; i <= 24; i += 1) await f.connected(i);
  await f.admit(25);
  await f.run(25, { ended: disconnected });
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  assert.equal(f.deployment.HANDLED_COUNT, 24);
  await f.admit(26);
  await f.admit(27);
  await f.run(26);
  assert.equal(f.deployment.STOP_REASON, 'call_limit_reached');
  await assert.rejects(f.admit(28));
  await f.run(27, { ended: disconnected });
  const ids = Array.from({ length: 27 }, (_, i) => i + 1);
  const proof = await inventory(f, disconnectJournal(f, ids, [25, 27]));
  assert.equal(proof.connectedCalls, 25);
  assert.equal(proof.inFlightOvershoot, 0);
  await assert.rejects(inventory(f, disconnectJournal(f, ids, [26, 27])), evidenceHeld);
});

test('pre-connection settlement after expiry reaches a private draft with only the connected cohort', async () => {
  for (const mixed of [false, true]) {
    const f = setup({ approvedZip: true });
    if (mixed) {
      await f.connected(1);
      await intakeService(f).recordIntake();
    }
    await f.admit(2);
    await expire(f);
    const indexes = mixed ? [1, 2] : [2];
    const input = disconnectJournal(f, indexes, [2]);
    await assert.rejects(inventory(f, input), evidenceHeld);
    f.clock.value += 1000;
    await f.run(2, { ended: disconnected });
    const sources = await closedSources(f, indexes, input);
    const count = Number(mixed);
    assert.equal(sources.batch.tables.get('call').size, count);
    assert.equal(sources.settled.callbackRequests, count);
    const prepared = await sources.service.prepareFinalSources();
    const { fact } = parseOutboxRow(prepared.finalResultCandidate, 'development');
    assert.equal(fact.CALLS_CAPTURED, count);
    assert.equal(fact.OFFICE_FOLLOW_UP_CALLS, count);
    assert.equal(parseReportSummary(prepared.crmSummaryCandidate).sourceVersions.length, count);
    const { review, draft } = await importFinal(f, sources, prepared);
    const { finalReadbackDigest } = await review().reconcileFinalSources();
    const { result } = await preview({ ...draft, finalReadbackDigest });
    assert.equal(result.status, 'PrivateDraftHeld');
    assert.match(result.html, mixed ? /callback \(1\)/ : /No connected calls/);
    assert.doesNotMatch(result.html, /C-0002|disconnected_before_connection/);
    assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  }
});

function dispositionInput(f, index = 1, { shared, source, reviewer, capture } = {}) {
  const candidate = f.candidate(index);
  const read = (kind, key, changes) => async (reference, signal) => {
    const [{ facts: ended }] = await candidate.readTerminal();
    assert.ok(Object.isFrozen(reference) && signal instanceof AbortSignal && !signal.aborted);
    assert.deepEqual(reference, { scope: id(canonicalJson(candidate.binding)),
      admissionDigest: ended.admissionDigest, challenge: reference.challenge });
    assert.match(reference.challenge, /^[a-f0-9]{64}$/);
    const result = signed(kind, { ...reference, observedAt: f.clock.value, admissionSeal: ended.admissionSeal,
      terminalDigest: id(canonicalJson(ended)), conversationRef: ended.conversationRef, status: 'no_request_final',
      outcome: 'caller_abandoned', requestedAction: 'none', officeFollowUp: 'review', ...shared, ...changes }, key);
    if (capture) capture[kind] = result;
    return result;
  };
  return { ...candidate, readDisposition: read('disposition', terminal, source),
    readDispositionConfirmation: read('disposition_confirmation', admission, reviewer) };
}

test('signed dispositions settle mixed connected calls through private review without adding requests', async () => {
  const f = setup({ approvedZip: true });
  await f.connected(1);
  await intakeService(f).recordIntake();
  await f.connected(2);
  const record = () => intakeService(f, dispositionInput(f, 2)).recordDisposition();
  const results = await Promise.all([record(), record()]);
  assert.ok(results.every(row => row.status === 'DispositionVerifiedReportHeld'));
  assert.deepEqual(results.map(row => row.duplicate).sort(), [false, true]);
  assert.deepEqual(await f.run(2), { status: 'DispositionVerifiedReportHeld', duplicate: true });
  await f.connected(3);
  await expire(f);
  f.clock.value += 1000;
  const spam = dispositionInput(f, 3, { shared: { outcome: 'spam', officeFollowUp: 'none' } });
  assert.deepEqual(await intakeService(f, spam).recordDisposition(),
    { status: 'DispositionVerifiedReportHeld', duplicate: false });
  assert.equal(f.deployment.HANDLED_COUNT, 3);
  assert.equal(requestOwners(f).length, 1);
  assert.equal(intakeReceipts(f).length, 3);
  for (const row of f.calls.slice(1)) {
    assert.equal(row.CALL_VERSION, 3);
    const canonical = JSON.parse(row.CANONICAL_CALL_JSON);
    assert.equal(canonical.noRequest, true);
    assert.equal(canonical.callbackRequested, false);
    assert.equal(canonical.officeFollowUpRequired, canonical.outcome === 'caller_abandoned');
    const receipt = intakeReceipts(f).find(item => item.CALL_KEY === row.CALL_KEY);
    assert.equal(receipt.EVENT_TYPE, 'disposition_verified');
    assert.doesNotMatch(row.CANONICAL_CALL_JSON + receipt.EVENT_DATA_JSON,
      /requestDigest|requestOwner|callbackRef|conversationRef|challenge|customerType|urgency|transcript/);
  }
  const sources = await closedSources(f, [1, 2, 3]);
  assert.equal(sources.settled.callbackRequests, 1);
  const [day] = sources.batch.tables.get('daily_metric').values();
  assert.equal(day.UNRESOLVED_CALLS, 1);
  assert.equal(day.SPAM_CALLS, 1);
  const prepared = await sources.service.prepareFinalSources();
  const { fact } = parseOutboxRow(prepared.finalResultCandidate, 'development');
  const summary = parseReportSummary(prepared.crmSummaryCandidate);
  assert.equal(fact.CALLS_CAPTURED, 3);
  assert.equal(fact.QUALIFIED_OPPORTUNITIES, 1);
  assert.equal(fact.OFFICE_FOLLOW_UP_CALLS, 2);
  assert.match(summary.dataConfidenceNotes, /signed call outcomes/);
  assert.equal(summary.callsCaptured, 3);
  assert.equal(summary.qualifiedOpportunities, 1);
  assert.equal(summary.officeFollowUpCalls, 2);
  const { review, draft } = await importFinal(f, sources, prepared);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const { result } = await preview({ ...draft, finalReadbackDigest });
  assert.equal(result.status, 'PrivateDraftHeld');
  assert.match(result.html, /callback \(1\)/);
  assert.match(result.html, /C-0003/);
  const records = result.html.split('<section class="call-detail">').slice(1);
  assert.match(records[0], /Callback requested<\/th><td>Yes/);
  assert.match(records[1], /Caller Abandoned.*Callback requested<\/th><td>No.*Office Follow-Up<\/th><td>Yes/);
  assert.match(records[2], /Spam.*Callback requested<\/th><td>No.*Office Follow-Up<\/th><td>No/);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
});

test('signed dispositions preserve one captured call and an explicit zero callback count', async () => {
  const f = setup();
  await f.connected();
  await expire(f);
  f.clock.value += 1000;
  await intakeService(f, dispositionInput(f)).recordDisposition();
  const sources = await closedSources(f, [1]);
  const result = await sources.service.prepareFinalSources();
  assert.equal(result.callbackRequests, 0);
  const { fact } = parseOutboxRow(result.finalResultCandidate, 'development');
  assert.equal(fact.CALLS_CAPTURED, 1);
  assert.equal(fact.QUALIFIED_OPPORTUNITIES, 0);
  assert.equal(fact.OFFICE_FOLLOW_UP_CALLS, 1);
  assert.equal(requestOwners(f).length, 0);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
});

test('signed dispositions require two fresh independent final decisions for the exact counted terminal', async () => {
  const f = setup();
  await f.admit();
  const record = input => intakeService(f, input).recordDisposition();
  await assert.rejects(record(dispositionInput(f)), evidenceHeld);
  await f.run();
  const input = dispositionInput(f);
  const before = structuredClone(f.host.store.rows);
  assert.deepEqual(Object.keys(intakeService(f, input)), ['recordDisposition']);
  assert.throws(() => intakeService(f, { ...input, readDispositionConfirmation: input.readDisposition }), evidenceHeld);
  assert.throws(() => intakeService(f, { ...input, ...intakeInput(f) }), evidenceHeld);
  await assert.rejects(intakeService(f, input).recordDisposition({ outcome: 'spam' }), evidenceHeld);
  const other = id('another');
  for (const shared of [
    { requestedAction: null }, { requestedAction: 'callback' }, { status: 'partial' }, { outcome: 'unresolved' },
    { outcome: 'potential_job' }, { officeFollowUp: null }, { transcript: 'unexpected' }, { requestRef: other },
    { scope: other }, { challenge: other }, { admissionDigest: other }, { admissionSeal: other },
    { terminalDigest: other }, { conversationRef: other }, { observedAt: f.clock.value - 1 },
  ]) await assert.rejects(record(dispositionInput(f, 1, { shared })), evidenceHeld);
  for (const reviewer of [{ outcome: 'spam' }, { officeFollowUp: 'none' }, { requestedAction: 'callback' },
    { status: 'unconfirmed' }, { observedAt: f.clock.value + 1 }]) {
    await assert.rejects(record(dispositionInput(f, 1, { reviewer })), evidenceHeld);
  }
  await assert.rejects(record({ ...input, readDisposition: async () => [] }), evidenceHeld);
  for (const [kind, key] of [['disposition_confirmation', terminal], ['confirmation', admission]]) {
    await assert.rejects(record({ ...input, readDispositionConfirmation: async (...args) =>
      signed(kind, (await input.readDispositionConfirmation(...args))[0].facts, key) }), evidenceHeld);
  }
  assert.deepEqual(f.host.store.rows, before);
  const capture = {};
  await record(dispositionInput(f, 1, { capture }));
  const after = structuredClone(f.host.store.rows);
  await assert.rejects(record({ ...input, readDisposition: async () => capture.disposition,
    readDispositionConfirmation: async () => capture.disposition_confirmation }), evidenceHeld);
  assert.deepEqual(f.host.store.rows, after);
  await assert.rejects(record(dispositionInput(f, 1, { shared: { outcome: 'spam' } })), evidenceHeld);
  await assert.rejects(intakeService(f).recordIntake(), evidenceHeld);
  assert.equal(disputes(f).length, 1);
  await expire(f);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
});

test('a signed no-request decision after intake holds the report across lost acknowledgment and restart', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await intakeService(f).recordIntake();
  await expire(f);
  const original = structuredClone(intakeReceipts(f));
  const input = inventoryInput(f, [1]);
  assert.equal((await inventory(f, input)).connectedCalls, 1);
  const store = f.host.store;
  const insert = store.insertUnique.bind(store);
  let attempts = 0;
  store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND !== 'telnyx_dispute') return insert(...args);
    attempts++;
    await insert(...args);
    throw new Error('dispute acknowledgment lost');
  };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(intakeService(f, dispositionInput(f)).recordDisposition(), evidenceHeld);
    await assert.rejects(inventory(f, input), evidenceHeld);
  }
  assert.equal(attempts, 1);
  assert.equal(disputes(f).length, 1);
  assert.deepEqual(intakeReceipts(f), original);
  assert.equal((await f.run(1)).duplicate, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
});

test('two competing signed dispositions keep the winning call but withhold the disputed report', async () => {
  const f = setup();
  await f.connected();
  const results = await Promise.allSettled([{}, { outcome: 'spam', officeFollowUp: 'none' }]
    .map(shared => intakeService(f, dispositionInput(f, 1, { shared })).recordDisposition()));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, evidenceHeld.code);
  assert.equal(disputes(f).length, 1);
  assert.equal(intakeReceipts(f).length, 1);
  assert.equal(requestOwners(f).length, 0);
  await expire(f);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
});

test('signed dispositions recover only the original receipt across an interrupted promotion', async () => {
  const f = setup();
  await f.connected();
  const record = () => intakeService(f, dispositionInput(f)).recordDisposition();
  const store = f.host.store;
  const mutate = store.mutate.bind(store);
  store.mutate = async () => { throw new Error('interrupted before promotion'); };
  await assert.rejects(record(), evidenceHeld);
  store.mutate = mutate;
  const original = structuredClone(intakeReceipts(f));
  assert.equal(original.length, 1);
  assert.equal(f.calls[0].CALL_VERSION, 2);
  // An invalid claim does not dispute a verified decision. Two matching
  // signed sources for another outcome would deliberately hold inventory.
  await assert.rejects(intakeService(f, intakeInput(f, 1, {
    confirmation: { status: 'unconfirmed' },
  })).recordIntake(), evidenceHeld);
  assert.equal(disputes(f).length, 0);
  assert.deepEqual(await record(), { status: 'DispositionVerifiedReportHeld', duplicate: true });
  assert.deepEqual(intakeReceipts(f), original);
  assert.equal(requestOwners(f).length, 0);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  await expire(f);
  const input = inventoryInput(f, [1]);
  assert.equal((await inventory(f, input)).connectedCalls, 1);
  intakeReceipts(f)[0].EVENT_DATA_JSON = intakeReceipts(f)[0].EVENT_DATA_JSON.replace('caller_abandoned', 'spam');
  await assert.rejects(inventory(f, input), evidenceHeld);
  await assert.rejects(record(), evidenceHeld);
});

test('signed dispositions hold a concurrent request claim even if the claim reply was lost', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const store = f.host.store;
  const insert = store.insertUnique.bind(store);
  store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_intake') {
      store.insertUnique = async (...other) => {
        if (other[2].RECEIPT_KIND === 'telnyx_intake') throw new Error('request receipt interrupted');
        await insert(...other);
        throw new Error('claim reply lost');
      };
      await assert.rejects(intakeService(f).recordIntake(), evidenceHeld);
      store.insertUnique = insert;
    }
    return insert(...args);
  };
  const record = () => intakeService(f, dispositionInput(f)).recordDisposition();
  await assert.rejects(record(), evidenceHeld);
  assert.equal(intakeReceipts(f).length, 1);
  assert.equal(requestOwners(f).length, 1);
  assert.equal(f.calls[0].CALL_VERSION, 2);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  await expire(f);
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(record(), evidenceHeld);
  await assert.rejects(intakeService(f).recordIntake(), evidenceHeld);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
  assert.deepEqual(f.host.store.rows, before);
});

test('final sources distinguish verified zero, missing intake and connections after the report cutoff', async () => {
  const empty = setup();
  await expire(empty);
  const { service } = await closedSources(empty, []);
  const result = await service.prepareFinalSources();
  const { fact } = parseOutboxRow(result.finalResultCandidate, 'development');
  const summary = parseReportSummary(result.crmSummaryCandidate);
  assert.equal(fact.CALLS_CAPTURED, 0);
  assert.equal(fact.OFFICE_FOLLOW_UP_CALLS, 0);
  assert.equal(fact.BOOKABLE_OPPORTUNITIES, 0);
  assert.equal(fact.SOURCE_MODIFIED_AT, empty.deployment.STOPPED_AT);
  assert.deepEqual(summary.sourceVersions, []);
  for (const afterCutoff of [false, true]) {
    const f = setup();
    if (afterCutoff) f.clock.value = Date.parse(f.deployment.EXPIRES_AT) - 500;
    await f.admit(1);
    await expire(f);
    await f.run(1);
    if (afterCutoff) await intakeService(f).recordIntake();
    const closed = await closedSources(f, [1]);
    assert.equal(closed.settled.callbackRequests, afterCutoff ? 1 : null);
    await assert.rejects(closed.service.prepareFinalSources(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(closed.batch.tables.get('final_test_result').size, 0);
  }
});

function intentInput(f, index, requestKind, intake = {}) {
  return intakeInput(f, index, { intake: { ...intake, requestKind }, confirmation: { requestKind } });
}

test('signed request kind separates new work from follow-up in Analytics, CRM and the draft', async () => {
  const f = setup({ approvedZip: true, requestKindRequired: true });
  const cases = [
    ['existing', 'new_service_request', {}, 'potential_job'],
    ['existing', 'new_service_request', { urgency: 'urgent' }, 'urgent_potential_job'],
    ['existing', 'existing_job_follow_up', {}, 'existing_customer'],
    ['new', 'existing_job_follow_up', {}, 'unresolved'],
    ['existing', 'unknown', {}, 'unresolved'],
    ['new', 'unknown', {}, 'unresolved'],
    ['new', 'new_service_request', { requestedAction: 'information' }, 'other_general_inquiry'],
    ['existing', 'new_service_request', { requestedAction: 'none' }, 'unresolved'],
    ['existing', 'new_service_request', { zip: '66212' }, 'out_of_area'],
    ['existing', 'new_service_request', { service: 'septic pumping' }, 'unsupported_service'],
    ['new', 'new_service_request', {}, 'potential_job'],
  ];
  const indexes = cases.map((_, index) => index + 1);
  for (const index of indexes) {
    const [customerType, requestKind, intake, outcome] = cases[index - 1];
    await f.connected(index);
    const input = intentInput(f, index, requestKind, { customerType, ...intake });
    await intakeService(f, input).recordIntake();
    const call = JSON.parse(f.calls.at(-1).CANONICAL_CALL_JSON);
    const receipt = JSON.parse(intakeReceipts(f).at(-1).EVENT_DATA_JSON);
    assert.equal(call.requestKind, requestKind);
    assert.equal(receipt.requestKind, requestKind);
    assert.equal(call.customerType, customerType);
    assert.equal(call.outcome, outcome);
    assert.equal(call.callbackRequested, (intake.requestedAction ?? 'callback') === 'callback');
    assert.equal(call.officeFollowUpRequired, outcome !== 'other_general_inquiry');
    assert.equal(Object.hasOwn(call, 'bookableOpportunity'), false);
  }
  await f.connected(12);
  await intakeService(f, dispositionInput(f, 12)).recordDisposition();
  assert.equal(Object.hasOwn(JSON.parse(f.calls.at(-1).CANONICAL_CALL_JSON), 'requestKind'), false);
  await expire(f);
  const sources = await closedSources(f, [...indexes, 12]);
  assert.equal(sources.settled.callbackRequests, 9);
  const final = await sources.service.prepareFinalSources();
  const { fact } = parseOutboxRow(final.finalResultCandidate, 'development');
  const summary = parseReportSummary(final.crmSummaryCandidate);
  for (const [metric, field, count] of [
    ['CALLS_CAPTURED', 'callsCaptured', 12], ['QUALIFIED_OPPORTUNITIES', 'qualifiedOpportunities', 3],
    ['EXISTING_CUSTOMER_CALLS', 'existingCustomerCalls', 1], ['WRONG_FIT_CALLS', 'outOfAreaOrWrongFitCalls', 2],
    ['URGENT_REQUESTS', 'urgentRequests', 1], ['OFFICE_FOLLOW_UP_CALLS', 'officeFollowUpCalls', 11],
  ]) {
    assert.equal(fact[metric], count);
    assert.equal(summary[field], count);
  }
  assert.doesNotMatch(JSON.stringify([final, sources.reads.data.call]),
    /requestKind|new_service_request|existing_job_follow_up/);
  const { draft, review } = await importFinal(f, sources, final);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const { result } = await preview({ ...draft, finalReadbackDigest });
  assert.equal(result.status, 'PrivateDraftHeld');
  assert.match(result.html, /Potential new-job calls not yet grouped: 3/);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
});

test('restored pilot outcomes keep signed request kinds private and separate callback proof from recovered work', async () => {
  const { f, connect, restoration, cutoff } = pilotFixture();
  for (const i of [1, 2, 3]) {
    await f.admit(i);
    f.clock.value += 1000;
    await connect(i);
    await f.run(i);
    if (i === 3) {
      const spam = dispositionInput(f, i, { shared: { outcome: 'spam', officeFollowUp: 'none' } });
      await intakeService(f, spam).recordDisposition();
    } else {
      const kind = i === 1 ? 'new_service_request' : 'existing_job_follow_up';
      await intakeService(f, intentInput(f, i, kind, { customerType: 'existing' })).recordIntake();
    }
  }
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await cutoff().checkAutomaticCutoff();
  const sources = await closedSources(f, [3, 1, 2]);
  const { draft, review, reads, batch } = await importFinal(f, sources, await sources.service.prepareFinalSources());
  const inventory = { ...sources.input, automaticRestoration: restoration };
  const verified = await review({ automaticRestoration: restoration }).reconcileFinalSources();
  const { finalReadbackDigest } = verified;
  const { cohort, details } = telnyxDraftSnapshot(verified, finalReadbackDigest, draft.now());
  const { deployment, finalResult } = cohort;
  const kinds = telnyxDraftRequestKinds(details, deployment, finalResult);
  const lookup = outcome => cohort.calls.find(fact => fact.OUTCOME === outcome).CALL_KEY;
  const demand = lookup('potential_job'), existing = lookup('existing_customer'), spam = lookup('spam');
  assert.ok(Object.isFrozen(kinds));
  assert.deepEqual({ ...kinds }, { [demand]: 'new_service_request', [existing]: 'existing_job_follow_up', [spam]: 'unknown' });
  assert.equal(telnyxDraftRequestKinds(structuredClone(details), deployment, finalResult), null);
  assert.equal(telnyxDraftRequestKinds(details, { ...deployment, CLIENT_KEY: id('other') }, finalResult), null);
  assert.equal(telnyxDraftRequestKinds(details, deployment, { ...finalResult, CALLS_CAPTURED: 2 }), null);
  assert.doesNotMatch(JSON.stringify([verified, cohort, details, reads.data]),
    /requestKindsByKey|requestKind|new_service_request|existing_job_follow_up/);
  const reviewedAt = new Date(draft.now()).toISOString();
  const calls = [existing, spam, demand].map(callKey => ({ callKey, sourceVersion: 3,
    kind: callKey === demand ? 'new_request' : callKey === existing ? 'existing_update' : 'spam',
    intentReference: id('intent-' + callKey), requestKind: kinds[callKey], callbackRequested: callKey !== spam,
    groupKey: callKey === demand ? id('new-work') : null }));
  const evidence = { status: 'reviewed', reviewedAt, reviewerReference: id('outcome-reviewer'), calls, confirmations: [],
    rowsets: Object.fromEntries(Object.entries(reads.data).map(([type, rows]) => [type, readbackRowsetDigest(type, rows)])) };
  const unchanged = () => structuredClone([f.host.store.rows, batch.store.rows, batch.store.checkpoints, batch.submissions]);
  const before = unchanged();
  let readsMade = 0;
  const reviewDigest = () => sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review: evidence }));
  const compose = (changes = {}) => createTelnyxOutcomeReader({ ...draft, inventory, finalReadbackDigest,
    reviewDigest: reviewDigest(),
    readOutcomes: async options => {
      assert.deepEqual(Object.keys(options), ['signal']);
      readsMade++;
      return { bindingVerified: true, historyComplete: true, observedAt: draft.now(), review: evidence };
    }, ...changes });
  async function run(changes) {
    const budget = packetBudget();
    try { return await compose(changes)({ budget }); }
    finally { budget.close(); }
  }
  assert.throws(() => compose({ inventory: sources.input }), draftHeld);
  const { requestKindRequired, ...legacy } = inventory.binding;
  assert.throws(() => compose({ inventory: { ...inventory, binding: legacy } }), draftHeld);
  assert.throws(() => compose({ pdfRenderer: null }), draftHeld);
  assert.throws(() => compose({ readOutcomes: draft.crm.readDeal }), draftHeld);
  await assert.rejects(run({ finalReadbackDigest: id('foreign') }), draftHeld);
  await assert.rejects(run({ inventory: { ...inventory, automaticRestoration: {
    ...restoration, readRestoration: () => [] } } }), draftHeld);
  assert.equal(readsMade, 0);
  const result = await run();
  assert.deepEqual(result, { status: 'PrivateOutcomesHeld', totals: { capturedCalls: 3, spamCalls: 1,
    staffTestCalls: 0, unsuitableCalls: 0, existingUpdates: 1, repeatCalls: 0, unclassifiedCalls: 0,
    qualifiedOpportunities: 1, callbackRequests: 2, completedCallbacks: null, completedFollowUps: null,
    confirmedBookings: null, recoveredJobs: null, invoiced: null, collected: null } });
  assert.throws(() => takeTelnyxPacketSources(result), draftHeld);
  for (const [index, change] of [[2, { requestKind: 'existing_job_follow_up', kind: 'existing_update', groupKey: null }],
    [1, { requestKind: 'new_service_request' }], [0, { callbackRequested: false }]]) {
    const prior = calls[index];
    calls[index] = { ...prior, ...change };
    await assert.rejects(run(), draftHeld);
    calls[index] = prior;
  }
  const completion = { recordKey: id('record'), evidenceReference: id('confirmation'), callKey: existing,
    kind: 'callback_completed', status: 'confirmed', source: 'customer_crm', revision: 1, previous: null, observedAt: reviewedAt };
  evidence.confirmations.push(completion);
  const confirmed = await run();
  assert.deepEqual(confirmed.totals, { ...result.totals, completedCallbacks: 1, completedFollowUps: 1 });
  completion.kind = 'attributed_job_completed';
  await assert.rejects(run(), draftHeld);
  Object.assign(completion, { kind: 'collected', callKey: demand, source: 'customer_ledger',
    amountMinorUnits: 1200, currency: 'USD' });
  await assert.rejects(run(), draftHeld);
  let grants = 0;
  const readFinancialPermission = async () => ({ approved: ++grants === 1, bindingVerified: true,
    authorizerReference: id('finance'), purpose: 'private_financial_outcomes', reviewDigest: reviewDigest(),
    observedAt: draft.now(), expiresAt: draft.now() + 1000 });
  await assert.rejects(run({ readFinancialPermission }), draftHeld);
  assert.equal(grants, 2);
  assert.deepEqual(unchanged(), before);
});

test('signed request kind is fixed by the original activation and cannot upgrade a legacy receipt', async () => {
  const f = setup({ approvedZip: true });
  await assert.rejects(f.admit(1, { pin: { requestKindRequired: true } }), evidenceHeld);
  assert.equal(f.receipts.length, 0);
  await f.connected();
  const intake = { customerType: 'existing' };
  const legacy = () => intakeService(f, intakeInput(f, 1, { intake })).recordIntake();
  await legacy();
  const before = structuredClone(f.host.store.rows);
  assert.equal(f.calls[0].OUTCOME, 'existing_customer');
  assert.doesNotMatch(f.calls[0].CANONICAL_CALL_JSON + intakeReceipts(f)[0].EVENT_DATA_JSON, /requestKind/);
  const rich = intentInput(f, 1, 'new_service_request', intake);
  await assert.rejects(intakeService(f, rich).recordIntake(), evidenceHeld);
  rich.binding.requestKindRequired = true;
  await assert.rejects(intakeService(f, rich).recordIntake(), evidenceHeld);
  assert.deepEqual(await legacy(), { status: 'IntakeVerifiedReportHeld', duplicate: true });
  assert.deepEqual(f.host.store.rows, before);
});

test('signed request kind cannot fall back to the old payload or use one-sided or invalid intent', async () => {
  const f = setup({ approvedZip: true, requestKindRequired: true });
  await f.connected();
  const before = structuredClone(f.host.store.rows);
  const plain = intakeInput(f);
  const valid = intentInput(f, 1, 'new_service_request');
  const changed = intentInput(f, 1, 'existing_job_follow_up');
  const record = input => intakeService(f, input).recordIntake();
  for (const input of [plain, { ...valid, readConfirmation: plain.readConfirmation },
    { ...valid, readIntake: plain.readIntake }, { ...valid, readConfirmation: changed.readConfirmation },
    ...[null, 'new', 'unknown ', 'NEW_SERVICE_REQUEST'].map(kind => intentInput(f, 1, kind))]) {
    await assert.rejects(record(input), evidenceHeld);
  }
  for (const invalid of [false, null, 'true', 1]) {
    const binding = { ...valid.binding, requestKindRequired: invalid };
    assert.throws(() => intakeService(f, { ...valid, binding }), evidenceHeld);
  }
  delete plain.binding.requestKindRequired;
  await assert.rejects(record(plain), evidenceHeld);
  assert.deepEqual(f.host.store.rows, before);
  await record(valid);
  await expire(f);
  const input = inventoryInput(f, [1]);
  delete input.binding.requestKindRequired;
  await assert.rejects(inventory(f, input), evidenceHeld);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('signed request kind disputes retain one owner even for equal outcomes', async () => {
  const f = setup({ approvedZip: true, requestKindRequired: true });
  await f.connected();
  const kinds = ['new_service_request', 'existing_job_follow_up'];
  const record = kind => intakeService(f, intentInput(f, 1, kind, { zip: '66212' })).recordIntake();
  const results = await Promise.allSettled(kinds.map(record));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, evidenceHeld.code);
  assert.equal(requestOwners(f).length, 1);
  assert.equal(intakeReceipts(f).length, 1);
  assert.equal(f.calls[0].OUTCOME, 'out_of_area');
  const winner = kinds[results.findIndex(result => result.status === 'fulfilled')];
  assert.equal(JSON.parse(f.calls[0].CANONICAL_CALL_JSON).requestKind, winner);
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(record(kinds.find(kind => kind !== winner)), evidenceHeld);
  assert.equal((await record(winner)).duplicate, true);
  assert.deepEqual(f.host.store.rows, before);
  assert.equal(disputes(f).length, 1);
  await expire(f);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
});

test('signed intake never turns an unconfirmed ZIP into a qualified opportunity', async () => {
  const f = setup();
  await f.connected();
  f.clock.value += 1000;
  await intakeService(f).recordIntake();
  assert.equal(f.calls[0].OUTCOME, 'unresolved');
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('a sealed pre-callback intake remains replayable without backfilling an unobserved field', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await intakeService(f).recordIntake();
  // Recreate the previous receipt shape using only this fixture's synthetic key.
  const [receipt] = intakeReceipts(f);
  const data = JSON.parse(receipt.EVENT_DATA_JSON);
  const call = JSON.parse(f.calls[0].CANONICAL_CALL_JSON);
  delete data.callbackRequested;
  delete call.callbackRequested;
  receipt.EVENT_DATA_JSON = canonicalJson(data);
  receipt.PAYLOAD_FINGERPRINT = keyedDigest(f.host.config.eventSecret, purpose + '/evidence', [receipt.EVENT_DATA_JSON]);
  call.intakeEvidenceDigest = receipt.PAYLOAD_FINGERPRINT;
  f.calls[0].CANONICAL_CALL_JSON = JSON.stringify(call);
  const before = structuredClone(f.host.store.rows);
  assert.equal((await intakeService(f).recordIntake()).duplicate, true);
  assert.deepEqual(f.host.store.rows, before);
  await expire(f);
  f.clock.value += 1000;
  const input = inventoryInput(f, [1]);
  const proof = await inventory(f, input);
  const prepared = await preparation(f, input, proof.inventoryDigest).prepareReportSources();
  const batch = syntheticSync(f);
  assert.equal(await batch.sync(prepared.candidates), 'Idle');
  const reads = await analyticsFixture(f, batch.tables);
  assert.equal(reads.data.call[0].OFFICE_FOLLOW_UP_REQUIRED, true);
  const settled = await settledSources(f, input, batch.store, reads.read).reconcileSettledSources();
  assert.equal(settled.callbackRequests, null);
  await assert.rejects(finalPreparation(f, input, batch.store, reads.read, settled.settlementDigest).prepareFinalSources(),
    { code: 'TELNYX_EVIDENCE_HELD' });
});

test('signed intake rejects ZIP approval after admission even if it predates connection', async () => {
  const f = setup({ approvedZip: true, zipConfirmedAt: new Date(NOW - 4999).toISOString() });
  await f.connected();
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(intakeService(f).recordIntake(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.host.store.rows, before);
});

test('signed intake after expiry invalidates both earlier preparation and the prior Analytics call', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await expire(f);
  const input = inventoryInput(f, [1]);
  const old = await inventory(f, input);
  const prior = await analyticsFixture(f);
  await intakeService(f).recordIntake();
  const current = await inventory(f, input);
  assert.notEqual(current.inventoryDigest, old.inventoryDigest);
  assert.equal(current.connectedCalls, 1);
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  await assert.rejects(preparation(f, input, old.inventoryDigest).prepareReportSources(), held);
  await assert.rejects(reportSources(f, input, prior.read).reconcileReportSources(), held);
  const { read } = await analyticsFixture(f);
  assert.equal((await reportSources(f, input, read).reconcileReportSources()).inventoryDigest, current.inventoryDigest);
});

test('signed intake rejects premature, malformed, mismatched or replayed evidence without writes', async () => {
  const f = setup({ approvedZip: true });
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  await f.admit();
  await assert.rejects(intakeService(f).recordIntake(), held);
  await f.run();
  f.clock.value += 1000;
  const before = structuredClone(f.host.store.rows);
  const candidate = intakeInput(f);
  assert.equal(createRuntimeService(f.host).recordIntake, undefined);
  assert.deepEqual(Object.keys(intakeService(f)), ['recordIntake']);
  assert.throws(() => intakeService(f, { ...candidate, readConfirmation: candidate.readIntake }), held);
  assert.throws(() => intakeService(f, { ...candidate, readIntake: undefined }), held);
  assert.throws(() => intakeService(f, { ...inventoryInput(f, [1]), readIntake: candidate.readIntake }), held);
  await assert.rejects(intakeService(f).recordIntake({ outcome: 'potential_job' }), held);
  const foreign = id('foreign');
  for (const intake of [
    { status: 'partial' }, { transcript: 'unexpected' }, { zip: 'invalid' }, { urgency: 'unknown' },
    { addressKind: 'po_box' }, { service: ' water heaters' },
    { customerType: 'unknown' }, { requestedAction: 'dispatch' }, { capturedAt: NOW - 4000 },
    { capturedAt: NOW - 1000 }, { admissionSeal: foreign }, { terminalDigest: foreign },
    { conversationRef: foreign }, { challenge: foreign }, { observedAt: f.clock.value - 1 },
  ]) await assert.rejects(intakeService(f, intakeInput(f, 1, { intake })).recordIntake(), held);
  for (const confirmation of [
    { status: 'unconfirmed' }, { callbackRef: foreign }, { requestRef: foreign },
    { scope: foreign }, { admissionDigest: foreign }, { confirmedAt: NOW - 5000 }, { observedAt: f.clock.value + 1 },
  ]) await assert.rejects(intakeService(f, intakeInput(f, 1, { confirmation })).recordIntake(), held);
  for (const shared of [
    { confirmedAt: NOW - 5000 }, { callbackRef: 'invalid' }, { requestRef: id('callback-1') },
    { conversationRef: foreign }, { admissionSeal: foreign }, { terminalDigest: foreign },
  ]) await assert.rejects(intakeService(f, intakeInput(f, 1, { intake: shared, confirmation: shared })).recordIntake(), held);
  for (const override of [
    { readIntake: async () => [] },
    { readConfirmation: async (...args) => signed('confirmation', (await candidate.readConfirmation(...args))[0].facts, terminal) },
    { readIntake: async (...args) => signed('intake', (await candidate.readIntake(...args))[0].facts, admission) },
  ]) await assert.rejects(intakeService(f, { ...candidate, ...override }).recordIntake(), held);
  assert.deepEqual(f.host.store.rows, before);
  const capture = {};
  await intakeService(f, intakeInput(f, 1, { capture })).recordIntake();
  assert.equal(capture.intake[0].facts.challenge, capture.confirmation[0].facts.challenge);
  const settled = structuredClone(f.host.store.rows);
  await assert.rejects(intakeService(f, { ...candidate, readIntake: async () => capture.intake,
    readConfirmation: async () => capture.confirmation }).recordIntake(), held);
  assert.deepEqual(f.host.store.rows, settled);
  await assert.rejects(intakeService(f, intakeInput(f, 1, { intake: { urgency: 'urgent' } })).recordIntake(), held);
  assert.equal(disputes(f).length, 1);
});

test('signed intake cannot attribute one request to two distinct connected calls', async () => {
  const f = setup({ approvedZip: true });
  await f.connected(1);
  await f.connected(2);
  f.clock.value += 1000;
  await intakeService(f).recordIntake();
  const before = structuredClone(f.host.store.rows);
  const shared = { requestRef: id('request-1') };
  await assert.rejects(intakeService(f, intakeInput(f, 2, { intake: shared, confirmation: shared })).recordIntake(),
    { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.host.store.rows, before);
  assert.equal(f.deployment.HANDLED_COUNT, 2);
  assert.equal(f.calls[1].OUTCOME, 'unresolved');
  assert.equal(intakeReceipts(f).length, 1);
  await expire(f);
  const input = inventoryInput(f, [1, 2]);
  assert.equal((await inventory(f, input)).connectedCalls, 2);
});

test('signed intake keeps both counted admissions when two workers race for one request', async () => {
  const f = setup({ approvedZip: true });
  await f.connected(1);
  await f.connected(2);
  const counted = structuredClone(f.deployment);
  const shared = { requestRef: id('one-request') };
  const record = index => intakeService(f, intakeInput(f, index, { intake: shared, confirmation: shared })).recordIntake();
  const results = await Promise.allSettled([1, 2].map(record));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  const loser = 1 - winner;
  assert.deepEqual(results[winner].value, { status: 'IntakeVerifiedReportHeld', duplicate: false });
  assert.equal(results[loser].reason.code, 'TELNYX_EVIDENCE_HELD');
  assert.equal(f.calls[winner].OUTCOME, 'potential_job');
  assert.equal(f.calls[loser].OUTCOME, 'unresolved');
  for (const rows of [requestOwners(f), intakeReceipts(f)]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].CALL_KEY, f.calls[winner].CALL_KEY);
  }
  assert.deepEqual(f.deployment, counted);
  const before = structuredClone(f.host.store.rows);
  f.clock.value += 1000;
  assert.deepEqual(await record(winner + 1), { status: 'IntakeVerifiedReportHeld', duplicate: true });
  await assert.rejects(record(loser + 1), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.host.store.rows, before);
  await expire(f);
  assert.equal((await inventory(f, inventoryInput(f, [1, 2]))).connectedCalls, 2);
});

test('signed intake reconciles a lost request claim response before recording the result', async () => {
  for (const changed of [false, true]) {
    const f = setup({ approvedZip: true });
    await f.connected();
    const insert = f.host.store.insertUnique.bind(f.host.store);
    const attempts = [];
    f.host.store.insertUnique = async (...args) => {
      const kind = args[2].RECEIPT_KIND;
      attempts.push(kind);
      const result = await insert(...args);
      if (kind === 'telnyx_request') {
        if (changed) requestOwners(f)[0].CALL_KEY = 'call_' + id('foreign');
        throw new Error('lost request confirmation');
      }
      return result;
    };
    if (changed) {
      await assert.rejects(intakeService(f).recordIntake(), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.deepEqual(attempts, ['telnyx_request']);
      assert.equal(f.calls[0].CALL_VERSION, 2);
    } else {
      assert.equal((await intakeService(f).recordIntake()).status, 'IntakeVerifiedReportHeld');
      assert.deepEqual(attempts, ['telnyx_request', 'telnyx_intake']);
      assert.equal(requestOwners(f)[0].CALL_KEY, f.calls[0].CALL_KEY);
      assert.equal(f.calls[0].CALL_VERSION, 3);
    }
    assert.equal(f.deployment.HANDLED_COUNT, 1);
  }
});

test('signed intake never reconstructs missing, replaced or swapped request owners on inventory or replay', async () => {
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  for (const change of ['missing', 'replaced', 'swapped']) {
    const f = setup({ approvedZip: true });
    for (const index of [1, 2]) {
      await f.connected(index);
      await intakeService(f, intakeInput(f, index)).recordIntake();
    }
    await expire(f);
    const input = inventoryInput(f, [1, 2]);
    assert.equal((await inventory(f, input)).connectedCalls, 2);
    const [first, second] = requestOwners(f);
    if (change === 'missing') f.receipts.splice(f.receipts.indexOf(first), 1);
    else if (change === 'replaced') first.ROWID = '999';
    else [first.EVENT_KEY, second.EVENT_KEY] = [second.EVENT_KEY, first.EVENT_KEY];
    const before = structuredClone(f.host.store.rows);
    await assert.rejects(inventory(f, input), held);
    await assert.rejects(intakeService(f).recordIntake(), held);
    assert.deepEqual(f.host.store.rows, before);
  }
});

test('two independently confirmed request identities on one call require reconciliation, never a guessed winner', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const both = Promise.withResolvers();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].RECEIPT_KIND === 'telnyx_request') {
      if (requestOwners(f).length === 2) both.resolve();
      await both.promise;
    }
    return result;
  };
  const record = index => {
    const shared = { requestRef: id('conflicting-request-' + index) };
    return intakeService(f, intakeInput(f, 1, { intake: shared, confirmation: shared })).recordIntake();
  };
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  await Promise.all([assert.rejects(record(1), held), assert.rejects(record(2), held)]);
  assert.equal(requestOwners(f).length, 2);
  assert.equal(intakeReceipts(f).length, 0);
  assert.equal(f.calls[0].CALL_VERSION, 2);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  await expire(f);
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(record(1), held);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), held);
  assert.deepEqual(f.host.store.rows, before);
});

test('a reservation surviving a failure before intake can only resume the exact signed evidence', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_intake') throw new Error('interrupted before receipt');
    return insert(...args);
  };
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  await assert.rejects(intakeService(f).recordIntake(), held);
  const [owner] = structuredClone(requestOwners(f));
  assert.ok(owner);
  assert.equal(intakeReceipts(f).length, 0);
  f.host.store.insertUnique = insert;
  f.clock.value += 1000;
  await assert.rejects(intakeService(f, intakeInput(f, 1, { intake: { urgency: 'urgent' } })).recordIntake(), held);
  await intakeService(f).recordIntake();
  assert.deepEqual(requestOwners(f), [owner]);
  assert.equal(f.calls[0].CALL_VERSION, 3);
  assert.equal(f.calls[0].OUTCOME, 'potential_job');
});

test('signed intake allows only one of two competing classifications for the same call', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const results = await Promise.allSettled(['routine', 'urgent'].map(urgency =>
    intakeService(f, intakeInput(f, 1, { intake: { urgency } })).recordIntake()));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'TELNYX_EVIDENCE_HELD');
  assert.equal(intakeReceipts(f).length, 1);
  assert.equal(f.calls[0].OUTCOME, results[0].status === 'fulfilled' ? 'potential_job' : 'urgent_potential_job');
  await expire(f);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
});

test('terminal readback accepts a verified intake that wins during first settlement or late redelivery', async () => {
  for (const duplicate of [false, true]) {
    const f = setup({ approvedZip: true });
    const store = f.host.store;
    let intake;
    async function promote() {
      f.clock.value += 1000;
      intake = await intakeService(f).recordIntake();
    }
    if (duplicate) {
      await f.connected();
      await expire(f);
      // A late analysis finishes after the duplicate's first version-2 read.
      const read = store.unique.bind(store);
      store.unique = async (...args) => {
        const row = await read(...args);
        if (args[0] === f.host.config.tables.CANONICAL_CALL_TABLE && row?.CALL_VERSION === 2) {
          store.unique = read;
          await promote();
        }
        return row;
      };
    } else {
      await f.admit();
      // The terminal completes before its worker observes the final call row.
      const mutate = store.mutate.bind(store);
      store.mutate = async (...args) => {
        const row = await mutate(...args);
        if (row.RECEIPT_KIND === 'telnyx_terminal' && row.STATUS === 'Completed') {
          store.mutate = mutate;
          await promote();
        }
        return row;
      };
    }
    const status = 'IntakeVerifiedReportHeld';
    assert.deepEqual(await f.run(), { status, duplicate });
    assert.deepEqual(intake, { status, duplicate: false });
    assert.equal(f.calls[0].CALL_VERSION, 3);
    assert.equal(f.deployment.HANDLED_COUNT, 1);
    assert.equal(requestOwners(f).length, 1);
    assert.equal(intakeReceipts(f).length, 1);
    assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
    const settled = structuredClone(store.rows);
    assert.deepEqual(await f.run(), { status, duplicate: true });
    assert.deepEqual(store.rows, settled);
    if (!duplicate) await expire(f);
    assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
  }
});

test('a completed terminal cannot acknowledge a malformed counted call before intake', async () => {
  for (const damage of [
    (call) => { call.CALL_VERSION = 1; },
    (call, receipt) => { call.UPDATED_AT = receipt.RECEIVED_AT; },
    (call, receipt) => { receipt.PROCESSED_AT = call.STARTED_AT; },
    (call, receipt) => { receipt.LEASE_EXPIRES_AT = receipt.PROCESSED_AT; },
  ]) {
    const f = setup();
    await f.connected();
    damage(f.calls[0], f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_terminal'));
    const before = structuredClone(f.host.store.rows);
    await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.host.store.rows, before);
  }
});

test('two identical late intake workers report only one new receipt in the same tick', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  await expire(f);
  const deployment = structuredClone(f.deployment);
  const results = await Promise.all([intakeService(f).recordIntake(), intakeService(f).recordIntake()]);
  assert.ok(results.every(result => result.status === 'IntakeVerifiedReportHeld'));
  assert.deepEqual(results.map(result => result.duplicate).sort(), [false, true]);
  assert.equal(intakeReceipts(f).length, 1);
  assert.equal(requestOwners(f).length, 1);
  assert.equal(f.calls[0].CALL_VERSION, 3);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  assert.deepEqual(f.deployment, deployment);
  assert.equal((await inventory(f, inventoryInput(f, [1]))).connectedCalls, 1);
});

test('a mismatched intake insert acknowledgment cannot claim or promote another receipt', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].RECEIPT_KIND === 'telnyx_intake') result.row.ROWID = '999';
    return result;
  };
  await assert.rejects(intakeService(f).recordIntake(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.calls[0].CALL_VERSION, 2);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  const receipt = structuredClone(intakeReceipts(f));
  assert.equal(receipt.length, 1);
  assert.deepEqual(await intakeService(f).recordIntake(), { status: 'IntakeVerifiedReportHeld', duplicate: true });
  assert.deepEqual(intakeReceipts(f), receipt);
  assert.equal(f.calls[0].CALL_VERSION, 3);
});

test('signed intake survives lost receipt acknowledgment and duplicate terminal delivery without a second count', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  f.clock.value += 1000;
  const insert = f.host.store.insertUnique.bind(f.host.store);
  let lost = false;
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (!lost && args[2].RECEIPT_KIND === 'telnyx_intake') {
      lost = true;
      throw new Error('lost confirmation');
    }
    return result;
  };
  assert.deepEqual(await intakeService(f).recordIntake(), { status: 'IntakeVerifiedReportHeld', duplicate: true });
  assert.equal(lost, true);
  const settled = structuredClone(f.host.store.rows);
  f.clock.value += 1000;
  const duplicate = { status: 'IntakeVerifiedReportHeld', duplicate: true };
  assert.deepEqual(await intakeService(f).recordIntake(), duplicate);
  assert.deepEqual(await f.run(), duplicate);
  assert.deepEqual(f.host.store.rows, settled);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(intakeReceipts(f).length, 1);
});

test('signed intake resumes only the committed projection after an interrupted call update', async () => {
  const f = setup({ approvedZip: true });
  await f.connected();
  const held = { code: 'TELNYX_EVIDENCE_HELD' };
  const mutate = f.host.store.mutate.bind(f.host.store);
  let attempts = 0;
  f.host.store.mutate = async (...args) => {
    if (args[3] !== 'CALL_VERSION') return mutate(...args);
    if (++attempts === 1) throw new Error('interrupted before update');
    await mutate(...args);
    throw new Error('lost update response');
  };
  await assert.rejects(intakeService(f).recordIntake(), held);
  const [owner] = structuredClone(intakeReceipts(f));
  assert.ok(owner);
  assert.equal(f.calls[0].CALL_VERSION, 2);
  await expire(f);
  const input = inventoryInput(f, [1]);
  await assert.rejects(inventory(f, input), held);
  await assert.rejects(intakeService(f, intakeInput(f, 1, { intake: { urgency: 'urgent' } })).recordIntake(), held);
  assert.equal(attempts, 1);
  assert.equal((await intakeService(f).recordIntake()).status, 'IntakeVerifiedReportHeld');
  assert.equal(attempts, 2);
  assert.deepEqual(intakeReceipts(f), [owner]);
  assert.equal(f.calls[0].CALL_VERSION, 3);
  assert.equal(f.calls[0].OUTCOME, 'potential_job');
  await assert.rejects(inventory(f, input), evidenceHeld);
});

test('signed intake requires the sealed receipt and analyzed call together at inventory readback', async () => {
  for (const alter of [
    (f, receipt) => f.receipts.splice(f.receipts.indexOf(receipt), 1),
    (f, receipt) => { receipt.PAYLOAD_FINGERPRINT = id('other'); },
    (f, receipt) => { receipt.EVENT_DATA_JSON = '{}'; },
    (f, receipt) => { f.receipts.push({ ...receipt, ROWID: '999' }); },
    (f, receipt, initial) => { f.calls[0] = initial; },
    f => { f.calls[0].CANONICAL_CALL_JSON = f.calls[0].CANONICAL_CALL_JSON.replace('routine', 'urgent'); },
  ]) {
    const f = setup({ approvedZip: true });
    await f.connected();
    const initial = structuredClone(f.calls[0]);
    f.clock.value += 1000;
    await intakeService(f).recordIntake();
    await expire(f);
    alter(f, intakeReceipts(f)[0], initial);
    const before = structuredClone(f.host.store.rows);
    await assert.rejects(inventory(f, inventoryInput(f, [1])), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.host.store.rows, before);
  }
});

function stopFixture({ approvedZip = false, actualStartAt, requestKindRequired = false, connectionFenceRequired = false } = {}) {
  const operator = generateKeyPairSync('ed25519');
  const observer = generateKeyPairSync('ed25519');
  const originalRoute = id('original after-hours handling');
  const f = setup({ approvedZip, originalRoute, actualStartAt, requestKindRequired, connectionFenceRequired,
    operatorKey: operator.publicKey, observerKey: observer.publicKey });
  const { binding, admissionKey, terminalKey } = f.candidate();
  const readStop = async (reference, changes = {}) => signed('operator_stop',
    { ...reference, action: 'stop_admissions', observedAt: f.clock.value, ...changes }, operator);
  const readRestoration = async (reference, changes = {}) => signed('restoration',
    { ...reference, originalRoute, forwarding: 'inactive', observedAt: f.clock.value, ...changes }, observer);
  const control = (overrides = {}) => createRuntimeService({ ...f.host, telnyxTerminal: {
    binding, admissionKey, terminalKey, operatorKey: operator.publicKey, observerKey: observer.publicKey,
    originalRoute, readStop: ref => readStop(ref), readRestoration: ref => readRestoration(ref), ...overrides,
  } });
  const restoration = {
    operatorKey: operator.publicKey, observerKey: observer.publicKey, originalRoute,
    readRestoration: ref => readRestoration(ref),
  };
  const automatic = (journal = inventoryInput(f), options = {}) => createRuntimeService({
    ...f.host, telnyxTerminal: { ...journal, automaticRestoration: { ...restoration, ...options } },
  });
  const cutoffInput = { binding, admissionKey, terminalKey,
    automaticCutoff: { operatorKey: operator.publicKey, observerKey: observer.publicKey, originalRoute } };
  const cutoff = (changes = {}) => createRuntimeService({ ...f.host, telnyxTerminal: { ...cutoffInput, ...changes } });
  return { f, control, readStop, readRestoration, automatic, restoration, cutoff, cutoffInput };
}

// Synthetic reader outputs only. This uses a different scope, key space and
// receipts from the signed carrier fixture. It defines no Twilio wire format.
function syntheticDirectPilot(binding = null) {
  const { store, clock, config } = runtimeFixture();
  const table = config.tables.EVENT_RECEIPT_TABLE;
  const scope = binding ? assistedPilotScope(binding) : id('synthetic Twilio and Live pilot');
  const prefix = binding ? 'assisted_v3_' : 'fixture_';
  const iso = at => new Date(at).toISOString();
  const deployment = binding ? { deploymentId: binding.deploymentId, row: { ROWID: '1' },
    activation: structuredClone(binding), coverageMode: binding.coverageMode, actualStartAt: iso(binding.startedAt),
    expiresAt: iso(binding.startedAt + 168 * 3600000), callLimit: 25, countedCallKeys: [], stoppedAt: null }
    : { deploymentId: 'synthetic_direct', row: { ROWID: '1' }, activation: { scope },
    coverageMode: 'AfterHoursOnly', actualStartAt: iso(NOW), expiresAt: iso(NOW + 60000),
    callLimit: 25, countedCallKeys: [], stoppedAt: null };
  const seal = (kind, ...parts) => keyedDigest(config.eventSecret, 'synthetic/' + kind, [scope, ...parts]);
  const find = key => store.unique(table, 'EVENT_KEY', key);
  const receipt = (entry, kind, key, data, at) => ({
    EVENT_KEY: key, RECEIPT_KIND: prefix + kind, DEPLOYMENT_ID: deployment.deploymentId,
    CALL_KEY: entry.callKey, CORRELATION_ID: entry.correlationId, STATUS: 'Completed',
    EVENT_DATA_JSON: canonicalJson(data), PAYLOAD_FINGERPRINT: seal('evidence', canonicalJson(data)),
    RECEIVED_AT: at, PROCESSED_AT: at,
  });
  const options = { scope, store, table, kind: prefix + 'connection',
    admissionKind: prefix + 'admission', limit: 100, now: () => clock.value, keyFor: seal, seal, receipt, find,
    findTerminal: ({ admission }) => find(seal('terminal', admission.admissionRef)),
    immutable: ({ ROWID, ...row }, expected) => assert.deepEqual(row, expected) };
  const open = () => binding ? createAssistedPilotConnections(options, binding) : createPilotConnections(options);

  async function admit(i) {
    const parent = seal('parent', i), child = seal('child', i), session = seal('live', i);
    const admission = { scope, admissionRef: seal('prior', i), sessionRef: seal('pair', parent, session),
      legRef: child, consentRef: seal('consent', i) };
    const entry = { admission, admissionDigest: binding ? assistedAdmissionDigest(binding, admission) : id(canonicalJson(admission)),
      callKey: 'call_' + parent, correlationId: seal('correlation', i) };
    const at = iso(clock.value);
    const data = binding ? assistedReservation(entry, at, clock.value + 5000)
      : { scope, admissionDigest: entry.admissionDigest, committedAt: at };
    const prior = receipt(entry, 'admission', admission.admissionRef, data, at);
    const { row } = await store.insertUnique(table, 'EVENT_KEY', prior, ['PAYLOAD_FINGERPRINT']);
    const proof = owner => ({ committedAt: Date.parse(owner.PROCESSED_AT),
      admissionSeal: seal('committed', owner.ROWID, owner.PAYLOAD_FINGERPRINT) });
    const original = async () => {
      const owner = await find(prior.EVENT_KEY);
      assert.deepEqual(owner, row);
      return proof(owner);
    };
    const media = { parent, child, session, connectedAt: ++clock.value };
    const observeConnection = async () => ({ scope, admissionRef: admission.admissionRef,
      admissionDigest: entry.admissionDigest, admissionSeal: proof(row).admissionSeal, status: 'connected',
      sessionRef: seal('pair', media.parent, media.session), legRef: media.child, conversationRef: media.session,
      connectedAt: media.connectedAt, observedAt: clock.value });
    const readers = { approvedDeployment: async () => structuredClone(deployment), original,
      observeConnection, readHold: async () => null, maxAgeMs: 5000 };
    return { entry, media, readers, confirm: (changes = {}) => open().confirm(entry, { ...readers, ...changes }) };
  }
  return { open, admit, deployment, clock, store, options };
}

function assistedBinding(coverageMode = 'AlwaysOn') {
  return { version: 'assisted_callback_test_v3', source: 'synthetic',
    scope: { companyId: 'example', locationId: 'shop', environment: 'development', profile: 'free_test' },
    journeyRef: id('journey'), dealRef: id('deal'), mainRef: id('main'), deploymentId: 'assisted_demo',
    routeRef: id('reviewed-' + coverageMode), activationRef: id('active-' + coverageMode),
    coverageMode, startedAt: NOW };
}

test('a witnessed late pickup counts but cannot confirm handling or close the assisted test', async () => {
  const f = syntheticDirectPilot(assistedBinding());
  const call = await f.admit(1);
  f.clock.value = call.media.connectedAt = NOW + 5000;
  assert.equal(await call.confirm(), null);
  assert.equal(await call.confirm(), null);
  const ledger = await f.open().read(f.deployment);
  assert.equal(ledger.connected, 1);
  assert.equal(ledger.rows.length, 1);
  f.clock.value++;
  f.deployment.stoppedAt = new Date(f.clock.value).toISOString();
  await assert.rejects(f.open().read(f.deployment, undefined, f.clock.value), { code: 'PILOT_CONNECTION_HELD' });
});

test('five separate assisted schedules require their own activation and original connection owner', async () => {
  for (const mode of ['AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours']) {
    const binding = assistedBinding(mode);
    const f = syntheticDirectPilot(binding);
    const call = await f.admit(1);
    assert.ok(await call.confirm(), mode);
    assert.ok(await call.confirm());
    assert.equal((await f.open().read(f.deployment)).connected, 1);
    const revised = { ...binding, routeRef: id('new priority'), activationRef: id('new activation') };
    const changed = createAssistedPilotConnections(f.options, revised);
    assert.equal((await changed.read({ ...f.deployment, activation: revised })).connected, 1);
    assert.equal(await changed.confirm(call.entry, call.readers), null);
    const forged = { ...call.entry, admissionDigest: assistedAdmissionDigest(revised, call.entry.admission) };
    await assert.rejects(changed.confirm(forged, { ...call.readers,
      approvedDeployment: async () => ({ ...f.deployment, activation: revised }),
      observeConnection: async () => ({ ...await call.readers.observeConnection(), admissionDigest: forged.admissionDigest }),
    }), { code: 'PILOT_CONNECTION_HELD' });
  }
});

test('a legacy scope, owner swap or altered window cannot qualify as a new assisted pilot', async () => {
  const binding = assistedBinding();
  const f = syntheticDirectPilot(binding);
  const call = await f.admit(1);
  const held = { code: 'PILOT_CONNECTION_HELD' };
  for (const patch of [{ version: 'previous' }, { source: 'provider' }, { coverageMode: 'Other' },
    { scope: { ...binding.scope, environment: 'production' } }, { scope: { ...binding.scope, profile: 'launch_v1' } },
    { scope: { ...binding.scope, companyId: 'another' } }, { scope: { ...binding.scope, locationId: 'another' } },
    { journeyRef: id('other') }, { dealRef: id('other') }, { mainRef: id('other') },
    { deploymentId: 'replacement' }, { startedAt: NOW + 1 }, { production: false }]) {
    assert.throws(() => createAssistedPilotConnections(f.options, { ...binding, ...patch }), held);
  }
  assert.throws(() => createAssistedPilotConnections(syntheticDirectPilot().options, binding), held);
  assert.throws(() => createPilotConnections(f.options), held);
  const ledger = f.open();
  for (const patch of [{ callLimit: 26 }, { coverageMode: 'AfterHoursOnly' }, { deploymentId: 'other' },
    { actualStartAt: new Date(NOW - 1).toISOString() }, { expiresAt: new Date(NOW + 60000).toISOString() },
    { activation: { ...binding, activationRef: id('other') } }, { activation: { ...binding, routeRef: id('other') } }]) {
    const replaced = { ...f.deployment, ...patch };
    await assert.rejects(ledger.read(replaced), held);
    for (const when of [1, 2]) {
      let reads = 0;
      assert.equal(await call.confirm({ approvedDeployment: async () => ++reads === when ? replaced : f.deployment }), null);
    }
  }
  await assert.rejects(ledger.read(f.deployment, []), held);
  assert.equal((await ledger.read(f.deployment)).connected, 0);
  const legacy = syntheticDirectPilot();
  legacy.deployment.coverageMode = 'AlwaysOn';
  assert.equal(await (await legacy.admit(1)).confirm(), null);
});

test('a change to the approved admission or a missing committed owner cannot create a connection', async () => {
  const f = syntheticDirectPilot(assistedBinding());
  const call = await f.admit(1);
  const original = call.entry.admission;
  call.entry.admission = { ...original, consentRef: id('other') };
  assert.equal(await call.confirm(), null);
  call.entry.admission = original;
  const proof = await call.readers.original();
  f.store.rows.set(f.options.table, []);
  await assert.rejects(call.confirm({ original: async () => proof }), { code: 'PILOT_CONNECTION_HELD' });
  await assert.rejects(f.open().disconnect(call.entry, proof, { connectedAt: null, conversationRef: null }, []),
    { code: 'PILOT_CONNECTION_HELD' });
  assert.equal((await f.open().read(f.deployment)).rows.length, 0);
});

test('assisted connections retain the first durable cutoff and only accept earlier in-flight media', async () => {
  const f = syntheticDirectPilot(assistedBinding('NoAnswerOverflowOnly'));
  for (let i = 1; i <= 24; i++) assert.ok(await (await f.admit(i)).confirm());
  const last = await f.admit(25), inFlight = await f.admit(26), late = await f.admit(27);
  const cutoff = ++f.clock.value;
  assert.ok(await last.confirm());
  f.clock.value++;
  assert.ok(await inFlight.confirm());
  late.media.connectedAt = f.clock.value;
  assert.equal(await late.confirm(), null);
  assert.ok(await last.confirm());
  const after = await f.open().read(f.deployment);
  assert.equal(after.connected, 26);
  assert.equal(after.reachedAt, cutoff);
  assert.equal(after.lateStart, false);
  assert.deepEqual(f.deployment.countedCallKeys, []);
});

test('a manual Stop tie and the exact original seven-day instant both bar assisted media', async () => {
  const f = syntheticDirectPilot(assistedBinding('CustomHours'));
  const call = await f.admit(1);
  const stopped = { RECEIVED_AT: new Date(call.media.connectedAt).toISOString() };
  assert.equal(await call.confirm({ readHold: async () => stopped }), null);
  f.clock.value = call.media.connectedAt = Date.parse(f.deployment.expiresAt);
  assert.equal(await call.confirm(), null);
  assert.equal((await f.open().read(f.deployment)).connected, 0);
});

test('pilot connection checks the synthetic Twilio parent, child, Live session and original approval', async () => {
  const { admit, open, deployment, clock } = syntheticDirectPilot();
  const { entry, confirm, media, readers } = await admit(1);
  for (const field of ['parent', 'child', 'session']) {
    const prior = media[field];
    media[field] = id('other');
    assert.equal(await confirm(), null);
    media[field] = prior;
  }
  const witness = await readers.observeConnection();
  await assert.rejects(open().disconnect(entry, await readers.original(), witness, []), { code: 'PILOT_CONNECTION_HELD' });
  // A slow permission read must not make a future observation look timely.
  assert.equal(await confirm({ observeConnection: async () => ({ ...witness, observedAt: clock.value + 1 }),
    readHold: async () => { clock.value++; return null; } }), null);
  const start = deployment.actualStartAt;
  deployment.actualStartAt = new Date(media.connectedAt + 1).toISOString();
  assert.equal(await confirm(), null);
  deployment.actualStartAt = start;
  for (const change of [{ status: 'offered' }, { admissionSeal: id('different') },
    { admissionDigest: id('other') }, { admissionRef: id('other') }, { observedAt: clock.value - 1 }]) {
    assert.equal(await confirm({ observeConnection: async () => ({ ...witness, ...change }) }), null);
  }
  let approved = true;
  assert.equal(await confirm({ original: async () => approved ? readers.original() : { admissionSeal: id('revoked') },
    observeConnection: async () => { approved = false; return witness; } }), null);
  assert.equal(await confirm({ observeConnection: async () => {
    deployment.activation = { scope: id('replacement') };
    return witness;
  } }), null);
  deployment.activation = { scope: witness.scope };
  assert.equal(await confirm({ readHold: async () => ({ RECEIVED_AT: new Date(clock.value).toISOString() }) }), null);
  assert.equal(await confirm({ readHold: async () => { clock.value += readers.maxAgeMs + 1; return null; } }), null);
  assert.equal((await open().read(deployment)).rows.length, 0);
  assert.ok(await confirm());
  assert.equal((await open().read(deployment)).connected, 1);
});

test('pilot connection refuses stale media after a slow final owner lookup', async () => {
  const { admit, open, deployment, clock, store } = syntheticDirectPilot();
  const { confirm, readers } = await admit(1);
  const unique = store.unique.bind(store);
  let delayed = false;
  store.unique = async (...args) => {
    const row = await unique(...args);
    if (delayed && row === null) {
      delayed = false;
      clock.value++;
    }
    return row;
  };
  const readHold = async () => { clock.value += readers.maxAgeMs; return null; };
  assert.equal(await confirm({ readHold: () => { delayed = true; return readHold(); } }), null);
  assert.equal(delayed, false);
  assert.equal((await open().read(deployment)).rows.length, 0);
  assert.ok(await confirm({ readHold }));
  assert.equal((await open().read(deployment)).connected, 1);
});

test('pilot connection keeps the synthetic Twilio 25th durable observation through lost reply and restart', async () => {
  const { admit, open, deployment, clock, store } = syntheticDirectPilot();
  for (let i = 1; i <= 24; i++) {
    const call = await admit(i);
    assert.ok(await call.confirm());
  }
  const last = await admit(25);
  const pending = await admit(26);
  const before = await open().read(deployment);
  assert.equal(before.connected, 24);
  assert.equal(before.reachedAt, null);
  const insert = store.insertUnique.bind(store);
  let writes = 0;
  store.insertUnique = async (...args) => {
    await insert(...args);
    writes++;
    throw new Error('lost reply');
  };
  const recordedAt = ++clock.value;
  assert.ok(await last.confirm());
  clock.value++;
  assert.ok(await last.confirm());
  pending.media.connectedAt = clock.value;
  assert.equal(await pending.confirm(), null);
  const ledger = await open().read(deployment);
  assert.equal(writes, 1);
  assert.equal(ledger.connected, 25);
  assert.equal(ledger.reachedAt, recordedAt);
  assert.deepEqual(deployment.countedCallKeys, []);
});

function pilotFixture() {
  const fixture = stopFixture({ approvedZip: true, requestKindRequired: true, connectionFenceRequired: true });
  const { f } = fixture;
  function input(index = 1, changes = {}, signer = terminal) {
    const { readTerminal, ...candidate } = f.admissionCandidate(index);
    const readConnection = async reference => {
      const [{ facts }] = await readTerminal();
      const { admissionDigest, admissionSeal, sessionRef, legRef, conversationRef, connectedAt } = facts;
      return signed('connection', { ...reference, admissionDigest, admissionSeal, sessionRef, legRef,
        conversationRef, connectedAt, status: 'connected', observedAt: f.clock.value, ...changes }, signer);
    };
    return { ...candidate, readConnection, includeManualRestoration: true };
  }
  const connect = (...args) => createRuntimeService({ ...f.host, telnyxTerminal: input(...args) }).recordConnection();
  return { ...fixture, input, connect };
}

test('pilot connection requires the signed activation, sealed original admission and independent live evidence', async () => {
  const { f, input, connect } = pilotFixture();
  await assert.rejects(connect(), evidenceHeld);
  await f.admit();
  f.clock.value += 1000;
  const request = input();
  const service = createRuntimeService({ ...f.host, telnyxTerminal: request });
  assert.deepEqual(Object.keys(service), ['recordConnection']);
  await assert.rejects(service.recordConnection({}), evidenceHeld);
  delete request.binding.connectionFenceRequired;
  assert.throws(() => createRuntimeService({ ...f.host, telnyxTerminal: request }), evidenceHeld);
  const downgraded = f.admissionCandidate(2);
  delete downgraded.binding.connectionFenceRequired;
  await assert.rejects(createRuntimeService({ ...f.host, telnyxTerminal: downgraded }).admit(), evidenceHeld);
  await assert.rejects(connect(1, {}, admission), evidenceHeld);
  for (const changes of [{ connectedAt: f.clock.value + 1 }, { connectedAt: f.clock.value - 1001 },
    { observedAt: f.clock.value - 1 }, { scope: id('foreign') }, { admissionSeal: id('foreign') },
    { legRef: id('another-leg') }, { status: 'ringing' }, { conversationRef: null }]) {
    await assert.rejects(connect(1, changes), evidenceHeld);
  }
  await assert.rejects(f.run(), { code: 'PILOT_CONNECTION_HELD' });
  assert.equal(f.receipts.length, 4);
  assert.deepEqual(await connect(), { status: 'ConnectionRecorded' });
  assert.deepEqual(await connect(), { status: 'ConnectionRecorded' });
  await assert.rejects(connect(1, { conversationRef: id('changed') }), { code: 'PILOT_CONNECTION_HELD' });
  await assert.rejects(f.run(1, { ended: disconnected }), { code: 'PILOT_CONNECTION_HELD' });
  assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  assert.equal((await f.run()).duplicate, false);
  assert.equal((await f.run()).duplicate, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_connection').length, 1);
});

test('pilot connection counts a signed no-request outcome once without creating a request', async () => {
  const { f, connect } = pilotFixture();
  await f.admit();
  f.clock.value += 1000;
  await connect();
  await f.run();
  const settle = () => intakeService(f, dispositionInput(f)).recordDisposition();
  assert.deepEqual(await settle(), { status: 'DispositionVerifiedReportHeld', duplicate: false });
  assert.equal((await settle()).duplicate, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(requestOwners(f).length, 0);
  assert.equal(JSON.parse(f.calls[0].CANONICAL_CALL_JSON).noRequest, true);
});

test('pilot connection preserves the first observed owner across a missing or replaced physical read', async () => {
  for (const action of ['connect', 'disconnect', 'settle']) {
    const { f, connect } = pilotFixture();
    const { store } = f.host;
    const disconnect = () => f.run(1, { ended: disconnected });
    const replay = { connect, disconnect, settle: f.run }[action];
    await f.admit();
    f.clock.value += 1000;
    if (action === 'disconnect') await disconnect();
    else await connect();
    const marker = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_connection');
    const unique = store.unique.bind(store);
    let writes = 0;
    const insert = store.insertUnique.bind(store);
    store.insertUnique = async (...args) => { writes++; return insert(...args); };
    for (const replacement of [null, { ...marker, ROWID: '999' }]) {
      let changed = false;
      store.unique = async (...args) => {
        if (!changed && args[2] === marker.EVENT_KEY) {
          changed = true;
          return replacement;
        }
        return unique(...args);
      };
      await assert.rejects(replay(), { code: 'PILOT_CONNECTION_HELD' });
      assert.equal(changed, true);
      assert.equal(writes, 0);
      assert.equal(f.deployment.HANDLED_COUNT, 0);
    }
  }
});

test('pilot connection never backfills a lost marker after a disconnected terminal', async () => {
  for (const positive of [true, false]) {
    const { f, connect } = pilotFixture();
    const disconnect = () => f.run(1, { ended: disconnected });
    await f.admit();
    await disconnect();
    const index = f.receipts.findIndex(row => row.RECEIPT_KIND === 'telnyx_connection');
    assert.ok(index >= 0);
    f.receipts.splice(index, 1);
    const original = structuredClone(f.receipts);
    f.clock.value++;
    await assert.rejects(positive ? connect() : disconnect(), { code: 'PILOT_CONNECTION_HELD' });
    assert.deepEqual(f.receipts, original);
    assert.equal(f.deployment.HANDLED_COUNT, 0);
  }
});

test('pilot connection cannot supersede a disconnected terminal, Stop or expiry', async () => {
  const { f, connect, control } = pilotFixture();
  await f.admit(1);
  await f.run(1, { ended: disconnected });
  await assert.rejects(connect(1), { code: 'PILOT_CONNECTION_HELD' });
  await f.admit(2);
  await f.admit(3);
  f.clock.value += 1000;
  await connect(2);
  f.clock.value++;
  await control().holdAdmissions();
  await control().holdAdmissions();
  await assert.rejects(connect(3, { connectedAt: f.clock.value }), evidenceHeld);
  await assert.rejects(f.admit(4), evidenceHeld);
  await f.run(2);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  // Unlike an automatic count cutoff, a same-instant operator Stop
  // cannot establish that a competing connection was authorized first.
  const tied = pilotFixture();
  await tied.f.admit(1);
  tied.f.clock.value += 1000;
  await tied.connect(1);
  await tied.control().holdAdmissions();
  await assert.rejects(tied.f.run(1), evidenceHeld);
  assert.equal(tied.f.deployment.HANDLED_COUNT, 0);
  const late = pilotFixture();
  late.f.clock.value = Date.parse(late.f.deployment.EXPIRES_AT) - 1000;
  await late.f.admit(2);
  late.f.clock.value += 1000;
  await assert.rejects(late.connect(2), evidenceHeld);
  assert.equal((await late.cutoff().checkAutomaticCutoff()).stopReason, 'seven_day_limit_reached');
});

// Exercise the production COUNT_VERSION UPDATE and its readback. Hold two
// requests after their SELECTs, then let SQLite enforce the predicates.
function raceCutoff(t, f) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { config, store } = f.host;
  const table = config.tables.DEPLOYMENT_TABLE;
  const columns = Object.keys(f.deployment);
  db.exec('CREATE TABLE ' + table + ' (' + columns.map(c => c === 'ROWID' ? 'ROWID INTEGER PRIMARY KEY' : c).join() + ')');
  db.prepare('INSERT INTO ' + table + ' VALUES (' + columns.map(() => '?').join() + ')')
    .run(...Object.values(f.deployment).map(v => typeof v === 'boolean' ? Number(v) : v));
  const results = [];
  const barrier = Promise.withResolvers();
  let pending = 0;
  const client = createCatalystStore({ datastore() { assert.fail(); }, zcql: () => ({
    async executeZCQLQuery(sql) {
      if (sql.startsWith('UPDATE ')) {
        assert.match(sql, /WHERE ROWID = \d+ AND COUNT_VERSION = \d+$/);
        if (++pending === 2) barrier.resolve();
        await barrier.promise;
        results.push(db.prepare(sql).run().changes);
        const row = db.prepare('SELECT * FROM ' + table).get();
        Object.assign(f.deployment, { ...row, ROWID: String(row.ROWID) });
        return [];
      }
      return db.prepare(sql).all().map(row => ({ [table]: { ...row, ROWID: String(row.ROWID) } }));
    },
  }) }, config);
  const local = store.mutate;
  store.mutate = client.mutate;
  return () => { store.mutate = local; assert.deepEqual(results.sort(), [0, 1]); };
}

test('pilot connection closes at the 25th before hangup and survives a real CAS loser, replay and later overshoot', async t => {
  const fixture = pilotFixture();
  const { f, connect, automatic, cutoff } = fixture;
  const indexes = Array.from({ length: 26 }, (_, i) => i + 1);
  for (const i of indexes) await f.admit(i);
  f.clock.value += 1000;
  for (const i of indexes.slice(0, 24)) await connect(i);
  assert.equal((await cutoff().checkAutomaticCutoff()).status, 'AutomaticCutoffNotDue');
  const endRace = raceCutoff(t, f);
  const results = await Promise.all([connect(25), connect(26)]);
  endRace();
  const stoppedAt = new Date(f.clock.value).toISOString();
  for (const outcome of results) {
    assert.equal(outcome.status, 'AutomaticCutoffRestorationRequired');
    assert.equal(outcome.manualRestoration.status, 'ManualRestorationRequired');
    assert.equal(outcome.stopReason, 'call_limit_reached');
    assert.equal(outcome.stoppedAt, stoppedAt);
    assert.equal(outcome.connectedCalls, 26);
    assert.equal(outcome.settledCalls, 0);
    assert.equal(outcome.inFlightOvershoot, 1);
  }
  assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  assert.deepEqual(await connect(25), results[0]);
  await assert.rejects(f.admit(27));
  await assert.rejects(f.admit(1));
  assert.deepEqual(await cutoffHandling(fixture).observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  const journal = inventoryInput(f, indexes);
  await assert.rejects(automatic(journal).observeAutomaticRestoration());
  for (const i of indexes.toReversed()) await f.run(i);
  assert.equal((await f.run(25)).duplicate, true);
  assert.equal(f.deployment.STOPPED_AT, stoppedAt);
  assert.equal(f.deployment.HANDLED_COUNT, 26);
  const settled = await automatic(journal).observeAutomaticRestoration();
  assert.equal(settled.connectedCalls, 26);
  assert.equal(settled.inFlightOvershoot, 1);
  assert.equal((await cutoff().checkAutomaticCutoff()).settledCalls, 26);
  f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_connection').EVENT_DATA_JSON = '{}';
  await assert.rejects(automatic(journal).observeAutomaticRestoration());
});

test('pilot connection survives lost cutoff confirmation without readmitting at 24 or replacing the first threshold', async () => {
  const { f, cutoff, connect } = pilotFixture();
  const indexes = Array.from({ length: 25 }, (_, i) => i + 1);
  for (const i of indexes) await f.admit(i);
  f.clock.value += 1000;
  for (const i of indexes.slice(0, 24)) await connect(i);
  await assert.rejects(f.admit(1), evidenceHeld);
  await assert.rejects(connect(25, { conversationRef: id('conversation1') }), { code: 'PILOT_CONNECTION_HELD' });
  const { store } = f.host;
  const { mutate, hasTelnyxAdmissionBlocker, queryBounded } = store;
  let writes = 0;
  store.mutate = async (...args) => {
    assert.equal(args[4](structuredClone(f.deployment)).STOP_REASON, 'call_limit_reached');
    writes++;
    throw new Error('conditional update outcome unavailable');
  };
  let reads = 0;
  store.hasTelnyxAdmissionBlocker = async (...args) => {
    // The 26th caller reached the last independent blocker read at 24.
    // Lose the deployment write after the 25th fact becomes durable.
    if (++reads === 1) return hasTelnyxAdmissionBlocker(...args);
    store.hasTelnyxAdmissionBlocker = hasTelnyxAdmissionBlocker;
    await assert.rejects(connect(25), evidenceHeld);
    return hasTelnyxAdmissionBlocker(...args);
  };
  await assert.rejects(f.admit(26), evidenceHeld);
  assert.equal(writes, 1);
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  assert.equal(f.deployment.HANDLED_COUNT, 0);
  assert.equal(reads, 2);
  // The filtered page is stale across a restart. The exact owner remains
  // present under its physical EVENT_KEY, including before any settlement.
  const last = f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_connection').at(-1);
  store.queryBounded = async (...args) => {
    const page = await queryBounded.call(store, ...args);
    return args[5]?.RECEIPT_KIND === 'telnyx_connection'
      ? page.filter(row => row.EVENT_KEY !== last.EVENT_KEY) : page;
  };
  await assert.rejects(f.admit(27), evidenceHeld);
  await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_connection').length, 25);
  const stoppedAt = new Date(f.clock.value).toISOString();
  store.mutate = mutate;
  // A cold cutoff worker may run after the quiet-line expiry. The earlier
  // connection threshold must still win without another connection insert.
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 1;
  await assert.rejects(createRuntimeService(f.host).rebuildReport(f.deployment.DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  const result = await cutoff().checkAutomaticCutoff();
  assert.equal(result.stoppedAt, stoppedAt);
  assert.equal(result.stopReason, 'call_limit_reached');
  assert.equal(result.connectedCalls, 25);
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), result);
  assert.equal(f.deployment.COUNT_VERSION, 3);
});

test('pilot connection respects the durable threshold even when the deployment update is lost', async () => {
  const { f, connect, cutoff } = pilotFixture();
  for (let i = 1; i <= 26; i++) await f.admit(i);
  f.clock.value += 1000;
  for (let i = 1; i <= 24; i++) await connect(i);
  const { store } = f.host;
  const { mutate } = store;
  store.mutate = async (...args) => {
    assert.equal(args[4](structuredClone(f.deployment)).STOP_REASON, 'call_limit_reached');
    throw new Error('write unavailable');
  };
  await assert.rejects(connect(25), evidenceHeld);
  store.mutate = mutate;
  const stoppedAt = new Date(f.clock.value).toISOString();
  f.clock.value++;
  const before = structuredClone(f.receipts);
  await assert.rejects(connect(26, { connectedAt: f.clock.value }), evidenceHeld);
  assert.deepEqual(f.receipts, before);
  const result = await cutoff().checkAutomaticCutoff();
  assert.equal(result.stoppedAt, stoppedAt);
  assert.equal(result.connectedCalls, 25);
  // A later receipt at the same connection instant remains legitimate.
  assert.equal((await connect(26)).inFlightOvershoot, 1);
  await f.run(26);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('pilot connection holds a later start racing the threshold insert but still requires restoration', async () => {
  const fixture = pilotFixture();
  const { f, connect, cutoff } = fixture;
  for (let i = 1; i <= 26; i++) await f.admit(i);
  f.clock.value += 1000;
  for (let i = 1; i <= 24; i++) await connect(i);
  const { store } = f.host;
  const { insertUnique } = store;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let first = true;
  store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_connection') {
      if (first) {
        first = false;
        paused.resolve();
        await resume.promise;
      } else {
        store.insertUnique = insertUnique;
        resume.resolve();
      }
    }
    return insertUnique.call(store, ...args);
  };
  const stoppedAt = new Date(f.clock.value).toISOString();
  const earlier = connect(25);
  await paused.promise;
  const connectedAt = ++f.clock.value;
  const results = await Promise.allSettled([earlier, connect(26, { connectedAt })]);
  assert.equal(results[1].status, 'rejected');
  assert.equal(f.deployment.STOPPED_AT, stoppedAt);
  const result = await cutoff().checkAutomaticCutoff();
  assert.equal(result.status, 'AutomaticCutoffRestorationRequired');
  assert.equal(result.connectionReviewRequired, true);
  assert.equal(Object.hasOwn(result, 'connectedCalls'), false);
  assert.equal(Object.hasOwn(result, 'inFlightOvershoot'), false);
  assert.deepEqual(await cutoffHandling(fixture).observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  await assert.rejects(f.run(26, { ended: { connectedAt } }), evidenceHeld);
  assert.equal(f.calls.length, 0);
  await f.run(25);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  await assert.rejects(f.admit(27));
});

test('pilot connection preserves an earlier connection through expiry and excludes pre-connection hangup', async () => {
  const fixture = pilotFixture();
  const { f, cutoff, connect, automatic } = fixture;
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) - 2000;
  await f.admit(2);
  await f.admit(3);
  f.clock.value += 1000;
  await connect(2);
  f.clock.value += 1000;
  const ended = await cutoff().checkAutomaticCutoff();
  assert.equal(ended.stopReason, 'seven_day_limit_reached');
  assert.equal(ended.connectedCalls, 1);
  assert.equal(ended.settledCalls, 0);
  await f.run(3, { ended: disconnected });
  await f.run(2);
  assert.equal((await cutoff().checkAutomaticCutoff()).settledCalls, 1);
  const result = await automatic(disconnectJournal(f, [2, 3], [3])).observeAutomaticRestoration();
  assert.equal(result.connectedCalls, 1);
  assert.equal(f.calls.length, 1);
});

test('pilot connection keeps the exact expiry when the first settling worker observes it', async () => {
  const { f, cutoff, connect, automatic } = pilotFixture();
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) - 2000;
  await f.admit(2);
  f.clock.value += 1000;
  await connect(2);
  await f.run(2);
  const result = await cutoff().checkAutomaticCutoff();
  assert.equal(result.stoppedAt, f.deployment.EXPIRES_AT);
  assert.equal(result.stopReason, 'seven_day_limit_reached');
  assert.equal(result.settledCalls, 1);
  assert.equal((await automatic(inventoryInput(f, [2])).observeAutomaticRestoration()).connectedCalls, 1);
});

test('pilot connection keeps the earlier observation when two connection inserts finish out of order', async () => {
  const fixture = pilotFixture();
  const { f, connect, cutoff, automatic } = fixture;
  const indexes = Array.from({ length: 26 }, (_, i) => i + 1);
  for (const index of indexes) await f.admit(index);
  f.clock.value += 1000;
  for (const index of indexes.slice(0, 24)) await connect(index);
  const { store } = f.host;
  const { insertUnique } = store;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_connection') {
      store.insertUnique = insertUnique;
      paused.resolve(args[2].RECEIVED_AT);
      await resume.promise;
    }
    return insertUnique.call(store, ...args);
  };
  f.clock.value++;
  const delayed = connect(25);
  const earlier = await paused.promise;
  f.clock.value += 2;
  const later = await connect(26);
  assert.equal(later.stopReason, 'call_limit_reached');
  assert.equal(later.stoppedAt, new Date(f.clock.value).toISOString());
  resume.resolve();
  await assert.rejects(delayed, evidenceHeld);
  const version = f.deployment.COUNT_VERSION;
  const history = structuredClone(f.receipts);
  await assert.rejects(cutoffHandling(fixture).observeCutoffHandling(), evidenceHeld);
  await assert.rejects(f.admit(27));
  // A later arbitrary timestamp is not evidence of a real competing winner.
  f.deployment.STOPPED_AT = new Date(f.clock.value - 1).toISOString();
  await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
  assert.equal(f.deployment.COUNT_VERSION, version);
  f.deployment.STOPPED_AT = later.stoppedAt;
  const recovered = await cutoff().checkAutomaticCutoff();
  assert.equal(recovered.stoppedAt, earlier);
  assert.equal(recovered.stopReason, 'call_limit_reached');
  assert.equal(recovered.inFlightOvershoot, 1);
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), recovered);
  assert.equal(f.deployment.COUNT_VERSION, version + 1);
  assert.deepEqual(f.receipts, history);
  assert.deepEqual(await cutoffHandling(fixture).observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  for (const index of indexes) await f.run(index);
  assert.equal((await automatic(inventoryInput(f, indexes)).observeAutomaticRestoration()).connectedCalls, 26);
  assert.equal(f.deployment.STOPPED_AT, earlier);
});

for (const worker of ['settlement', 'expiry']) {
  test('pilot connection recovers an earlier threshold after a stale ' + worker + ' worker closes at expiry', async () => {
    const fixture = pilotFixture();
    const { f, connect, cutoff, automatic } = fixture;
    const expiry = Date.parse(f.deployment.EXPIRES_AT);
    f.clock.value = expiry - 6000;
    const indexes = Array.from({ length: 25 }, (_, i) => i + 2);
    for (const index of indexes) await f.admit(index);
    f.clock.value += 5000;
    for (const index of indexes.slice(0, 24)) await connect(index);
    const reachedAt = new Date(f.clock.value).toISOString();
    const { store, config } = f.host;
    const { mutate, queryBounded } = store;
    const paused = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let waiting = true;
    async function pause() {
      waiting = false;
      paused.resolve();
      await resume.promise;
    }
    store.queryBounded = async (...args) => {
      const rows = await queryBounded.call(store, ...args);
      if (waiting && worker === 'expiry' && args[5]?.RECEIPT_KIND === 'telnyx_operator_stop') await pause();
      return rows;
    };
    store.mutate = async (...args) => {
      if (args[0] === config.tables.DEPLOYMENT_TABLE) {
        if (waiting && worker === 'settlement') await pause();
        else if (f.clock.value < expiry) {
          assert.equal(args[4](structuredClone(f.deployment)).STOP_REASON, 'call_limit_reached');
          throw new Error('cutoff unavailable');
        }
      }
      return mutate.call(store, ...args);
    };
    const stale = worker === 'settlement' ? f.run(2) : cutoff().checkAutomaticCutoff();
    await paused.promise;
    await assert.rejects(connect(26), evidenceHeld);
    assert.equal(f.deployment.TEST_STATUS, 'Live');
    f.clock.value = expiry + 1;
    resume.resolve();
    if (worker === 'expiry') await assert.rejects(stale, evidenceHeld);
    else await stale;
    store.mutate = mutate;
    store.queryBounded = queryBounded;
    assert.equal(f.deployment.STOPPED_AT, f.deployment.EXPIRES_AT);
    const version = f.deployment.COUNT_VERSION;
    await assert.rejects(cutoffHandling(fixture).observeCutoffHandling(), evidenceHeld);
    await assert.rejects(f.admit(27));
    const proof = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_connection');
    const original = proof.PAYLOAD_FINGERPRINT;
    proof.PAYLOAD_FINGERPRINT = id('changed');
    await assert.rejects(cutoff().checkAutomaticCutoff());
    assert.equal(f.deployment.COUNT_VERSION, version);
    proof.PAYLOAD_FINGERPRINT = original;
    // An exported partition must be reconciled independently. Never
    // change an already published cutoff to fit a later reader.
    const outbox = f.rows('ANALYTICS_OUTBOX_TABLE');
    outbox.push(opaqueKeys(config, f.deployment.CLIENT_ID, f.deployment.DEPLOYMENT_ID));
    await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
    assert.equal(f.deployment.COUNT_VERSION, version);
    outbox.pop();
    store.mutate = async (...args) => {
      store.mutate = mutate;
      await mutate.call(store, ...args);
      throw new Error('correction acknowledgement lost');
    };
    const repaired = await cutoff().checkAutomaticCutoff();
    assert.equal(repaired.stopReason, 'call_limit_reached');
    assert.equal(repaired.stoppedAt, reachedAt);
    assert.equal(repaired.connectedCalls, 25);
    assert.equal(repaired.settledCalls, worker === 'expiry' ? 0 : 1);
    assert.deepEqual(await cutoff().checkAutomaticCutoff(), repaired);
    assert.equal(f.deployment.COUNT_VERSION, version + 1);
    assert.deepEqual(await cutoffHandling(fixture).observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
    await assert.rejects(automatic(inventoryInput(f, indexes)).observeAutomaticRestoration());
    for (const index of indexes) await f.run(index);
    const restored = await automatic(inventoryInput(f, indexes)).observeAutomaticRestoration();
    assert.equal(restored.connectedCalls, 25);
    assert.equal(f.deployment.STOPPED_AT, reachedAt);
  });
}

test('pilot connection holds intake and office release when the connection owner disappears', async () => {
  const { f, prepare, inputs } = await officeFixture({}, { journey: pilotFixture(), record: false });
  const i = f.receipts.findIndex(row => row.RECEIPT_KIND === 'telnyx_connection');
  const [connection] = f.receipts.splice(i, 1);
  await assert.rejects(intakeService(f, inputs).recordIntake());
  assert.equal(f.receipts.some(row => row.RECEIPT_KIND === 'telnyx_intake'), false);
  f.receipts.splice(i, 0, connection);
  await intakeService(f, inputs).recordIntake();
  const pending = await prepare();
  f.receipts.splice(i, 1);
  await assert.rejects(prepare());
  await assert.rejects(takeOfficeDraft(pending));
});

test('pilot connection holds an already reviewed draft if evidence changes at dispatch', async t => {
  const state = privateMail(t);
  const { f, first, send } = await mailFixture(state, {}, { journey: pilotFixture() });
  state.onLookup = () => {
    f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_connection').EVENT_DATA_JSON = '{}';
  };
  assert.equal((await send(first)).status, 'OfficeMailReconciliationRequired');
  assert.equal(state.lookups, 1);
  assert.equal(state.messages.length, 0);
});

async function officeFixture(intake = {}, { record = true, journey, index = 1 } = {}) {
  const { f, control } = journey ?? stopFixture({ approvedZip: true, requestKindRequired: true });
  if (journey?.connect) {
    await f.admit(index);
    f.clock.value += 1000;
    await journey.connect(index);
    await f.run(index);
  } else await f.connected(index);
  f.clock.value += 1000;
  const candidate = f.candidate(index);
  const [{ facts: connection }] = await candidate.readTerminal();
  const context = { scope: id(canonicalJson(candidate.binding)), admissionDigest: connection.admissionDigest,
    terminalDigest: id(canonicalJson(connection)), confirmedAt: connection.connectedAt + 500 };
  const details = { nonce: id('private test nonce' + index), callerName: 'Terry Example', callbackNumber: '+12025550109',
    issueSummary: 'Water heater leaking <near sink>', specificPersonRequested: null };
  const refs = { ...officeReferences(context, details), requestKind: 'new_service_request' };
  const inputs = intakeInput(f, index, { intake: { ...refs, ...intake }, confirmation: refs });
  if (record) await intakeService(f, inputs).recordIntake();
  const readOfficeRequest = async (ref, signal) => {
    assert.ok(Object.isFrozen(ref) && !signal.aborted);
    assert.equal(ref.scope, context.scope);
    assert.equal(ref.admissionDigest, context.admissionDigest);
    assert.equal(ref.requestRef, refs.requestRef);
    assert.equal(ref.callbackRef, refs.callbackRef);
    return [{ challenge: ref.challenge, details: { ...details } }];
  };
  const prepare = (overrides = {}) => {
    const service = intakeService(f, { ...inputs, readOfficeRequest, ...overrides });
    assert.deepEqual(Object.keys(service), ['prepareOfficeHandoff']);
    return service.prepareOfficeHandoff();
  };
  return { f, control, prepare, readOfficeRequest, inputs, details, refs };
}

const officeRows = f => f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_office');


function privateMail(t) {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const https = require('node:https');
  const state = { messages: [], lookups: 0 };
  t.mock.method(https, 'request', (url, options, reply) => {
    const request = new EventEmitter();
    request.end = bytes => {
      assert.equal(url, 'https://api.catalyst.zoho.com/baas/v1/project/101000001/email/send');
      assert.equal(options.method, 'POST');
      assert.equal(options.agent, false);
      assert.equal(options.headers.Environment, 'Development');
      const boundary = options.headers['Content-Type'].split('boundary=')[1];
      const message = Object.fromEntries(bytes.toString().split('--' + boundary).slice(1, -1).map(part => {
        const [, key, value] = /^\r\nContent-Disposition: form-data; name="(\w+)"\r\n\r\n(.*)\r\n$/s.exec(part);
        return [key, value];
      }));
      state.messages.push(message);
      if (state.lost) return request.emit('error', new Error('reply missing'));
      const data = { ...message, to_email: [message.to_email], html_mode: message.html_mode === 'true',
        isAsync: false, project_details: { id: 101000001 }, ...state.echo };
      const raw = JSON.stringify({ status: 'success', data });
      const response = Readable.from([Buffer.from(state.duplicate ? raw.replace('{"status"', '{"status":"ok","status"') : raw)]);
      reply(Object.assign(response, { statusCode: 200, complete: true,
        headersDistinct: { 'content-type': ['application/json'] } }));
    };
    return request;
  });
  const previous = process.env.X_ZOHO_CATALYST_ENVIRONMENT;
  const priorGrant = process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
  process.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  t.after(() => {
    if (priorGrant === undefined) delete process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
    else process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256 = priorGrant;
    if (previous === undefined) delete process.env.X_ZOHO_CATALYST_ENVIRONMENT;
    else process.env.X_ZOHO_CATALYST_ENVIRONMENT = previous;
  });
  return state;
}

async function mailFixture(state, intake, options) {
  const source = await officeFixture(intake, options);
  const { prepare, f } = source;
  const { config, store } = f.host;
  const first = await prepare();
  const row = officeRows(f).at(-1);
  const key = generateKeyPairSync('ed25519');
  const approval = Object.freeze({ environment: 'Development', mailMode: 'send_development',
    projectId: config.projectId, sourceRevision: config.sourceRevision, orgId: '12345',
    connectionLinkName: 'syntheticOffice', scope: 'ZohoCatalyst.email.CREATE', retries: 0,
    senderVerified: true, domainVerified: true, controlledRecipient: true,
    sender: config.mailFrom, recipient: 'a@example.invalid', draftRow: String(row.ROWID),
    draftFingerprint: row.PAYLOAD_FINGERPRINT, opensAt: f.clock.value, expiresAt: f.clock.value + 60000 });
  const permit = id(canonicalJson({ approval, signer: sha256(key.publicKey.export({ format: 'der', type: 'spki' })) }));
  process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256 = permit;
  const auditor = { async unique(table, column, value) {
    const current = structuredClone(await store.unique(table, column, value));
    return state.onRead ? state.onRead(current) : current;
  } };
  const app = { config: Object.freeze({ environment: 'development', projectId: config.projectId }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    connections: () => ({ async getConnectionCredentials(name) {
      assert.equal(name, approval.connectionLinkName);
      state.lookups++;
      await state.onLookup?.();
      return { parameters: {}, headers: { Authorization: 'Zoho-oauthtoken ' + id('synthetic') } };
    } }) };
  const settings = Object.freeze({ app, approval, key: key.publicKey, auditor, ready: () => true,
    async readApproval(ref) {
      if (state.withdrawn) return [];
      return signed('office_approval', { ...ref, permit, status: 'approved_once' }, key);
    } });
  const send = (pending, overrides) => dispatchOfficeDraft(pending, Object.freeze({ ...settings, ...overrides }));
  return { ...source, first, send, settings };
}

test('office Mail sends one exact private draft across a race and recovery without claiming receipt', async t => {
  const state = privateMail(t);
  const { f, first, send, prepare, details } = await mailFixture(state);
  const other = await prepare();
  const results = await Promise.all([send(first), send(other)]);
  assert.ok(results.some(r => r.status === 'OfficeMailAccepted'));
  assert.deepEqual(await send(await prepare()), { status: 'OfficeMailAccepted' });
  await assert.rejects(takeOfficeDraft(first), evidenceHeld);
  await assert.rejects(send(structuredClone(first)), evidenceHeld);
  await assert.rejects(require('../lib/telnyx-office-mail').dispatch({}, {}), evidenceHeld);
  assert.equal(state.lookups, 1);
  assert.equal(state.messages.length, 1);
  const [message] = state.messages;
  assert.match(message.subject, /^Sylvara Development Free Test tel_[a-f0-9]{64}$/);
  assert.equal(message.html_mode, 'true');
  assert.equal(message.to_email, 'a@example.invalid');
  assert.equal(message.content, (await takeOfficeDraft(await prepare())).content);
  assert.ok(message.content.includes(details.callbackNumber));
  for (const name of ['claim', 'accepted']) {
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_office_' + name).length, 1);
  }
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  for (const field of [details.callbackNumber, details.callerName, message.content, message.to_email]) {
    assert.ok(!JSON.stringify([f.calls, f.receipts, results]).includes(field));
  }
});

test('office Mail never dispatches a copied approval, wrong target, expired authority or a dry run', async t => {
  const state = privateMail(t);
  const { f, prepare, send, settings, first } = await mailFixture(state);
  const grant = process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
  delete process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
  assert.equal((await send(first)).status, 'OfficeMailReconciliationRequired');
  process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256 = grant;
  const approve = change => ({ approval: Object.freeze({ ...settings.approval, ...change }) });
  for (const override of [approve({ mailMode: 'dry_run' }), approve({ environment: 'Production' }),
    approve({ recipient: 'b@example.invalid' }), approve({ projectId: '333' }),
    approve({ connectionLinkName: 'anotherConnection' }), approve({ draftRow: '111111' }),
    { auditor: f.host.store }, { ready: () => false }, { key: terminal.publicKey }]) {
    assert.equal((await send(await prepare(), override)).status, 'OfficeMailReconciliationRequired');
  }
  assert.equal(state.messages.length, 0);
  assert.equal(state.lookups, 0);
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_office_claim').length, 0);
});

test('office Mail rechecks the winner, Stop, correction and permission after connection lookup', async t => {
  const state = privateMail(t);
  for (const reason of ['stop', 'change', 'withdrawal', 'lateWithdrawal', 'lateOwner', 'owner', 'expiry']) {
    state.withdrawn = false;
    state.onRead = null;
    const { f, first, control, details, send } = await mailFixture(state);
    const before = state.lookups;
    state.onLookup = async () => {
      if (reason === 'stop') await control().holdAdmissions();
      if (reason === 'change') details.callbackNumber = '+12025550107';
      if (reason === 'withdrawal') state.withdrawn = true;
      if (reason === 'lateWithdrawal' || reason === 'lateOwner') {
        const { store } = f.host;
        const check = store.hasTelnyxAdmissionBlocker;
        store.hasTelnyxAdmissionBlocker = async (...args) => {
          if (reason === 'lateWithdrawal') state.withdrawn = true;
          else state.onRead = row => row && { ...row, ROWID: '555555' };
          return check(...args);
        };
      }
      if (reason === 'expiry') f.clock.value += 60000;
      if (reason === 'owner') state.onRead = row => row && { ...row, ROWID: '555555' };
    };
    assert.equal((await send(first)).status, 'OfficeMailReconciliationRequired', reason);
    assert.equal(state.lookups, before + 1, reason);
    assert.equal(state.messages.length, 0);
  }
});

test('office Mail holds a lost or conflicting response across restart without another submission', async t => {
  const state = privateMail(t);
  for (const echo of ['lost', 'duplicate', { to_email: ['b@example.invalid'] }, { html_mode: false },
    { isAsync: true }, { project_details: { id: '111' } }, { cc: ['b@example.invalid'] },
    { display_name: 'Unapproved' }, { content: 'changed' }]) {
    const { f, first, send, prepare } = await mailFixture(state,
      { customerType: 'existing', requestedAction: 'information' });
    state.lost = echo === 'lost';
    state.duplicate = echo === 'duplicate';
    state.echo = typeof echo === 'object' ? echo : {};
    const before = state.messages.length;
    assert.equal((await send(first)).status, 'OfficeMailReconciliationRequired');
    assert.equal((await send(await prepare())).status, 'OfficeMailReconciliationRequired');
    assert.equal(state.messages.length, before + 1);
    assert.match(state.messages.at(-1).content, /No callback was requested/);
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_office_accepted').length, 0);
  }
});

async function officeMailbox(t, { lost = false, stopped = false, journey, index = 1, state = privateMail(t), intake } = {}) {
  const { f, send, first, settings } = await mailFixture(state, intake, { journey, index });
  state.lost = lost;
  await send(first);
  assert.equal(state.messages.length, index);
  const message = state.messages.at(-1);
  const claim = f.receipts.findLast(row => row.RECEIPT_KIND === 'telnyx_office_claim');
  const arrived = f.clock.value;
  if (stopped) await expire(f);
  delete process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
  const previous = process.env.REVENUE_DESK_OFFICE_READER_SHA256;
  t.after(() => {
    if (previous === undefined) delete process.env.REVENUE_DESK_OFFICE_READER_SHA256;
    else process.env.REVENUE_DESK_OFFICE_READER_SHA256 = previous;
  });
  const operator = generateKeyPairSync('ed25519');
  const { binding } = f.candidate(index);
  const access = { projectId: binding.projectId, sourceRevision: binding.sourceRevision,
    deploymentId: binding.deploymentId, claimRow: String(claim.ROWID), claimFingerprint: claim.PAYLOAD_FINGERPRINT,
    accountId: '51234', folderId: '51235', recipient: message.to_email, sender: message.from_email,
    connectionId: 'officeReader', scope: 'ZohoMail.messages.READ', dataCenter: 'US',
    dedicated: true, forwardingDisabled: true, retries: 0, opensAt: f.clock.value, expiresAt: f.clock.value + 60000 };
  let reads = 0;
  // A five-digit fixture ID can occur by chance inside an unrelated
  // fingerprint. Check the full provider-sized string used on the wire.
  const messageId = '51235' + String(index).padStart(14, '0');
  const box = { message, messageId, claim, state, f, arrived, access, reads: () => reads };
  async function fetch(url, options) {
    reads++;
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    const { subject, from_email: from, to_email: to, content } = message;
    const root = 'https://mail.zoho.com/api/accounts/51234/messages/';
    assert.ok(url.startsWith(root));
    const mime = ['From: ' + from, 'To: ' + to, 'Subject: ' + subject, 'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
      ...Buffer.from(content).toString('base64').match(/.{1,76}/g), ''].join('\r\n');
    const hit = { messageId, folderId: '51235', fromAddress: from, toAddress: to, subject, ccAddress: '',
      hasAttachment: '0', hasInline: 'false', receivedTime: String(arrived), ...box.hit };
    const data = url === root + messageId + '/originalmessage' ? { messageId, content: mime } : [hit];
    box.onRead?.(reads);
    return Response.json({ status: { code: 200, description: 'success' }, data });
  }
  function check({ ack = false, overrides, candidate, app, managedGrant = Boolean(app), timeout } = {}) {
    const grant = Object.freeze({ ...access });
    const signer = ack ? sha256(operator.publicKey.export({ format: 'der', type: 'spki' })) : null;
    process.env.REVENUE_DESK_OFFICE_READER_SHA256 = id(canonicalJson({ access: grant, signer,
      ...(managedGrant ? { transport: 'catalyst-mail-read/1' } : {}) }));
    const officeReceipt = Object.freeze({ access: grant, auditor: settings.auditor, ...(app ? { app } : { fetch }),
      ready: () => !box.withdrawn,
      ...(ack ? { key: operator.publicKey, async readAcknowledgment(ref) {
        return signed('office_ack', { ...ref, status: 'human_acknowledged', action: id('operator click' + index),
          acknowledgedAt: arrived, ...box.action }, operator);
      } } : {}), ...overrides });
    const host = timeout ? { ...f, host: { ...f.host, config: { ...f.host.config, platformTimeoutMs: timeout } } } : f;
    const service = intakeService(host, { ...(candidate ?? f.candidate(index)), officeReceipt });
    assert.deepEqual(Object.keys(service), ['reconcileOfficeReceipt']);
    return service.reconcileOfficeReceipt();
  }
  return Object.assign(box, { check });
}

// Exercise the private SDK and socket boundary without a live account.
// The wire returns originalContent only, requiring a second folder-bound
// header lookup before the final membership scan.
function managedMailbox(t, box) {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const { access, arrived, message } = box;
  const root = 'https://mail.zoho.com/api/accounts/51234';
  const scan = root + '/messages/view?folderId=51235&start=1&limit=50&sortBy=messageId&sortorder=false'
    + '&includeto=true&includesent=false&includearchive=true&status=all';
  const original = root + '/messages/51236/originalmessage';
  const headers = root + '/folders/51235/messages/51236/header?raw=true';
  const expected = [scan, original, headers, scan];
  const { subject, from_email: from, to_email: to, content } = message;
  const hit = { messageId: '51236', folderId: '51235', fromAddress: from, toAddress: to, subject, ccAddress: '',
    hasAttachment: '0', hasInline: 'false', receivedTime: String(arrived) };
  const header = ['From: ' + from, 'To: ' + to, 'Subject: ' + subject, 'MIME-Version: 1.0',
    'Message-ID: <sample@example.invalid>', 'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64'].join('\r\n');
  const mime = [header, '', ...Buffer.from(content).toString('base64').match(/.{1,76}/g), ''].join('\r\n');
  const authorization = 'Zoho-oauthtoken ' + id('private synthetic reader');
  const wire = { lookups: 0, urls: [], expected };
  const app = { config: Object.freeze({ environment: 'development', projectId: access.projectId }),
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    connections: () => ({ async getConnectionCredentials(name) {
      wire.lookups++;
      assert.equal(name, 'officeReader');
      await wire.lookup?.();
      return wire.result ?? { parameters: {}, headers: { Authorization: authorization } };
    } }) };
  t.mock.method(require('node:https'), 'request', (url, options, reply) => {
    wire.urls.push(url);
    assert.ok(expected.includes(url));
    assert.equal(options.method, 'GET');
    assert.equal(options.agent, false);
    assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
    assert.ok(options.headers.Authorization === authorization);
    const target = new URL(url);
    const req = Object.assign(new EventEmitter(), { protocol: target.protocol, host: target.host,
      method: options.method, path: target.pathname + target.search, getHeader: () => target.host });
    req.end = bytes => {
      assert.equal(bytes, undefined);
      if (wire.lost === url) return req.emit('error', new Error('Synthetic read interrupted.'));
      const data = url === scan ? [hit] : url === original ? { originalContent: mime }
        : { headerContent: header + (wire.changed ? ' changed' : '') };
      const response = Readable.from([Buffer.from(JSON.stringify({ status: { code: 200, description: 'success' }, data }))]);
      Object.assign(response, { req, statusCode: 200, complete: true,
        headersDistinct: { 'content-type': ['application/json'] } });
      wire.receive?.(response, url);
      reply(response);
    };
    return req;
  });
  return Object.assign(wire, { app, observe: options => box.check({ app, ...options }) });
}

test('managed office reader binds original-only Mail to one claim after a lost send reply and Stop', async t => {
  const box = await officeMailbox(t, { lost: true, stopped: true });
  const { arrived, f, state } = box;
  const wire = managedMailbox(t, box);
  const receipt = await wire.observe();
  assert.deepEqual(receipt, { status: 'OfficeReceiptVerified', providerAccepted: false,
    receivedAt: arrived, acknowledgedAt: null });
  assert.equal(wire.lookups, 1);
  assert.deepEqual(wire.urls, wire.expected);
  assert.deepEqual(await wire.observe({ ack: true }), { ...receipt, acknowledgedAt: arrived });
  assert.equal(wire.lookups, 2);
  assert.deepEqual(wire.urls, [...wire.expected, ...wire.expected]);
  assert.equal(state.messages.length, 1);
  assert.equal(state.lookups, 1);
  assert.equal(box.reads(), 0);
  for (const kind of ['claim', 'inbox', 'ack']) {
    assert.equal(f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_' + kind).length, 1);
  }
  assert.doesNotMatch(JSON.stringify([f.receipts, receipt]), /Zoho-oauthtoken|example\.invalid|originalContent|headerContent/);
});

test('managed office reader cannot borrow a custom approval, sender or changed SDK context', async t => {
  const box = await officeMailbox(t);
  const wire = managedMailbox(t, box);
  const { observe, app } = wire;
  for (const options of [{ managedGrant: false }, { overrides: { fetch: async () => {} } },
    { app: { ...app, config: Object.freeze({ ...app.config, projectId: '99' }) } },
    { app: { ...app, config: Object.freeze({ ...app.config, environment: 'production' }) } },
    { app: { ...app, credential: { ...app.credential, strictScope: false } } },
    { app: { ...app, credential: { ...app.credential, getCurrentUserType: () => 'user' } } }]) {
    await assert.rejects(observe(options), evidenceHeld);
  }
  await assert.rejects(box.check({ managedGrant: true }), evidenceHeld);
  process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256 = id('sender');
  await assert.rejects(observe(), evidenceHeld);
  delete process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256;
  assert.equal(wire.lookups, 0);
  const original = { ...app };
  const originalCredential = { ...app.credential };
  for (const change of [() => { box.withdrawn = true; }, () => { app.connections = () => null; },
    () => { app.config = Object.freeze({ ...app.config }); }, () => { app.credential = { ...app.credential }; },
    () => { app.credential.getCurrentUser = () => 'admin'; }, () => { app.credential.getCurrentUserType = () => 'admin'; },
    () => { delete process.env.REVENUE_DESK_OFFICE_READER_SHA256; },
    () => { box.f.clock.value = box.access.expiresAt; }]) {
    const before = wire.lookups;
    wire.lookup = change;
    await assert.rejects(observe(), evidenceHeld);
    assert.equal(wire.lookups, before + 1);
    box.withdrawn = false;
    Object.assign(app, original);
    Object.assign(app.credential, originalCredential);
  }
  assert.equal(wire.urls.length, 0);
  assert.equal(box.reads(), 0);
  assert.equal(box.state.messages.length, 1);
});

test('managed office reader rejects ambiguous credentials and never starts Mail after a timed out SDK lookup', async t => {
  const box = await officeMailbox(t);
  const wire = managedMailbox(t, box);
  const headers = { Authorization: 'Zoho-oauthtoken ' + id('test only') };
  for (const result of [{ headers, parameters: { account: '123' } },
    { parameters: {}, headers: { ...headers, authorization: headers.Authorization } },
    { parameters: {}, headers: { Authorization: 'Bearer invalid' } },
    { parameters: {}, headers, unexpected: 'value' }]) {
    wire.result = result;
    await assert.rejects(wire.observe(), evidenceHeld);
  }
  wire.result = undefined;
  let finish;
  wire.lookup = () => new Promise(resolve => { finish = resolve; });
  await assert.rejects(wire.observe({ timeout: 50 }), evidenceHeld);
  assert.equal(wire.lookups, 5);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.urls.length, 0);
  assert.equal(box.f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_inbox').length, 0);
});

test('managed office reader holds a lost reply, wrong final URL, partial response or changed headers without retry', async t => {
  const box = await officeMailbox(t, { lost: true });
  const wire = managedMailbox(t, box);
  const [, original, headers] = wire.expected;
  for (const reason of ['lost', 'redirect', 'finalUrl', 'truncated', 'wrongRequest', 'headers', 'withdrawal']) {
    const before = wire.lookups;
    wire.urls.length = 0;
    wire.lost = reason === 'lost' ? headers : undefined;
    wire.changed = reason === 'headers';
    wire.receive = (response, url) => {
      if (url !== original) return;
      if (reason === 'redirect') response.statusCode = 302;
      if (reason === 'finalUrl') response.req.path += '?different';
      if (reason === 'truncated') response.complete = false;
      if (reason === 'wrongRequest') response.req = {};
      if (reason === 'withdrawal') box.withdrawn = true;
    };
    await assert.rejects(wire.observe({ ack: true }), evidenceHeld, reason);
    assert.deepEqual(wire.urls, wire.expected.slice(0, wire.lost || wire.changed ? 3 : 2), reason);
    assert.equal(wire.lookups, before + 1);
  }
  for (const kind of ['accepted', 'inbox', 'ack']) {
    assert.equal(box.f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_' + kind).length, 0);
  }
  assert.equal(box.state.messages.length, 1);
});

async function officeReport(f, calls, input, observed = null) {
  const sources = await closedSources(f, calls, input, observed);
  const prepared = await sources.service.prepareFinalSources();
  const { review, draft, reads } = await importFinal(f, sources, prepared);
  const verified = await review().reconcileFinalSources();
  // Only the branded private report can add the independently observed
  // office facts. Do not repurpose the legacy Analytics notification state.
  const { cohort, details } = telnyxDraftSnapshot(verified, verified.finalReadbackDigest, f.host.now());
  const { deployment, finalResult } = cohort;
  const evidence = telnyxDraftOfficeReceipts(details, deployment, finalResult);
  assert.ok(Object.isFrozen(evidence) && Object.values(evidence).every(Object.isFrozen));
  assert.equal(Object.keys(evidence).length, verified.office.received);
  assert.equal(telnyxDraftOfficeReceipts(structuredClone(details), deployment, finalResult), null);
  assert.equal(telnyxDraftOfficeReceipts(details, { ...deployment, CLIENT_KEY: id('another') }, finalResult), null);
  assert.equal(telnyxDraftOfficeReceipts(details, deployment, { ...finalResult, CALLS_CAPTURED: -1 }), null);
  assert.ok(reads.data.call.every(row => row.NOTIFICATION_STATE === null));
  assert.doesNotMatch(JSON.stringify([sources.settled, prepared, verified, reads.data, cohort, details]),
    /officeByKey|telnyx_office_|inboxDelivery|businessAcknowledgment|callbackNumber|claimRow|claimFingerprint/);
  assert.doesNotMatch(JSON.stringify([reads.data, cohort, details]),
    /providerAccepted|acknowledged|messageId|tel_[a-f0-9]{64}|a@example\.invalid|12025550109/);
  return { draft: { ...draft, finalReadbackDigest: verified.finalReadbackDigest }, cohort };
}

function checkOfficeTotals(html, received, acknowledged, accepted) {
  assert.ok(html.includes('Verified inbox receipts (' + received + ')'));
  assert.ok(html.includes('Verified office acknowledgments (' + acknowledged + ')'));
  assert.ok(html.includes('Verified provider acceptances (' + accepted + ')'));
  assert.ok(html.includes('Completed callbacks and unhandled attempts remain unknown.'));
  assert.doesNotMatch(html, /Alert evidence: Unknown|Office-alert evidence is not available|Inbox receipt, office acknowledgment and completed callbacks are not verified/);
  assert.doesNotMatch(html, /Terry Example|Water heater leaking|12025550109|a@example\.invalid|telnyx_dev_v1_|tel_[a-f0-9]{64}|telnyx_office_/);
}

function testOfficeArchive(name, run) {
  test(name, t => run(t, stopFixture({ approvedZip: true, requestKindRequired: true })));
  test('signed pilot connections: ' + name, t => run(t, pilotFixture()));
}

async function checkPilotPacketPages(options) {
  const { runtimeStore: store } = options;
  const read = store.queryTelnyxReportGroup;
  const pdfRenderer = packetRenderer(options.runtimeConfig.projectId, []);
  // A full first page, an omitted owner (even if its key still resolves),
  // or a replaced physical receipt at the final read must hold the packet.
  for (const [pass, alter] of [
    [0, null],
    [1, rows => rows.concat(rows.slice(0, 100 - rows.length))],
    [2, (rows, i) => rows.toSpliced(i, 1)],
    [3, (rows, i) => rows.with(i, { ...rows[i], ROWID: '990001' })],
  ]) {
    const pages = [];
    const budget = packetBudget();
    try {
      store.queryTelnyxReportGroup = async (...args) => {
        const rows = await read(...args);
        if (args[1] !== 'pilotDelivery') return rows;
        pages.push(rows.length);
        return pages.length === pass ? alter(rows, rows.findIndex(row => row.RECEIPT_KIND === 'telnyx_connection')) : rows;
      };
      const packet = createTelnyxPrivatePacketReader({ ...options, pdfRenderer })({ budget });
      if (pass) await assert.rejects(packet, draftHeld);
      else {
        await packet;
        assert.equal(budget.snapshot().source_read, 73);
      }
      assert.deepEqual(pages, Array(pass || 3).fill(76));
    } finally {
      store.queryTelnyxReportGroup = read;
      budget.close();
    }
  }
}

testOfficeArchive('office inbox keeps all 25 deliveries and acknowledgments across the normal call cutoff', async (t, journey) => {
  const state = privateMail(t);
  const { f } = journey;
  const calls = Array.from({ length: 25 }, (_, i) => i + 1);
  for (const index of calls) {
    // A pre-cutoff admission can settle after the last counted call
    // without ever connecting or producing intake or office mail.
    if (journey.connect && index === 25) await f.admit(26);
    const box = await officeMailbox(t, { state, index, journey });
    await box.check({ ack: true });
  }
  if (journey.connect) await f.run(26, { ended: disconnected });
  assert.equal(state.messages.length, 25);
  const pages = [];
  const read = f.host.store.queryTelnyxReportGroup;
  f.host.store.queryTelnyxReportGroup = async (...args) => {
    const rows = await read(...args);
    pages.push([args[1], rows.length]);
    return rows;
  };
  const input = journey.connect ? disconnectJournal(f, [26, ...calls], [26]) : inventoryInput(f, calls);
  const result = await inventory(f, input);
  assert.equal(result.connectedCalls, 25);
  assert.deepEqual(result.office, { pendingReview: 0, uncertain: 0, providerAccepted: 25, received: 25, acknowledged: 25 });
  assert.deepEqual(pages, [['office', 75], ['delivery', 50], ['office', 75], ['delivery', 50]]);
  delete f.host.store.queryTelnyxReportGroup;
  assert.deepEqual(await inventory(f, input), result);
  f.host.store.queryTelnyxReportGroup = read;
  const { draft } = await officeReport(f, calls, input);
  const options = { ...draft, inventory: { ...input, automaticRestoration: journey.restoration } };
  if (journey.connect) await checkPilotPacketPages(options);
  const reviewed = await approveArchive(f, options);
  const { sends, usage } = reviewed.archive;
  assert.equal(usage().source_read, 234);
  assert.equal(sends.length, 2);
  for (const html of sends) checkOfficeTotals(html, 25, 25, 25);
  assert.doesNotMatch(sends[0], /C-0001|class="call-detail"/);
  const records = sends[1].split('<section class="call-detail">').slice(1);
  assert.equal(records.length, 25);
  for (const record of records) {
    assert.match(record, /Inbox Receipt<\/th><td>Verified/);
    assert.match(record, /Office Acknowledgment<\/th><td>Verified/);
    assert.match(record, /Completed Follow-Up<\/th><td>Unknown/);
  }
  const { create, openPublished } = bindPublication(reviewed);
  const published = await create()();
  assert.equal(published.status, 'internal_qa_summary_verified_not_for_delivery');
  assert.equal(usage().source_read, 236);
  assert.equal(sends.length, 3);
  checkOfficeTotals(sends[2], 25, 25, 25);
  assert.doesNotMatch(sends[2], /C-0001|class="call-detail"/);
  assert.equal(sha256(await openPublished(published, async signal => assert.ok(!signal.aborted))()), published.documentSha256);
  assert.equal(state.messages.length, 25);
});

testOfficeArchive('manual Stop archives all 24 office receipts within the original budget and rejects a broken pair', async (t, journey) => {
  const state = privateMail(t);
  const { f, control, restoration } = journey;
  const { store } = f.host;
  store.authorizationRows = store.authorizationRows.map((row, i) => Object.freeze({ ...row, ROWID: String(9001 + i) }));
  const calls = Array.from({ length: 24 }, (_, i) => i + 1);
  for (const index of calls) {
    const box = await officeMailbox(t, { state, index, journey });
    await box.check({ ack: true });
  }
  await control().holdAdmissions();
  seedOperatorRollback(f);
  f.clock.value += 1000;
  const input = { ...inventoryInput(f, calls), manualRestoration: restoration };
  const observed = await createRuntimeService({ ...f.host, telnyxTerminal: input }).observeManualRestoration();
  assert.equal(observed.connectedCalls, 24);
  assert.equal(observed.office.received, 24);
  const { draft, cohort } = await officeReport(f, calls, input, observed);
  const archive = await archiveFixture(draft);
  const { drive, sends, stages, runs, execute, usage } = archive;
  // The previous reader still works for a single inspection. Three full
  // passes plus approvals would exceed the fixed archive budget.
  const pair = store.queryTelnyxReportAuthorizationPair;
  delete store.queryTelnyxReportAuthorizationPair;
  const budget = packetBudget();
  try {
    await createTelnyxPrivatePacketReader(archive.input.packet)({ budget });
    assert.equal(budget.snapshot().source_read, 80);
    await assert.rejects(execute(), draftHeld);
    assert.equal(stages.length + sends.length + runs.rows.size + drive.uploads.length, 0);
  } finally { budget.close(); }
  for (const [failAt, mode] of [[1, 'incomplete'], [1, 'foreign'], [2, 'incomplete'], [2, 'foreign'],
    [1, 'replaced'], [2, 'replaced'], [6, 'replaced']]) {
    let reads = 0;
    store.queryTelnyxReportAuthorizationPair = async (...args) => {
      reads++;
      const [authorization, activation] = await pair(...args);
      if (reads !== failAt) return [authorization, activation];
      if (mode === 'replaced') return [authorization, { ...activation, ROWID: '390001' }];
      return mode === 'incomplete' ? [authorization]
        : [authorization, { ...activation, DEPLOYMENT_ID: 'telnyx_dev_v1_other' }];
    };
    await assert.rejects(execute(), draftHeld);
    assert.equal(reads, failAt);
    assert.equal(stages.length + sends.length + runs.rows.size + drive.uploads.length, 0);
  }
  store.queryTelnyxReportAuthorizationPair = pair;
  assert.equal((await execute()).status, 'private_review_archive_verified_not_for_delivery');
  assert.equal(usage().source_read, 237);
  assert.equal(usage().analytics_read, 18);
  assert.equal(drive.uploads.length, 2);
  assert.equal(sends.length, 2);
  for (const html of sends) checkOfficeTotals(html, 24, 24, 24);
  assert.match(sends[1], /Stopped by Sylvara/);
  assert.equal(sends[1].split('<section class="call-detail">').length - 1, 24);
  // One approved grouping read per source pass uses the remaining
  // three reads. Nothing in this run may increase the shared ceiling.
  const { evidence, approved } = opportunityGroup(f, cohort, draft.finalReadbackDigest);
  const grouped = await archiveFixture({ ...draft, ...approved(evidence) });
  assert.equal((await grouped.execute()).status, 'private_review_archive_verified_not_for_delivery');
  assert.equal(grouped.usage().source_read, 240);
  assert.equal(grouped.usage().analytics_read, 18);
  assert.equal(grouped.sends.length, 2);
  for (const html of grouped.sends) checkOfficeTotals(html, 24, 24, 24);
  assert.match(grouped.sends[0], />1<\/div><div class="label">Reviewed opportunity groups/);
  assert.equal(state.messages.length, 24);
});

test('office inbox separates signed acknowledgment from acceptance and callback intent in display order', async t => {
  const state = privateMail(t);
  const journey = stopFixture({ approvedZip: true, requestKindRequired: true });
  const { f } = journey;
  const first = await officeMailbox(t, { state, journey, lost: true,
    intake: { customerType: 'existing', requestedAction: 'information' } });
  await first.check({ ack: true });
  const second = await officeMailbox(t, { state, journey, index: 2 });
  await second.check();
  await f.connected(3);
  await intakeService(f, dispositionInput(f, 3,
    { shared: { outcome: 'spam', officeFollowUp: 'none' } })).recordDisposition();
  await f.connected(4);
  await intakeService(f, dispositionInput(f, 4)).recordDisposition();
  await expire(f);
  // Reverse the admission journal relative to the displayed calls.
  const calls = [1, 2, 3, 4];
  const { draft } = await officeReport(f, calls, inventoryInput(f, [4, 3, 2, 1], calls));
  const { result } = await preview(draft);
  checkOfficeTotals(result.html, 2, 1, 1);
  assert.ok(result.html.includes('Calls requesting a callback (1)'));
  const records = result.html.split('<section class="call-detail">').slice(1);
  assert.equal(records.length, 4);
  assert.match(records[0], /Callback requested<\/th><td>No/);
  assert.match(records[0], /Office alert<\/th><td>Unknown/);
  assert.match(records[0], /Office Acknowledgment<\/th><td>Verified/);
  assert.match(records[1], /Callback requested<\/th><td>Yes/);
  assert.match(records[1], /Office alert<\/th><td>Provider accepted/);
  assert.match(records[1], /Office Acknowledgment<\/th><td>Unknown/);
  assert.match(records[2], /Outcome<\/th><td>Spam/);
  assert.match(records[2], /Inbox Receipt<\/th><td>Unknown/);
  assert.match(records[2], /Office Acknowledgment<\/th><td>Unknown/);
  assert.match(records[3], /Outcome<\/th><td>Caller Abandoned/);
  assert.match(records[3], /Flagged for Office Follow-Up<\/th><td>Yes/);
  assert.match(records[3], /Callback requested<\/th><td>No/);
  assert.match(records[3], /Inbox Receipt<\/th><td>Unknown/);
  assert.match(records[3], /Office Acknowledgment<\/th><td>Unknown/);
  assert.match(records[3], /Completed Follow-Up<\/th><td>Unknown/);
  for (const record of records.slice(0, 2)) {
    assert.match(record, /Inbox Receipt<\/th><td>Verified/);
    assert.match(record, /Completed Follow-Up<\/th><td>Unknown/);
  }
  assert.equal(state.messages.length, 2);
});

test('office inbox still requires each genuine request when a separate abandoned call needs review', async t => {
  const journey = stopFixture({ approvedZip: true, requestKindRequired: true });
  const { f } = journey;
  const first = await officeMailbox(t, { journey });
  await first.check();
  // The second request has no send or arrival. The third call has a
  // review flag but cannot generate an alert for a nonexistent request.
  await officeFixture({}, { journey, index: 2 });
  await f.connected(3);
  await intakeService(f, dispositionInput(f, 3)).recordDisposition();
  await expire(f);
  const input = inventoryInput(f, [1, 2, 3]);
  const proof = await inventory(f, input);
  assert.equal(proof.office.received, 1);
  await assert.rejects(preparation(f, input, proof.inventoryDigest).prepareReportSources(), evidenceHeld);
  assert.equal(first.state.messages.length, 1);
});

test('office inbox resolves a lost send reply after closure without inventing acceptance or a human action', async t => {
  const { check, f, state, arrived, message, messageId, access } = await officeMailbox(t, { lost: true, stopped: true });
  const input = inventoryInput(f, [1]);
  const pending = await inventory(f, input);
  assert.equal(pending.office.uncertain, 1);
  const receipt = await check();
  assert.deepEqual(receipt, { status: 'OfficeReceiptVerified', providerAccepted: false,
    receivedAt: arrived, acknowledgedAt: null });
  assert.deepEqual(await check(), receipt);
  const verified = await inventory(f, input);
  assert.deepEqual(verified.office, { pendingReview: 0, uncertain: 0, providerAccepted: 0, received: 1, acknowledged: 0 });
  assert.notEqual(verified.inventoryDigest, pending.inventoryDigest);
  const { draft } = await officeReport(f, [1], input);
  checkOfficeTotals((await preview(draft)).result.html, 1, 'Unknown', 'Unknown');
  // The synthetic import advanced past the first reader grant. A separate
  // signed action requires its own current reader window on the same claim.
  await assert.rejects(check({ ack: true }), evidenceHeld);
  Object.assign(access, { opensAt: f.clock.value, expiresAt: f.clock.value + 60000 });
  const acknowledged = await check({ ack: true });
  assert.deepEqual(acknowledged, { ...receipt, acknowledgedAt: arrived });
  assert.deepEqual(await check({ ack: true }), acknowledged);
  const final = await inventory(f, input);
  assert.notEqual(final.inventoryDigest, verified.inventoryDigest);
  assert.deepEqual(final.office, { ...verified.office, acknowledged: 1 });
  await assert.rejects(preview(draft), draftHeld);
  const rows = f.receipts.filter(r => ['telnyx_office_inbox', 'telnyx_office_ack'].includes(r.RECEIPT_KIND));
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /@|callerName|callbackNumber|Water heater/);
  assert.ok(!JSON.stringify(rows).includes(messageId));
  assert.ok(!JSON.stringify(rows).includes(message.content));
  assert.equal(state.messages.length, 1);
  assert.equal(state.lookups, 1);
  rows[0].ROWID = '987654';
  await assert.rejects(inventory(f, input), evidenceHeld);
});

test('office inbox holds a different message, reader, original claim or lost permission without sending', async t => {
  const box = await officeMailbox(t);
  const { check, access, message, f, state, reads } = box;
  const pristine = { ...access };
  for (const change of [{ dedicated: false }, { forwardingDisabled: false }, { claimRow: '9999' },
    { recipient: 'wrong@example.invalid' }, { scope: 'ZohoMail.messages.ALL' }]) {
    Object.assign(access, change);
    await assert.rejects(check(), evidenceHeld);
    Object.assign(access, pristine);
  }
  assert.equal(reads(), 0);
  const original = message.content;
  message.content += ' altered';
  await assert.rejects(check(), evidenceHeld);
  message.content = original;
  box.onRead = () => { box.withdrawn = true; };
  await assert.rejects(check(), evidenceHeld);
  assert.equal(f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_inbox').length, 0);
  box.onRead = undefined;
  box.withdrawn = false;
  await assert.rejects(check({ overrides: { auditor: f.host.store } }), evidenceHeld);
  const receipt = await check();
  assert.equal(receipt.providerAccepted, true);
  assert.equal(receipt.acknowledgedAt, null);
  assert.equal(state.messages.length, 1);
});

test('a dispute arriving during the last independent office lookup vetoes a new receipt', async t => {
  const box = await officeMailbox(t);
  const { f, check, state } = box;
  const store = f.host.store;
  const unique = store.unique.bind(store);
  let contested, late = false;
  // The original event key is opaque. Identify the empty dispute lookup
  // by constructing it with the same private deployment binding.
  const { binding, admissionRef } = f.candidate();
  const key = 'tel_' + require('../lib/security').keyedDigest(f.host.config.eventSecret,
    purpose + '/intake-dispute', [binding.accountRef, admissionRef]);
  store.unique = async (table, field, value) => {
    if (value === key && contested) return { EVENT_KEY: key };
    return unique(table, field, value);
  };
  state.onRead = row => {
    if (late && row?.RECEIPT_KIND === 'telnyx_office_claim') contested = true;
    return row;
  };
  box.onRead = () => { late = true; };
  await assert.rejects(check(), evidenceHeld);
  assert.equal(contested, true);
  assert.equal(f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_inbox').length, 0);
});

test('office inbox acknowledgment requires a separate signed action for that exact arrival', async t => {
  const box = await officeMailbox(t);
  const { check, f, state, arrived } = box;
  for (const action of [{ acknowledgedAt: arrived - 1 }, { status: 'read' }, { arrival: id('different mailbox') },
    { action: 'missing' }, { challenge: id('replay') }, { acknowledgedAt: arrived + 10000 }]) {
    box.action = action;
    await assert.rejects(check({ ack: true }), evidenceHeld);
    assert.equal(f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_ack').length, 0);
  }
  assert.equal(f.receipts.filter(r => r.RECEIPT_KIND === 'telnyx_office_inbox').length, 1);
  assert.equal(state.messages.length, 1);
});

test('office Mail keeps a separate closed history and holds missing, ambiguous or replaced owners', async t => {
  const state = privateMail(t);
  for (const stage of ['pendingReview', 'uncertain', 'providerAccepted']) {
    const { f, first, send } = await mailFixture(state);
    state.lost = stage === 'uncertain';
    if (stage !== 'pendingReview') await send(first);
    await expire(f);
    const input = inventoryInput(f, [1]);
    const result = await inventory(f, input);
    assert.equal(result.connectedCalls, 1);
    assert.deepEqual(result.office, { pendingReview: 0, uncertain: 0, providerAccepted: 0,
      received: 0, acknowledged: 0, [stage]: 1 });
    assert.doesNotMatch(JSON.stringify(result), /callbackNumber|office_approved|@|callerName|permit|attempt/);
    assert.deepEqual(await inventory(f, input), result);
    const pending = intakeService(f, { ...input, prepareForInventoryDigest: result.inventoryDigest });
    await assert.rejects(pending.prepareReportSources(), evidenceHeld);
    if (stage === 'providerAccepted') {
      const [owner] = officeRows(f);
      const original = owner.ROWID;
      owner.ROWID = '777777';
      await assert.rejects(inventory(f, input), evidenceHeld);
      owner.ROWID = original;
      const accepted = f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_office_accepted');
      accepted.PAYLOAD_FINGERPRINT = id('replacement');
      await assert.rejects(inventory(f, input), evidenceHeld);
    }
  }
});

test('office Mail detects a receipt change during a signed inventory lookup', async t => {
  const state = privateMail(t);
  const { f, first, send } = await mailFixture(state);
  await send(first);
  await expire(f);
  const input = inventoryInput(f, [1]);
  const read = input.readTerminalInventory;
  input.readTerminalInventory = async (...args) => {
    f.receipts.find(row => row.RECEIPT_KIND === 'telnyx_office_accepted').ROWID = '999999';
    return read(...args);
  };
  await assert.rejects(inventory(f, input), evidenceHeld);
});

test('office handoff reopens one private urgent draft across workers without a send or a second count', async () => {
  const { f, prepare, details, refs } = await officeFixture({ urgency: 'urgent' });
  const original = structuredClone(f.calls);
  const [a, b] = await Promise.all([prepare(), prepare()]);
  assert.deepEqual(a, { status: 'OfficeReviewPending', urgency: 'urgent', callbackRequested: true });
  assert.deepEqual(a, b);
  const first = await takeOfficeDraft(a);
  await assert.rejects(takeOfficeDraft(a), evidenceHeld);
  await assert.rejects(takeOfficeDraft(structuredClone(b)), evidenceHeld);
  assert.deepEqual(await takeOfficeDraft(b), first);
  assert.equal(first.recipient, 'a@example.invalid');
  for (const value of ['Terry Example', 'Recipient A', 'Water heater leaking &lt;near sink&gt;', '66215',
    details.callbackNumber, 'urgent', 'America/Chicago', 'No dispatch']) assert.ok(first.content.includes(value), value);
  assert.equal(officeRows(f).length, 1);
  const stored = JSON.stringify([f.receipts, f.calls, a]);
  for (const value of [...Object.values(details), first.recipient, refs.callbackRef, refs.requestRef]) {
    if (value) assert.equal(stored.includes(value), false);
  }
  assert.deepEqual(f.calls, original);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  await expire(f);
  assert.deepEqual(await takeOfficeDraft(await prepare()), first);
  assert.equal(officeRows(f).length, 1);
});

test('office handoff keeps one request owner across different calls and changed details', async () => {
  const { f, details, refs, prepare } = await officeFixture();
  await prepare();
  await f.connected(2);
  f.clock.value += 1000;
  const candidate = f.candidate(2);
  const [{ facts: connection }] = await candidate.readTerminal();
  const context = { scope: id(canonicalJson(candidate.binding)), admissionDigest: connection.admissionDigest,
    terminalDigest: id(canonicalJson(connection)), confirmedAt: connection.connectedAt + 500 };
  const newer = { ...details, issueSummary: 'Updated water heater problem', callbackNumber: '+12025550107' };
  const second = { ...officeReferences(context, newer), requestKind: refs.requestKind };
  assert.notEqual(second.callbackRef, refs.callbackRef);
  const duplicate = intakeInput(f, 2, { intake: second, confirmation: second });
  await assert.rejects(intakeService(f, duplicate).recordIntake(), evidenceHeld);
  assert.equal(second.requestRef, refs.requestRef);
  assert.notEqual(officeReferences({ ...context, scope: id('other') }, newer).requestRef, refs.requestRef);
  assert.notEqual(officeReferences(context, { ...newer, nonce: id('different') }).requestRef, refs.requestRef);
  assert.equal(f.deployment.HANDLED_COUNT, 2);
  assert.equal(requestOwners(f).length, 1);
  assert.equal(officeRows(f).length, 1);
  assert.equal(f.calls[1].OUTCOME, 'unresolved');
});

test('office handoff distinguishes an office review from permission to call back', async () => {
  const { prepare, details } = await officeFixture({ customerType: 'existing', requestedAction: 'information' });
  const pending = await prepare();
  assert.equal(pending.callbackRequested, false);
  const { content } = await takeOfficeDraft(pending);
  assert.match(content, /No callback was requested/);
  assert.doesNotMatch(content, /arrange human follow-up|Development callback request|Confirmed callback number/);
  assert.equal(content.includes(details.callbackNumber), false);
  const general = await officeFixture({ requestedAction: 'information' });
  await assert.rejects(general.prepare(), evidenceHeld);
  assert.equal(officeRows(general.f).length, 0);
});

test('office handoff holds missing intake, wrong details, stale lookups and conflicting sources', async () => {
  const missing = await officeFixture({}, { record: false });
  await assert.rejects(missing.prepare(), evidenceHeld);
  assert.equal(intakeReceipts(missing.f).length, 0);
  const { f, prepare, details, inputs } = await officeFixture();
  for (const readOfficeRequest of [async () => [], async () => { throw new Error('restricted data'); },
    async () => [{ challenge: id('old'), details }],
    async ref => [1, 2].map(() => ({ challenge: ref.challenge, details })),
    ...[{ callbackNumber: '+12025550107' }, { callerName: 'Another' }, { issueSummary: 'Replacement' },
      { specificPersonRequested: 'Jordan' }, { nonce: id('another') }, { recipient: 'b@example.invalid' }]
      .map(change => async ref => [{ challenge: ref.challenge, details: { ...details, ...change } }])]) {
    await assert.rejects(prepare({ readOfficeRequest }), evidenceHeld);
  }
  assert.throws(() => prepare({ readOfficeRequest: inputs.readIntake }), evidenceHeld);
  assert.equal(officeRows(f).length, 0);
  const pending = await prepare();
  await assert.rejects(intakeService(f, intentInput(f, 1, 'new_service_request')).recordIntake(), evidenceHeld);
  assert.equal(disputes(f).length, 1);
  await assert.rejects(takeOfficeDraft(pending), evidenceHeld);
  await assert.rejects(prepare(), evidenceHeld);
  assert.equal(officeRows(f).length, 1);
});

test('office handoff reconciles a lost insert reply and withholds changed or stopped work', async () => {
  const { f, prepare, control } = await officeFixture();
  const { store } = f.host;
  const insert = store.insertUnique.bind(store);
  let writes = 0;
  store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].RECEIPT_KIND === 'telnyx_office') {
      writes++;
      throw new Error('lost reply');
    }
    return result;
  };
  await prepare();
  f.clock.value++;
  const pending = await prepare();
  assert.equal(writes, 1);
  await control().holdAdmissions();
  await assert.rejects(takeOfficeDraft(pending), evidenceHeld);
  await assert.rejects(prepare(), evidenceHeld);
  assert.equal(writes, 1);
  const changed = await officeFixture();
  const draft = await changed.prepare();
  changed.details.callbackNumber = '+12025550107';
  await assert.rejects(takeOfficeDraft(draft), evidenceHeld);
  assert.equal(changed.f.rows('NOTIFICATION_TABLE').length, 0);
});

test('office handoff withholds a draft when a signed correction lands during the final Stop lookup', async () => {
  const { f, prepare } = await officeFixture();
  const pending = await prepare();
  const { store } = f.host;
  const query = store.queryBounded.bind(store);
  let stops = 0;
  store.queryBounded = async (...args) => {
    const rows = await query(...args);
    if (args[5]?.RECEIPT_KIND === 'telnyx_operator_stop' && ++stops === 2) {
      await assert.rejects(intakeService(f, intentInput(f, 1, 'new_service_request')).recordIntake(), evidenceHeld);
    }
    return rows;
  };
  await assert.rejects(takeOfficeDraft(pending), evidenceHeld);
  assert.equal(disputes(f).length, 1);
  assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
});

test('office handoff rejects sensitive data before issuing protected references', () => {
  const context = { scope: id('scope'), admissionDigest: id('admission'), terminalDigest: id('terminal'), confirmedAt: NOW };
  const details = { nonce: id('synthetic'), callerName: 'Sample', callbackNumber: '+12025550109',
    issueSummary: 'Water heater problem', specificPersonRequested: null };
  for (const change of [{ callbackNumber: '+378282246310005' }, { issueSummary: 'password is abcd' },
    { issueSummary: 'Call 202 555 0107' }, { callerName: 'A\nB' }]) {
    assert.throws(() => officeReferences(context, { ...details, ...change }), evidenceHeld);
  }
});

test('office handoff does not expose a stale owner, changed destination or mismatched request receipt', async () => {
  for (const change of ['expired', 'destination', 'owner', 'pending', 'withdrawn', 'activation', 'deployment']) {
    const { f, prepare, readOfficeRequest } = await officeFixture();
    let reads = 0;
    const pending = await prepare({ readOfficeRequest: async (...args) => {
      reads++;
      return readOfficeRequest(...args);
    } });
    const priorReads = reads;
    if (change === 'destination') {
      const [version] = f.rows('CONFIGURATION_VERSION_TABLE');
      const original = JSON.parse(version.CONFIGURATION_JSON);
      original.notificationRecipient.email = 'b@example.invalid';
      version.CONFIGURATION_JSON = JSON.stringify(original);
    } else if (change === 'expired') f.clock.value += f.host.config.maxSignatureAgeMs + 1;
    else if (change === 'owner') requestOwners(f)[0].ROWID = '91919';
    else if (change === 'pending') officeRows(f)[0].ROWID = '81818';
    else if (change === 'activation') {
      f.host.store.authorizationRows = structuredClone(f.host.store.authorizationRows);
      changeVerifiedActivation(f);
    }
    else if (change === 'deployment') f.deployment.ROWID = '71717';
    else f.deployment.GO_LIVE_APPROVAL_STATUS = 'Revoked';
    await assert.rejects(takeOfficeDraft(pending), undefined, change);
    if (change === 'expired') assert.equal(reads, priorReads);
    assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  }
});

// Synthetic persisted lifecycle evidence from the separate rollback authority.
// No call to the Retell controller and no replacement for native qualification.
function seedOperatorRollback(f) {
  const { deployment: row, host: { config, store } } = f;
  const { authorizationEventSecret: secret, environment, sourceRevision } = config;
  const activation = JSON.parse(store.authorizationRows.find(a => a.EVENT_KEY === row.ACTIVATION_EVENT_KEY)
    .EVENT_DATA_JSON);
  const { dealId, journeyId, deploymentId, configurationVersionId } = activation.controlBinding;
  const command = { dealId, journeyId, deploymentId, configurationVersionId,
    idempotencyKey: '00000000-0000-4000-8000-000000000005', reason: 'operator_requested' };
  const serialized = JSON.stringify({ schemaVersion: 1, action: 'rollback_claim', ...command });
  const at = new Date(++f.clock.value).toISOString();
  const claim = {
    ROWID: String(store.nextRowId++), DEPLOYMENT_ID: deploymentId, CONFIGURATION_VERSION_ID: configurationVersionId,
    EVENT_KEY: 'rollback_claim_' + keyedDigest(secret, 'revenue-desk-rollback-claim-key-v1',
      [environment, sourceRevision, deploymentId]),
    PAYLOAD_FINGERPRINT: keyedDigest(secret, 'revenue-desk-rollback-claim-v1', [environment, sourceRevision, serialized]),
    EVENT_DATA_JSON: serialized, EVENT_TYPE: 'rollback_claim', RECEIPT_KIND: 'control_claim',
    STATUS: 'Completed', LAST_ERROR_CODE: null, RECEIPT_VERSION: 1, SOURCE_ENVIRONMENT: environment,
    SOURCE_REVISION: sourceRevision, RECEIVED_AT: at, PROCESSED_AT: at,
  };
  const counters = ['HANDLED_COUNT', 'COUNTED_CALL_KEYS_JSON', 'COUNT_VERSION', 'UPDATED_AT',
    'REPORT_RECONCILIATION_STATUS', 'REPORT_RECONCILIATION_VERSION'];
  const controlDigest = () => 'control_' + keyedDigest(secret, 'revenue-desk-route-control-state-v1',
    [JSON.stringify(Object.fromEntries(DEPLOYMENT_CAS_FIELDS.filter(k => !counters.includes(k)).map(k => [k, row[k] ?? null])))]);
  const event = {
    AUTHORIZATION_EVENT_ID: 'approval_' + keyedDigest(secret, 'revenue-desk-route-control-idempotency-v1',
      ['rollback', command.idempotencyKey]),
    EVENT_SCHEMA_VERSION: 1, ACTION: 'revoke', DECISION: 'Revoked', DEPLOYMENT_ID: deploymentId,
    CONFIGURATION_VERSION_ID: configurationVersionId, ROUTE_FINGERPRINT: row.APPROVED_ROUTE_FINGERPRINT,
    OPERATOR_ID_HASH: activation.operatorIdHash, INTENT_FINGERPRINT: id(serialized), EVIDENCE_REVISION: sourceRevision,
    EVIDENCE_OBSERVED_AT: at, EXPECTED_DEPLOYMENT_VERSION: row.COUNT_VERSION, CAPACITY_REMAINING_AT_DECISION: 0,
    PREVIOUS_EVENT_HASH: activation.eventHash, DECIDED_AT: at,
  };
  event.EVENT_HASH = authorizationEventHash(secret, event);
  const deploymentControlPrestateDigest = controlDigest();
  Object.assign(row, { TEST_STATUS: 'Stopped', GO_LIVE_APPROVAL_STATUS: 'Revoked', STOP_REASON: command.reason,
    STOPPED_AT: at, UPDATED_AT: at, COUNT_VERSION: row.COUNT_VERSION + 1 });
  const revocation = authorizationReceiptRow(event, { sourceRevision, environment, eventChainSecret: secret,
    controlBinding: { schemaVersion: 1, action: 'rollback', ...command, deploymentControlPrestateDigest,
      deploymentControlPoststateDigest: controlDigest() } });
  f.receipts.push(claim, { ...revocation, ROWID: String(store.nextRowId++) });
}

async function pendingHandoff(size = 1, { noIntake = false, holdStop = false, manualStop = false } = {}) {
  const { f, automatic, control, restoration, readRestoration, cutoffInput } = stopFixture({ approvedZip: true });
  const { config, store } = f.host;
  const refs = Array.from({ length: size }, (_, i) => i + 1);
  for (const i of refs) {
    await f.connected(i);
    f.clock.value += 1000;
    if (!noIntake) await intakeService(f, intakeInput(f, i)).recordIntake();
  }
  let stop;
  if (holdStop) {
    await control().holdAdmissions();
    stop = f.receipts.pop(); // Simulate a pre-expiry Stop committing late.
  }
  if (manualStop) {
    await control().holdAdmissions();
    seedOperatorRollback(f);
  } else {
    f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
    const env = Object.fromEntries(Object.entries(f.env).filter(([key]) =>
      !key.startsWith('CRM_BILLING_') && key !== 'RETELL_WEBHOOK_API_KEY' && key !== 'RETELL_SIGNATURE_MAX_AGE_MS'));
    const isolated = () => assert.fail('The cutoff cannot construct other adapters or run the retry scanner.');
    const job = createAutomaticCutoffJobHandler({
      telnyxTerminal: cutoffInput, catalystSdk: f.catalystSdk, environment: env, now: f.host.now,
      artifactSourceRevision: config.sourceRevision, storeFactory: () => store,
      mailFactory: isolated, dispatcherFactory: isolated, serviceFactory: isolated,
    });
    let successes = 0;
    const closure = await job(retryJobRequest(env, { mode: 'automatic_cutoff' }),
      { closeWithSuccess() { successes++; } });
    assert.equal(successes, 1);
    assert.equal(closure.status, 'AutomaticCutoffRestorationRequired');
    assert.equal(closure.connectedCalls, size);
    assert.equal(closure.stopReason, size >= 25 ? 'call_limit_reached' : 'seven_day_limit_reached');
  }
  f.clock.value += 1000;
  const journal = inventoryInput(f, refs);
  const restored = manualStop ? { manualRestoration: restoration } : { automaticRestoration: restoration };
  const { inventoryDigest } = manualStop
    ? await createRuntimeService({ ...f.host, telnyxTerminal: { ...journal, ...restored } }).observeManualRestoration()
    : await automatic(journal).observeAutomaticRestoration();
  const target = config.tables.ANALYTICS_OUTBOX_TABLE;
  const rows = f.rows('ANALYTICS_OUTBOX_TABLE');
  const schema = require('../../../config/datastore-schema.json').tables.find(t => t.api_name === target);
  const columns = schema.columns.map(c => ({
    column_name: c.api_name, is_mandatory: c.mandatory, is_unique: c.unique === true,
    data_type: c.type === 'encrypted_text' ? 'encrypted text' : c.type, max_length: c.max_length ?? 19,
    audit_consent: c.audit_consent === true, search_index_enabled: false,
  }));
  const state = { attempts: 0, approved: true, reservations: 0, sizes: [], metadata: 0 };
  const app = {
    config: Object.freeze({ projectId: config.projectId, environment: 'development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => assert.fail(), datastore: () => ({ table: () => table }),
  };
  const table = {
    identifier: target,
    async getAllColumns() { state.metadata++; state.beforeSend?.(); return columns; },
    insertRow: () => assert.fail('ordinary retrying inserts are forbidden'),
    requester: { app, async send(req) {
      state.attempts++;
      assert.equal(req.method, 'POST');
      assert.equal(req.path, '/table/' + target + '/row');
      assert.equal(req.type, 'raw');
      const chunks = [];
      await state.outboxLogin?.();
      for await (const chunk of req.data) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.equal(req.headers['Content-Length'], String(bytes.length));
      const batch = JSON.parse(bytes);
      state.sizes.push(batch.length);
      for (const candidate of batch.slice(0, state.accepted ?? batch.length)) {
        assert.ok(!rows.some(row => row.OUTBOX_KEY === candidate.OUTBOX_KEY));
        rows.push({ ...candidate, ROWID: String(100 + rows.length) });
      }
      state.onWrite?.();
      if (state.lost === state.attempts) throw new Error('acknowledgment lost');
    } },
  };
  const catalyst = createCatalystStore(app, config);
  store.insertTelnyxOutboxOnce = catalyst.insertTelnyxOutboxOnce;
  store.verifyTelnyxOutbox = catalyst.verifyTelnyxOutbox;
  const valid = ref => state.approved && ref.inventoryDigest === inventoryDigest
    && ref.deploymentId === f.deployment.DEPLOYMENT_ID && ref.projectId === config.projectId
    && ref.sourceRevision === config.sourceRevision && !ref.signal.aborted;
  const reserveBatch = async ref => {
    state.reservations++;
    if (!valid(ref) || state.owner || !/^[a-f0-9]{64}$/.test(ref.batchOwner)) return false;
    state.owner = ref.batchOwner;
    state.onReserve?.();
    return true;
  };
  const service = (changes = {}, readOnly = false) => createRuntimeService({ ...f.host, telnyxTerminal: {
    ...journal, ...restored, enqueueForInventoryDigest: inventoryDigest,
    authorize: async ref => valid(ref) && (!ref.batchOwner || ref.batchOwner === state.owner),
    ...(!readOnly ? { reserveBatch } : {}), ...changes,
  } });
  return { f, rows, state, app, columns, journal, service, stop, restoration, readRestoration, inventoryDigest };
}

test('manual restoration requires an independently completed rollback through settled Analytics sources', async () => {
  for (const size of [0, 2]) {
    const { f, rows, service, state, journal, restoration, inventoryDigest } =
      await pendingHandoff(size, { manualStop: true });
    const input = { ...journal, manualRestoration: restoration };
    const observer = createRuntimeService({ ...f.host, telnyxTerminal: input });
    assert.deepEqual(await observer.observeManualRestoration(), { status: 'ManualRestorationObservedReportHeld',
      connectedCalls: size, inFlightOvershoot: 0, inventoryDigest });
    await assert.rejects(inventory(f, journal), evidenceHeld);
    state.lost = 1;
    const queued = await service().enqueueReportSources();
    assert.equal(queued.pending, size + 1);
    assert.deepEqual(await service({}, true).verifyQueuedSources(), queued);
    assert.equal(state.attempts, 1);
    assert.equal(state.reservations, 1);
    const batch = syntheticSync(f);
    assert.equal(await batch.sync(rows), 'Idle');
    const reads = await analyticsFixture(f, batch.tables);
    const settled = await settledSources(f, input, batch.store, reads.read).reconcileSettledSources();
    assert.equal(settled.inventoryDigest, inventoryDigest);
    assert.equal(settled.callbackRequests, size);
    const review = await finalPreparation(f, input, batch.store, reads.read,
      settled.settlementDigest).prepareFinalSources();
    assert.equal(review.crmSummaryCandidate.testStatus, 'Rolled Back');
    assert.equal(review.crmSummaryCandidate.testEndReason, 'Sylvara Stopped');
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'NotRequired');
    assert.equal(f.rows('OPERATION_TABLE').length + f.rows('NOTIFICATION_TABLE').length, 0);

    // Only the fixture imports the final and supplies the independently
    // read closed Deal. The draft itself has no delivery or write path.
    const source = await importFinal(f, { input, batch }, review);
    const { finalReadbackDigest } = await source.review().reconcileFinalSources();
    let observations = 0;
    const draft = { ...source.draft, finalReadbackDigest, inventory: { ...input, manualRestoration: {
      ...restoration, readRestoration: (reference, signal) => {
        assert.ok(signal instanceof AbortSignal && !signal.aborted);
        observations++;
        return restoration.readRestoration(reference);
      },
    } } };
    const before = structuredClone([f.host.store.rows, batch.store.rows, batch.submissions, batch.store.checkpoints]);
    const { result, used } = await preview(draft);
    assert.equal(observations, 1);
    assert.equal(result.status, 'PrivateDraftHeld');
    assert.match(result.html, /Private Review Draft - Not for delivery/);
    assert.match(result.html, /Stopped by Sylvara/);
    assert.doesNotMatch(result.html, /telnyx_dev_v1_|call_[0-9a-f]|client_A|400000001|[0-9a-f]{64}/);
    assert.ok(result.html.includes('callback (' + size + ')'));
    assert.equal(used.checkpoint_write + used.workdrive_write + used.report_run_write, 0);
    assert.deepEqual([f.host.store.rows, batch.store.rows, batch.submissions, batch.store.checkpoints], before);
    await assert.rejects(preview({ ...draft, inventory: { ...input, manualRestoration: {
      ...restoration, readRestoration: input.readTerminalInventory,
    } } }), draftHeld);
    const completion = source.deal.Rollback_Completed_At;
    source.deal.Rollback_Completed_At = null;
    await assert.rejects(preview(draft), draftHeld);
    source.deal.Rollback_Completed_At = completion;
    f.receipts.find(r => r.RECEIPT_KIND === 'telnyx_operator_stop').ROWID = '999';
    await assert.rejects(preview(draft), draftHeld);
  }
});

test('manual restoration never replaces automatic closure, an unresolved admission or a prior observation', async () => {
  const { f, control, automatic, restoration, readRestoration } = stopFixture({ approvedZip: true });
  await f.admit();
  f.clock.value += 1500;
  await control().holdAdmissions();
  let cached;
  await control({ readRestoration: async ref => cached = await readRestoration(ref) }).observeRestoration();
  const journal = inventoryInput(f, [1]);
  const observe = (changes = {}) => createRuntimeService({ ...f.host, telnyxTerminal: {
    ...journal, manualRestoration: { ...restoration, ...changes },
  } }).observeManualRestoration();
  await assert.rejects(observe(), evidenceHeld);
  seedOperatorRollback(f);
  await assert.rejects(observe(), evidenceHeld);
  await f.run();
  f.clock.value += 1000;
  await intakeService(f).recordIntake();
  assert.equal((await observe()).connectedCalls, 1);
  await assert.rejects(automatic(journal).observeAutomaticRestoration(), evidenceHeld);
  await assert.rejects(observe({ readRestoration: () => cached }), evidenceHeld);
  for (const change of [{ forwarding: 'active' }, { stopRef: id('foreign') }, { originalRoute: id('other') }]) {
    await assert.rejects(observe({ readRestoration: ref => readRestoration(ref, change) }), evidenceHeld);
  }
  const finished = stopFixture();
  await expire(finished.f);
  const reader = createRuntimeService({ ...finished.f.host, telnyxTerminal: {
    ...inventoryInput(finished.f), manualRestoration: finished.restoration,
  } });
  await assert.rejects(reader.observeManualRestoration(), evidenceHeld);
});

test('manual restoration checks connection against Stop even when revocation follows later', async t => {
  for (const [label, delay, connected, allowed] of [
    ['connected a millisecond before Stop and hung up later', 1001, true, true],
    ['connected exactly at Stop', 1000, true, false],
    ['connected a millisecond after Stop', 999, true, false],
    ['hung up after Stop without connecting', 999, false, true],
  ]) await t.test(label, async () => {
    const { f, control, restoration } = stopFixture({ approvedZip: true });
    await f.admit();
    f.clock.value += delay;
    await control().holdAdmissions();
    f.clock.value += 1000;
    seedOperatorRollback(f);
    await f.run(1, connected ? {} : { ended: disconnected });
    if (connected) {
      assert.ok(Date.parse(f.calls[0].ENDED_AT) > Date.parse(f.deployment.STOPPED_AT));
      f.clock.value += 1000;
      await intakeService(f).recordIntake();
    }
    const journal = connected ? inventoryInput(f, [1]) : disconnectJournal(f, [1]);
    let observations = 0;
    const reader = createRuntimeService({ ...f.host, telnyxTerminal: {
      ...journal, manualRestoration: { ...restoration, readRestoration: ref => {
        observations++;
        return restoration.readRestoration(ref);
      } },
    } });
    if (allowed) assert.equal((await reader.observeManualRestoration()).connectedCalls, Number(connected));
    else await assert.rejects(reader.observeManualRestoration(), evidenceHeld);
    assert.equal(observations, Number(allowed));
    assert.equal(f.deployment.HANDLED_COUNT, Number(connected));
    assert.equal(f.calls.length, Number(connected));
    assert.equal(f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  });
});

test('manual restoration holds seals tied with or later than a delayed hold even before final revocation', async () => {
  for (const delay of [0, 1]) for (const hangup of [false, true]) {
    const { f, control, restoration } = stopFixture();
    // The decision predates Stop. Its durable seal commits only while
    // the hold write is in flight, before the separate rollback decision.
    f.clock.value += 5;
    const insert = f.host.store.insertUnique.bind(f.host.store);
    f.host.store.insertUnique = async (...args) => {
      if (args[2].RECEIPT_KIND === 'telnyx_operator_stop') {
        f.clock.value += delay;
        await f.admit();
      }
      return insert(...args);
    };
    await control().holdAdmissions();
    f.clock.value += 2000;
    seedOperatorRollback(f);
    await f.run(1, hangup ? { ended: disconnected } : {});
    assert.equal(f.deployment.HANDLED_COUNT, hangup ? 0 : 1);
    const journal = hangup ? disconnectJournal(f, [1]) : inventoryInput(f, [1]);
    let observed = false;
    const reader = createRuntimeService({ ...f.host, telnyxTerminal: {
      ...journal, manualRestoration: { ...restoration, readRestoration: ref => {
        observed = true;
        return restoration.readRestoration(ref);
      } },
    } });
    await assert.rejects(reader.observeManualRestoration(), evidenceHeld);
    assert.equal(observed, false);
  }
});

test('completed rollback history without a hold remains reviewable but cannot authorize restoration', async () => {
  const { f, automatic, restoration } = stopFixture();
  seedOperatorRollback(f);
  const historical = await inventory(f);
  assert.equal(historical.status, 'InventoryVerifiedReportHeld');
  await assert.rejects(preparation(f, inventoryInput(f), historical.inventoryDigest).prepareReportSources(), evidenceHeld);
  let reads = 0;
  await assert.rejects(reportSources(f, inventoryInput(f), async () => { reads++; }).reconcileReportSources(), evidenceHeld);
  assert.equal(reads, 0);
  await assert.rejects(automatic().observeAutomaticRestoration(), evidenceHeld);
  const reader = createRuntimeService({ ...f.host, telnyxTerminal: {
    ...inventoryInput(f), manualRestoration: restoration,
  } });
  await assert.rejects(reader.observeManualRestoration(), evidenceHeld);
});

test('a final read that predates the fresh route observation cannot confirm settlement', async () => {
  const { f, rows, service, journal, restoration } = await pendingHandoff(0, { manualStop: true });
  await service().enqueueReportSources();
  const batch = syntheticSync(f);
  await batch.sync(rows);
  const reads = await analyticsFixture(f, batch.tables);
  const at = f.clock.value;
  let observed = false, reversed = false;
  const input = { ...journal, manualRestoration: { ...restoration, readRestoration(ref) {
    observed = true;
    f.clock.value = at + 100;
    return restoration.readRestoration(ref);
  } } };
  const query = f.host.store.queryBounded.bind(f.host.store);
  f.host.store.queryBounded = (...args) => {
    if (observed && reads.reads.length) {
      reversed = true;
      f.clock.value = at;
    }
    return query(...args);
  };
  await assert.rejects(settledSources(f, input, batch.store, reads.read).reconcileSettledSources(), evidenceHeld);
  assert.ok(reversed);
});

test('manual restoration with missing, inconsistent or replaced owners cannot spend a batch grant', async () => {
  for (const alter of [
    (f, hold) => f.receipts.splice(f.receipts.indexOf(hold), 1),
    (f, hold) => { hold.ROWID = '999'; },
    (f, hold, claim) => { claim.ROWID = '999'; },
    (f, hold, claim) => { claim.ROWID = hold.ROWID; },
    (f, hold, claim) => { claim.RECEIVED_AT = f.deployment.ACTUAL_START_AT; },
    (f, hold, claim) => { claim.PROCESSED_AT = new Date(f.clock.value + 1).toISOString(); },
    (f, hold, claim) => { claim.STATUS = 'Prepared'; },
    (f, hold, claim) => { claim.PAYLOAD_FINGERPRINT = id('changed'); },
    f => { f.receipts.find(r => r.EVENT_TYPE === 'revoke').PAYLOAD_FINGERPRINT = id('foreign'); },
    f => { f.deployment.GO_LIVE_APPROVAL_STATUS = 'Approved'; },
  ]) {
    const { f, rows, state, service, restoration } = await pendingHandoff(0, { manualStop: true });
    assert.throws(() => service({ automaticRestoration: restoration }), evidenceHeld);
    alter(f, f.receipts.find(r => r.RECEIPT_KIND === 'telnyx_operator_stop'),
      f.receipts.find(r => r.RECEIPT_KIND === 'control_claim'));
    await assert.rejects(service().enqueueReportSources(), error =>
      ['TELNYX_EVIDENCE_HELD', 'REPORT_RECONCILIATION_REQUIRED', 'CONTROL_AUDIT_INVALID'].includes(error.code));
    assert.equal(rows.length + state.reservations + state.attempts, 0);
  }
});

test('manual restoration checks the same owner during reservation and after ambiguous writes', async () => {
  for (const phase of ['onReserve', 'onWrite']) {
    const { f, state, rows, service } = await pendingHandoff(1, { manualStop: true });
    state.lost = 1;
    state[phase] = () => { f.receipts.find(r => r.RECEIPT_KIND === 'telnyx_operator_stop').ROWID = '999'; };
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    assert.equal(state.attempts, phase === 'onWrite' ? 1 : 0);
    assert.equal(rows.length, state.attempts * 2);
    assert.equal(state.reservations, 1);
  }
});

test('a restored cohort stages once through actual outbox ownership and the existing Analytics rollup', async () => {
  for (const count of [0, 2, 25]) {
    const { f, rows, state, service, journal, inventoryDigest } = await pendingHandoff(count);
    state.lost = 1;
    const writer = service();
    await assert.rejects(writer.enqueueReportSources({ rows: [] }), evidenceHeld);
    const result = await writer.enqueueReportSources();
    assert.deepEqual(result, { status: 'AnalyticsSourcesPendingReportHeld', connectedCalls: count,
      pending: count + 1, inFlightOvershoot: 0, inventoryDigest });
    assert.deepEqual(rows.map(row => row.RECORD_TYPE), ['deployment', ...Array(count).fill('call')]);
    const snapshot = structuredClone(rows);
    f.clock.value += 1000;
    await assert.rejects(writer.enqueueReportSources(), evidenceHeld);
    assert.deepEqual(await writer.verifyQueuedSources(), result);
    assert.deepEqual(await service().enqueueReportSources(), result);
    assert.equal(state.attempts, 1);
    assert.deepEqual(state.sizes, [count + 1]);
    assert.equal(state.reservations, 1);
    assert.deepEqual(rows, snapshot);
    const batch = syntheticSync(f);
    assert.equal(await batch.sync(rows), 'Idle');
    const reads = await analyticsFixture(f, batch.tables);
    const settled = await settledSources(f, journal, batch.store, reads.read).reconcileSettledSources();
    assert.equal(settled.callbackRequests, count);
    assert.equal(settled.inventoryDigest, inventoryDigest);
    if (count) assert.equal([...batch.tables.get('daily_metric').values()][0].QUALIFIED_OPPORTUNITIES, count);
    assert.equal(batch.tables.get('final_test_result').size, 0);
    assert.equal(f.rows('OPERATION_TABLE').length + f.rows('NOTIFICATION_TABLE').length, 0);
  }
});

test('a missing handoff reply with zero or partial owners cannot retry on that grant', async () => {
  for (const accepted of [0, 1]) {
    const { rows, state, service } = await pendingHandoff(2);
    state.accepted = accepted;
    state.lost = 1;
    const writer = service();
    await assert.rejects(writer.enqueueReportSources(), { code: 'OUTBOX_WRITE_AMBIGUOUS' });
    await assert.rejects(writer.enqueueReportSources(), evidenceHeld);
    await assert.rejects(service().verifyQueuedSources(), evidenceHeld);
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    assert.equal(state.reservations, 2);
    assert.equal(rows.length, accepted);
    assert.equal(state.attempts, 1);
  }
});

test('a successful transport reply with partial readback still spends the grant', async () => {
  const { rows, state, service } = await pendingHandoff(2);
  state.accepted = 2;
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(rows.length, 2);
  const reader = service({}, true);
  await assert.rejects(reader.verifyQueuedSources(), evidenceHeld);
  assert.equal(state.reservations, 1);
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 1);
  assert.equal(rows.length, 2);
});

test('two cold workers with the same approval can only submit one batch', async () => {
  const { rows, state, service } = await pendingHandoff(2);
  const results = await Promise.allSettled([service().enqueueReportSources(), service().enqueueReportSources()]);
  assert.ok(results.some(r => r.status === 'fulfilled' && r.value.pending === 3));
  assert.equal(state.attempts, 1);
  assert.equal(rows.length, 3);
  assert.equal((await service({}, true).verifyQueuedSources()).pending, 3);
});

function captureOutboxTransport(t, { app, rows }, authenticate) {
  const { Writable } = require('node:stream');
  const { AuthorizedHttpClient } = require('zcatalyst-sdk-node/lib/utils/api-request');
  // Exercise actual SDK framing and retry behavior. No credential or
  // network is used. The table double still supplies the reviewed schema.
  app.credential.getCurrentUserType = app.credential.switchUser = () => 'admin';
  app.authenticateRequest = request => {
    request.origin = 'https://fixture.invalid';
    return authenticate?.();
  };
  app.datastore().table().requester = new AuthorizedHttpClient(app);
  const requests = [];
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  t.mock.method(require('node:http'), 'request', () => assert.fail('unexpected HTTP request'));
  t.mock.method(require('node:https'), 'request', options => {
    requests.push(options);
    const chunks = [];
    return new Writable({
      write(chunk, encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const bytes = Buffer.concat(chunks);
        if (bytes.length) {
          assert.equal(options.headers['Content-Length'], String(bytes.length));
          for (const row of JSON.parse(bytes)) rows.push({ ...row, ROWID: String(100 + rows.length) });
        }
        finish(bytes.length);
        done(Object.assign(new Error('lost reply'), { code: 'ECONNRESET' }));
      },
    });
  });
  return { requests, finished };
}

function physicalReservation(t, phase) {
  const { DatabaseSync } = require('node:sqlite');
  const { Writable } = require('node:stream');
  const { AuthorizedHttpClient } = require('zcatalyst-sdk-node/lib/utils/api-request');
  const { f, journal, inventoryDigest } = phase;
  const { config } = f.host;
  const name = config.tables.EVENT_RECEIPT_TABLE;
  const { columns } = require('../../../config/datastore-schema.json').tables.find(c => c.api_name === name);
  assert.equal(columns.length, 25);
  assert.deepEqual(columns.filter(c => c.unique).map(c => c.api_name), ['EVENT_KEY']);
  assert.equal(columns.find(c => c.api_name === 'EVENT_DATA_JSON').audit_consent, true);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE ' + name + ' (ROWID INTEGER PRIMARY KEY, CREATEDTIME, MODIFIEDTIME, CREATORID, ' +
    columns.map(c => c.api_name + (c.mandatory ? ' NOT NULL' : '') + (c.unique ? ' UNIQUE' : '')).join(', ') + ')');
  const grant = { scope: id(canonicalJson(journal.binding)), inventoryDigest, projectId: config.projectId,
    sourceRevision: config.sourceRevision, deploymentId: f.deployment.DEPLOYMENT_ID,
    outbox: config.tables.ANALYTICS_OUTBOX_TABLE, grantDigest: id('one reviewed grant'), tableHash: id('receipt table'),
    readerHash: id('reader'), writerHash: id('writer') };
  const project = Object.freeze({ projectId: config.projectId, environment: 'Development' });
  const actor = () => ({ strictScope: true, getCurrentUser: () => 'user',
    getCurrentUserType: () => 'user', switchUser: () => 'user' });
  const state = { db, grant, posts: 0, bytes: [], commits: 0, active: true };
  const reader = { config: project, credential: actor(), zcql: () => ({ async executeZCQLQuery(sql) {
    const rows = db.prepare(sql).all().map(row => ({ [name]: { ...row, ROWID: String(row.ROWID),
      RECEIPT_VERSION: String(row.RECEIPT_VERSION) } }));
    state.onRead?.(rows);
    return rows;
  } }) };
  const writer = { config: project, credential: actor(), datastore: () => ({ table(identifier) {
    assert.equal(identifier, name);
    return { identifier, requester: new AuthorizedHttpClient(writer) };
  } }), authenticateRequest(request) {
    request.origin = 'https://fixture.invalid';
    return state.login?.();
  } };
  t.mock.method(require('node:http'), 'request', () => assert.fail('unexpected HTTP request'));
  t.mock.method(require('node:https'), 'request', options => {
    state.posts++;
    assert.equal(options.method, 'POST');
    assert.equal(options.path, '/baas/v1/project/' + config.projectId + '/table/' + name + '/row');
    const chunks = [];
    return new Writable({
      write(chunk, encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const bytes = Buffer.concat(chunks);
        state.bytes.push(bytes.length);
        if (bytes.length && !state.drop) {
          assert.equal(options.headers['Content-Length'], String(bytes.length));
          const [row] = JSON.parse(bytes);
          const fields = Object.keys(row);
          for (const c of columns) if (row[c.api_name] && c.max_length) {
            assert.ok(Buffer.byteLength(row[c.api_name]) <= c.max_length);
          }
          // Separate workers share only the physical uniqueness constraint.
          const result = db.prepare('INSERT INTO ' + name + ' (' + fields.join(',') + ') VALUES (' +
            fields.map(() => '?').join(',') + ') ON CONFLICT(EVENT_KEY) DO NOTHING').run(...Object.values(row)).changes;
          state.commits += result;
          if (result) {
            const stored = db.prepare('SELECT ROWID, PAYLOAD_FINGERPRINT FROM ' + name +
              ' WHERE EVENT_KEY = ?').get(row.EVENT_KEY);
            state.archivedRowId = String(stored.ROWID);
            state.archivedFingerprint = stored.PAYLOAD_FINGERPRINT;
          } else state.losingReceipt = row;
        }
        state.finished?.resolve(bytes.length);
        done(Object.assign(new Error('lost receipt response'), { code: 'ECONNRESET' }));
      },
    });
  });
  state.options = (readOnly = false, settings = {}) => ({
    config, grant, reader, ...(!readOnly ? { writer } : {}), now: () => f.clock.value,
    readAccess(request, signal) {
      assert.equal(signal.aborted, false);
      const proof = { ...request, observedAt: f.clock.value, expiresAt: f.clock.value + 60_000,
        grant: structuredClone(grant), active: state.active, importsHeld: true,
        uniqueEventKey: true, encryptedAudit: true, readerSelectOnly: true,
        ...(request.mode.startsWith('verify') ? { writerDisabled: true, archivedRowId: state.archivedRowId,
          archivedFingerprint: state.archivedFingerprint,
          ...(request.mode === 'verify_final' ? { archivedFinalRowId: state.archivedFinalRowId } : {}) }
          : { writerInsertOnly: true }) };
      state.change?.(proof);
      return proof;
    }, ...settings,
  });
  state.bind = (...args) => createRestoredBatchReservation(state.options(...args));
  return state;
}

async function finalHandoff(t, size = 1, manual = false) {
  const phase = await pendingHandoff(size, { manualStop: manual });
  const { f, rows, state, app, journal, restoration, inventoryDigest } = phase;
  const input = manual ? { ...journal, manualRestoration: restoration } : journal;
  const inventory = manual ? input : { ...journal, automaticRestoration: restoration };
  const sources = await closedSources(f, [], input, { inventoryDigest });
  const prepared = await sources.service.prepareFinalSources();
  const receipt = physicalReservation(t, phase);
  Object.assign(receipt.grant, { grantDigest: id('one separate final grant'),
    settlementDigest: prepared.settlementDigest, finalSourceDigest: prepared.finalSourceDigest });
  state.onWrite = () => {
    const [row] = rows;
    if (row) {
      receipt.archivedFinalRowId = row.ROWID;
      sources.batch.store.rows.push(structuredClone(row));
    }
  };
  const bind = (cold = false, changes = {}) => createRestoredFinalHandoff({
    ...receipt.options(cold), outboxApp: app, runtimeStore: f.host.store, analyticsStore: sources.batch.store,
    inventory, readCompleteScope: sources.reads.read, ...changes,
  });
  return { ...phase, inventory, sources, prepared, receipt, bind };
}

async function summaryHandoff(t, count = 1, manual = false) {
  const phase = await finalHandoff(t, count, manual);
  const { f, app, inventory, sources: { batch }, prepared, receipt } = phase;
  await phase.bind().stageFinal();
  await phase.bind(true).verifyPendingFinal();
  assert.equal(await batch.sync([]), 'Idle');
  const reads = await analyticsFixture(f, batch.tables);
  const { config, now } = f.host;
  const imported = await createRuntimeService({ ...f.host, telnyxTerminal: { ...inventory,
    readCompleteScope: reads.read, inspectForFinalSourceDigest: prepared.finalSourceDigest,
    readSettledSources: createTelnyxFinalSourceReader({ analyticsStore: batch.store, now }),
  } }).inspectImportedFinal();
  assert.equal(imported.status, 'FinalImportVerifiedReportHeld');
  assert.equal(f.rows('OPERATION_TABLE').length, 0);
  Object.assign(receipt.grant, { grantDigest: id('separate synthetic summary'), operationTableHash: id('private operations'),
    archivedFinalRowId: receipt.archivedFinalRowId, fullHistoryDigest: imported.fullHistoryDigest });
  const state = { sends: 0, dispatchHeld: true };
  receipt.change = proof => Object.assign(proof, { dispatchHeld: state.dispatchHeld, uniqueOperationKey: true,
    encryptedSummary: true, ...(proof.mode === 'verify_summary' ? { archivedOperationRowId: state.rowId } : {}) });
  const schema = require('../../../../crm-billing-orchestrator/config/datastore-schema.json');
  const columns = schema.columns.map(c => ({ column_name: c.name, is_unique: c.unique, is_mandatory: c.mandatory,
    data_type: c.type === 'Var Char' ? 'varchar' : c.type.toLowerCase(),
    max_length: c.max_length ?? '19', audit_consent: c.private === true }));
  const rows = f.rows('OPERATION_TABLE');
  const summaryApp = { ...app, datastore: () => ({ table: identifier => ({
    identifier, getAllColumns: async () => columns, requester: { app: summaryApp, async send(request) {
      assert.equal(request.type, 'raw');
      assert.equal(request.path, '/table/' + schema.table + '/row');
      state.login?.();
      const chunks = [];
      for await (const bytes of request.data) chunks.push(bytes);
      const candidates = JSON.parse(Buffer.concat(chunks));
      assert.equal(candidates.length, 1);
      state.sends++;
      if (!state.drop) {
        assert.ok(!rows.some(r => r.OPERATION_KEY === candidates[0].OPERATION_KEY));
        state.rowId = '994';
        rows.push({ ...candidates[0], ROWID: state.rowId });
      }
      if (state.lost) throw new Error('synthetic lost acknowledgment');
    } },
  }) }) };
  const bind = (cold = false, changes = {}) => createRestoredCrmHandoff({
    ...receipt.options(cold), summaryApp, runtimeStore: f.host.store, analyticsStore: batch.store, inventory,
    readCompleteScope: reads.read, ...changes,
  });
  return { ...phase, reads, rows, state, columns, bind };
}

function packetBudget(limits = {}) {
  return createReportAttemptBudget({ timeoutMs: 10000, limits: { ...REPORT_ATTEMPT_MAXIMUMS, analytics_read: 6,
    checkpoint_write: 0, report_run_write: 0, report_run_read: 0, workdrive_read: 0, workdrive_write: 0, ...limits } });
}

test('report groups are Development-only and reject a full, foreign or misclassified response', async () => {
  const { config } = runtimeFixture();
  const deployment = 'telnyx_dev_v1_synthetic';
  let response, queries = 0;
  const transport = { datastore() { assert.fail(); }, zcql: () => ({ async executeZCQLQuery() {
    queries++;
    return response;
  } }) };
  const { queryTelnyxReportGroup: read } = createCatalystStore(transport, config);
  for (const changes of [{ environment: 'production' }, { mailMode: 'send' }]) {
    assert.equal(createCatalystStore(transport, { ...config, ...changes }).queryTelnyxReportGroup, undefined);
  }
  for (const args of [['retell_setup', 'calls'], [deployment + "'", 'owners'],
    [deployment, 'telnyx_session'], [deployment, '__proto__']]) {
    await assert.rejects(read(...args), { code: 'INVALID_DATASTORE_QUERY' });
  }
  assert.equal(queries, 0);
  const row = { DEPLOYMENT_ID: deployment, RECEIPT_KIND: 'telnyx_session' };
  for (response of [Array(100).fill(row), [{ ...row, DEPLOYMENT_ID: deployment + '_other' }],
    [{ ...row, RECEIPT_KIND: 'telnyx_intake' }]]) {
    await assert.rejects(read(deployment, 'owners'), { code: 'CATALYST_RESPONSE_INVALID' });
  }
  assert.equal(queries, 3);
});

// Count the durable workflow's initial deployment lookup and three fresh
// source passes in a single read-only budget. No render or upload claim.
async function verifyPacketReadCost(options, expected) {
  const budget = packetBudget({ analytics_read: 18 });
  const reader = createTelnyxPrivatePacketReader(options);
  try {
    const { deploymentId, clientId } = options.inventory.binding;
    budget.consume('source_read');
    const row = await options.runtimeStore.unique(options.runtimeConfig.tables.DEPLOYMENT_TABLE,
      'DEPLOYMENT_ID', deploymentId);
    assert.equal(row.CLIENT_ID, clientId);
    const first = await reader({ budget });
    for (let pass = 1; pass < 3; pass++) assert.deepEqual(await reader({ budget }), first);
    assert.deepEqual(budget.snapshot(), { source_read: expected, analytics_read: 18,
      checkpoint_write: 0, report_run_write: 0, report_run_read: 0, workdrive_read: 0, workdrive_write: 0 });
  } finally { budget.close(); }
}

async function archiveFixture(options, render) {
  const sends = [], stages = [], runs = reportRuns();
  const pdfRenderer = packetRenderer(options.runtimeConfig.projectId, sends, render);
  const packet = { ...options, pdfRenderer };
  const reviewer = generateKeyPairSync('ed25519');
  const budget = packetBudget();
  try {
    // Independently select the exact HTML sources and renderer fingerprints.
    // The archive itself never accepts this receipt or any supplied documents.
    const receipt = await createTelnyxPrivatePacketReader(packet)({ budget });
    const pair = takeTelnyxPacketSources(receipt);
    const drive = createWorkDriveDraftFixture(pair.summary, { now: packet.now() });
    drive.binding.deploymentId = packet.inventory.binding.deploymentId;
    let attemptBudget;
    const metadata = drive.workdrive.getMetadata;
    drive.workdrive.getMetadata = (key, context) => {
      attemptBudget = context.budget;
      return metadata(key, context);
    };
    const approval = { purpose: 'telnyx-development-review-archive-v1',
      projectId: packet.runtimeConfig.projectId, sourceGenerationKey: receipt.sourceGenerationKey,
      summaryGenerationKey: pdfDocumentIdentity(pair.summary, pdfRenderer).generationKey,
      supportingGenerationKey: pdfDocumentIdentity(pair.supporting, pdfRenderer).generationKey,
      destination: drive.binding };
    const input = { packet, reviewKey: reviewer.publicKey, reportRunStore: runs.store, workdrive: drive.workdrive,
      async readArchiveReview(ref, signal) {
        assert.deepEqual(Object.keys(ref).sort(), ['challenge', 'stage']);
        assert.equal(signal.aborted, false);
        stages.push(ref.stage);
        const facts = { ...ref, observedAt: packet.now(), approval };
        const signature = sign(null, Buffer.from(approval.purpose + '\0' + canonicalJson(facts)),
          reviewer.privateKey).toString('hex');
        return { facts, signature };
      } };
    return { drive, sends, runs, stages, input, approval, receipt, summarySourceKey: pair.summary.generationKey,
      usage: () => attemptBudget.snapshot(),
      execute: changes => createTelnyxReviewArchive({ ...input, ...changes })() };
  } finally { budget.close(); }
}

async function verifyPrivateArchive(options) {
  const fixture = await archiveFixture(options);
  const { drive, sends, stages, runs, execute, input, receipt } = fixture;
  await assert.rejects(createTelnyxReviewArchive(input)(receipt), draftHeld);
  const result = await execute();
  assert.deepEqual(Object.keys(result), ['status', 'evidenceDigest']);
  assert.equal(result.status, 'private_review_archive_verified_not_for_delivery');
  assert.equal(drive.uploads.length, 2);
  assert.equal(sends.length, 2);
  assert.equal(stages.length, 14);
  assert.equal(runs.rows.size, 14);
  assert.deepEqual(fixture.usage(), {
    source_read: (options.inventory.manualRestoration ? 223 : 202) + (options.readOpportunityReview ? 3 : 0) + 14,
    analytics_read: 18, checkpoint_write: 0, workdrive_write: 2, workdrive_read: 20,
    report_run_read: runs.queries.length, report_run_write: 14,
  });
  const records = [...runs.rows.values()].map(row => JSON.parse(row.ReportPayloadJson));
  const pair = records.find(row => row.state.kind === 'report_bundle_v1' && row.state.phase === 'accepted');
  assert.equal(pair.state.manifestSha256, result.evidenceDigest);
  assert.equal(pair.state.identity.configurationVersionId, options.inventory.binding.configurationVersionId);
  for (const role of ['summary', 'supporting']) {
    const ref = pair.state.manifest.artifacts[role];
    const child = records.find(row => row.state.kind === 'workdrive_draft_v1'
      && row.state.phase === 'verified' && row.state.identity.generationKey === ref.generationKey);
    assert.equal(child.state.receipt.status, 'telnyx_private_review_archive_only');
    assert.equal(child.state.identity.scope.configurationVersion, pair.state.identity.configurationVersionId);
    const reader = createReportDeliveryStorageReader({ reportRunStore: runs.store, workdrive: drive.workdrive,
      artifactRole: role, now: options.now, readDestinationBinding: drive.readDestinationBinding });
    const previousReads = runs.queries.length;
    await assert.rejects(reader({ snapshot: { binding: pair.state.identity, report: {
      generationKey: pair.key, manifestSha256: result.evidenceDigest, [role]: { role, ...ref } } } }),
    { code: 'REPORT_DELIVERY_STORAGE_HELD' });
    assert.equal(runs.queries.length - previousReads, 4); // reached the archived receipt
  }
}

test('private review archive consumes only fresh independent authorization for the exact source and target', async t => {
  const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(t, 0);
  await bind().stageSummary();
  const { review, draft } = await importFinal(f, sources, prepared, rows[0]);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const options = { ...draft, inventory, finalReadbackDigest };
  const sample = await archiveFixture(options);
  for (const overrides of [{ reviewKey: inventory.admissionKey }, { reportRunStore: sample.drive.runs },
    { readArchiveReview: inventory.readTerminalInventory },
    { packet: { ...options, pdfRenderer: { ...sample.input.packet.pdfRenderer } } }]) {
    assert.throws(() => createTelnyxReviewArchive({ ...sample.input, ...overrides }), draftHeld);
  }
  for (const change of [a => { a.sourceGenerationKey = id('other'); },
    a => { a.supportingGenerationKey = a.summaryGenerationKey; },
    a => { a.projectId += '1'; }, a => { a.destination.deploymentId = 'deployment_B'; },
    a => { a.destination.externalSharing = true; }, a => { delete a.destination.parentId; },
    a => { a.destination.expiresAt = f.host.now(); }]) {
    const x = await archiveFixture(options);
    change(x.approval);
    await assert.rejects(x.execute(), draftHeld);
    assert.equal(x.runs.rows.size + x.sends.length + x.drive.uploads.length, 0);
  }
  for (const readArchiveReview of [
    async () => ({ reviewed: true }),
    (ref, signal) => sample.input.readArchiveReview({ ...ref, challenge: 'old' }, signal),
    (ref, signal) => sample.input.readArchiveReview({ ...ref, stage: 'wrong' }, signal),
  ]) await assert.rejects(sample.execute({ readArchiveReview }), draftHeld);
  await assert.rejects(sample.execute({ reviewKey: generateKeyPairSync('ed25519').publicKey }), draftHeld);
  assert.equal(sample.runs.rows.size + sample.sends.length + sample.drive.uploads.length, 0);
  const race = await archiveFixture(options);
  const contenders = await Promise.allSettled([race.execute(), race.execute()]);
  assert.equal(contenders.filter(result =>
    result.value?.status === 'private_review_archive_verified_not_for_delivery').length, 1);
  assert.equal(race.sends.length, 2);
  assert.equal(race.drive.uploads.length, 2);
  for (const [refused, rendered, uploaded] of [['render_summary', 0, 0], ['destination', 1, 0],
    ['upload', 1, 0], ['render_supporting', 1, 1], ['accept_pair', 2, 2]]) {
    const x = await archiveFixture(options);
    await assert.rejects(x.execute({ readArchiveReview: (ref, signal) => {
      if (ref.stage === refused) x.approval.destination.parentId = 'other_folder';
      return x.input.readArchiveReview(ref, signal);
    } }), draftHeld);
    assert.equal(x.sends.length, rendered);
    assert.equal(x.drive.uploads.length, uploaded);
    assert.ok(![...x.runs.rows.values()].some(row => row.ReportType === 'free_test_report_pair'
      && row.GenerationStatus === 'DraftGenerated'));
  }
});

async function reviewedArchive(t, count = 0, render) {
  const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(t, count);
  await bind().stageSummary();
  const { review, draft } = await importFinal(f, sources, prepared, rows[0]);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  return approveArchive(f, { ...draft, inventory, finalReadbackDigest }, render);
}

async function approveArchive(f, draft, render) {
  const archive = await archiveFixture(draft, render);
  const { evidenceDigest } = await archive.execute();
  const { drive, runs } = archive;
  const saved = [...runs.rows.values()].map(row => JSON.parse(row.ReportPayloadJson));
  const attempt = saved.find(r => r.state.kind === 'report_attempt_v1' && r.state.phase === 'verified');
  const { identity } = attempt.state;
  const manifest = saved.find(r => r.state.manifestSha256 === evidenceDigest).state.manifest;
  const reviewer = generateKeyPairSync('ed25519');
  const fingerprint = key => sha256(key.export({ format: 'der', type: 'spki' }));
  const policy = { identity, manifestSha256: evidenceDigest, projectId: draft.runtimeConfig.projectId,
    ownerSha256: id('private owner'), ownerKeySha256: fingerprint(reviewer.publicKey),
    archiveKeySha256: fingerprint(archive.input.reviewKey), workdriveContractDigest: drive.binding.contractQualificationDigest };
  const approved = { purpose: 'telnyx-development-owner-summary-v1', projectId: policy.projectId, role: 'summary',
    identitySha256: sha256(canonicalJson(identity)), manifestSha256: evidenceDigest,
    ownerSha256: policy.ownerSha256, destination: drive.binding };
  const { getMetadata, listVersions, downloadVersion } = drive.workdrive;
  const downloads = [], stages = [];
  const input = { policy, ownerKey: reviewer.publicKey, now: draft.now,
    workdrive: { getMetadata, listVersions, downloadVersion(resource, ...args) {
      downloads.push(resource);
      return downloadVersion(resource, ...args);
    } },
    async readOwnerReview(ref, signal, decision = approved) {
      assert.deepEqual(Object.keys(ref).sort(), ['challenge', 'stage']);
      assert.equal(signal.aborted, false);
      stages.push(ref.stage);
      const facts = { ...ref, observedAt: draft.now(), approval: decision };
      return { facts, signature: sign(null, Buffer.from(decision.purpose + '\0' + canonicalJson(facts)),
        reviewer.privateKey).toString('hex') };
    } };
  return { f, input, archive, approval: approved, attempt, manifest, policy, downloads, stages, draft };
}

test('private owner pickup reopens only the exact summary bytes from the durable archive after restart', async t => {
  const { input, archive, approval: approved, attempt, manifest, policy, downloads, stages, draft } = await reviewedArchive(t);
  const { drive, runs, sends } = archive;
  const open = overrides => createArchiveOwnerSummaryReader({ ...input, reportRunStore: runs.make(), ...overrides });
  const hold = { code: 'REPORT_DELIVERY_STORAGE_HELD' };
  const before = runs.queries.length;
  const pickup = open();
  assert.equal(Object.isFrozen(pickup), true);
  await assert.rejects(pickup({ role: 'supporting' }), hold);
  assert.equal(runs.queries.length, before);
  const bytes = await pickup();
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(sha256(bytes), manifest.artifacts.summary.documentSha256);
  assert.notEqual(sha256(bytes), manifest.artifacts.supporting.documentSha256);
  assert.deepEqual(stages, ['begin', 'download', 'return']);
  assert.equal(runs.queries.length - before, 12);
  bytes.fill(0);
  assert.equal(sha256(await open()()), manifest.artifacts.summary.documentSha256);
  assert.deepEqual(downloads, ['synthetic_resource_1', 'synthetic_resource_1']);
  const downloaded = Buffer.from(drive.resources.get('synthetic_resource_1').bytes);
  const privateCopy = await open({ workdrive: { ...input.workdrive, downloadVersion: async () => downloaded },
    readOwnerReview(ref, signal) {
      if (ref.stage === 'return') downloaded.fill(0);
      return input.readOwnerReview(ref, signal);
    } })();
  assert.equal(sha256(privateCopy), manifest.artifacts.summary.documentSha256);
  assert.throws(() => open({ policy: { ...policy, role: 'supporting' } }), hold);
  assert.throws(() => open({ policy: { ...policy, identity: { ...policy.identity, clientId: null } } }), hold);
  assert.throws(() => open({ ownerKey: archive.input.reviewKey,
    policy: { ...policy, ownerKeySha256: policy.archiveKeySha256 } }), hold);
  await assert.rejects(open({ readOwnerReview: archive.input.readArchiveReview })(), hold);
  for (const change of [{ role: 'supporting' }, { projectId: 'other' }, { ownerSha256: id('other') },
    { identitySha256: id('other') }, { manifestSha256: id('other') },
    { destination: { ...drive.binding, parentId: 'different' } },
    { destination: { ...drive.binding, externalSharing: true } }]) {
    await assert.rejects(open({ readOwnerReview: (ref, signal) =>
      input.readOwnerReview(ref, signal, { ...approved, ...change }) })(), hold);
  }
  const changedDecision = { ...approved, destination: { ...drive.binding, expiresAt: drive.binding.expiresAt - 1 } };
  for (const stage of ['download', 'return']) {
    const before = downloads.length;
    await assert.rejects(open({ readOwnerReview: (ref, signal) =>
      input.readOwnerReview(ref, signal, ref.stage === stage ? changedDecision : approved) })(), hold);
    assert.equal(downloads.length, before + Number(stage === 'return'));
  }
  let first;
  await assert.rejects(open({ async readOwnerReview(...args) {
    first ??= await input.readOwnerReview(...args);
    return first;
  } })(), hold);
  await assert.rejects(open({ workdrive: { ...input.workdrive, listVersions: async () => [] } })(), hold);
  await assert.rejects(open({ workdrive: { ...input.workdrive,
    downloadVersion: async () => drive.resources.get('synthetic_resource_2').bytes } })(), hold);
  await assert.rejects(open({ timeoutMs: 20, readOwnerReview: () => new Promise(() => {}) })(), hold);
  assert.equal(runs.writes.length, 14);
  const rival = runs.make();
  const verified = await rival.get(attempt.key);
  let replacement;
  await assert.rejects(open({ async readOwnerReview(ref, signal) {
    if (ref.stage === 'return') {
      replacement = await rival.compareAndSwap(verified, { ...verified.state, phase: 'working',
        owner: require('node:crypto').randomUUID(), failures: verified.state.failures + 1,
        nextAttemptAt: draft.now() + 125000 });
    }
    return input.readOwnerReview(ref, signal);
  } })(), hold);
  assert.equal(replacement.state.phase, 'working');
  assert.equal(runs.writes.length, 15); // Only the competing archive's new claim.
  assert.equal(drive.uploads.length, 2);
  assert.equal(sends.length, 2);
});

async function publicationFixture(t, count, render) {
  return bindPublication(await reviewedArchive(t, count, render));
}

function bindPublication({ f, input, archive, approval, manifest, downloads, attempt }) {
  const { drive, runs, sends } = archive;
  const key = generateKeyPairSync('ed25519');
  const destination = { ...drive.binding, parentId: 'synthetic_publication_folder', accessApprovalDigest: id('publication') };
  const release = { purpose: 'telnyx-development-publish-summary-v1', role: 'summary',
    projectId: approval.projectId, identitySha256: approval.identitySha256, manifestSha256: approval.manifestSha256,
    recipientSha256: approval.ownerSha256, reviewedSummarySha256: manifest.artifacts.summary.documentSha256,
    summarySourceKey: archive.summarySourceKey, destination };
  const workdrive = { ...drive.workdrive, downloadVersion: input.workdrive.downloadVersion,
    async getMetadata(resource, options) {
      if (resource !== destination.parentId) return drive.workdrive.getMetadata(resource, options);
      options.budget.consume('workdrive_read');
      return { ...drive.parent, id: resource };
    },
    async listChildren(folder, options) {
      assert.equal(folder, destination.parentId);
      options.budget.consume('workdrive_read');
      return [...drive.resources.values()].map(row => structuredClone(row.metadata)).filter(row => row.parentId === folder);
    } };
  const stages = [];
  function decide(ref, signal, decision = release) {
    assert.equal(signal.aborted, false);
    stages.push(ref.stage);
    const facts = { ...ref, observedAt: f.clock.value, approval: decision };
    return { facts, signature: sign(null, Buffer.from(release.purpose + '\0' + canonicalJson(facts)),
      key.privateKey).toString('hex') };
  }
  const create = overrides => createTelnyxSummaryPublication({ ...archive.input, ...input, workdrive,
    reportRunStore: runs.make(), reviewKey: key.publicKey, readArchiveReview: (ref, signal) => decide(ref, signal),
    ...overrides });
  // Open a fresh reader using only the returned publication and the
  // existing durable records. Do not reconstruct a receipt from the draft.
  function openPublished(output, verifySession) {
    const pickup = { purpose: 'telnyx-development-published-summary-pickup-v1', role: 'summary',
      projectId: approval.projectId, identitySha256: approval.identitySha256, manifestSha256: approval.manifestSha256,
      recipientSha256: approval.ownerSha256, destination, output };
    return createArchiveOwnerSummaryReader({ ...input, reportRunStore: runs.make(), verifySession,
      workdrive: { ...input.workdrive, getMetadata: workdrive.getMetadata },
      publication: { key: key.publicKey, keySha256: sha256(key.publicKey.export({ type: 'spki', format: 'der' })),
        output, async read(ref, signal) {
          assert.equal(signal.aborted, false);
          const facts = { ...ref, observedAt: f.clock.value, approval: pickup };
          return { facts, signature: sign(null, Buffer.from(pickup.purpose + '\0' + canonicalJson(facts)),
            key.privateKey).toString('hex') };
        } } });
  }
  return { f, archive, create, decide, release, runs, sends, drive, downloads, stages, workdrive, attempt, openPublished };
}

test('a separate internal publication renders only the reviewed synthetic summary and verifies its exact stored version', async t => {
  const { create, runs, sends, drive, downloads, stages, release, archive, openPublished } = await publicationFixture(t, 25);
  const queries = runs.queries.length;
  const publish = create();
  await assert.rejects(publish({ role: 'supporting' }), draftHeld);
  const result = await publish();
  assert.deepEqual(Object.keys(result).sort(), ['documentSha256', 'generationKey', 'receiptSha256', 'status']);
  assert.equal(result.status, 'internal_qa_summary_verified_not_for_delivery');
  assert.equal(sends.length, 3);
  assert.equal(sends[2], sends[0].replace('Private draft | Rev.', 'Internal QA | Rev.')
    .replace('Private review draft.', 'Internal QA summary.'));
  assert.match(sends[2], /Synthetic preview - no live calls/);
  assert.doesNotMatch(sends[2], /Complete supporting packet/);
  assert.deepEqual(downloads, ['synthetic_resource_1', 'synthetic_resource_3']);
  assert.deepEqual(stages.filter(stage => stage !== 'destination'),
    ['begin', 'render_summary', 'upload', 'accept_summary', 'return']);
  assert.deepEqual(archive.usage(), { source_read: 218, analytics_read: 18, checkpoint_write: 0,
    report_run_read: runs.queries.length - queries, report_run_write: 7, workdrive_read: 17, workdrive_write: 1 });
  assert.equal(drive.uploads.length, 3);
  assert.equal(drive.uploads[2].parentId, release.destination.parentId);
  const version = await runs.make().get(sha256('workdrive-draft-v1\0' + result.generationKey));
  assert.equal(version.state.receipt.status, 'telnyx_internal_qa_summary_only');
  assert.equal(sha256(canonicalJson(version.state.receipt)), result.receiptSha256);
  assert.equal(sha256(drive.resources.get('synthetic_resource_3').bytes), result.documentSha256);
  const writes = runs.writes.length;
  let sessions = 0;
  const verifySession = async signal => { assert.equal(signal.aborted, false); sessions++; };
  const issued = await openPublished(result, verifySession)();
  assert.equal(sha256(issued), result.documentSha256);
  assert.equal(sessions, 1);
  await assert.rejects(openPublished({ ...result, receiptSha256: id('another receipt') }, verifySession)(),
    { code: 'REPORT_DELIVERY_STORAGE_HELD' });
  assert.deepEqual(downloads, ['synthetic_resource_1', 'synthetic_resource_3', 'synthetic_resource_3']);
  assert.equal(runs.writes.length, writes);
  assert.equal(sends.length, 3);
  assert.deepEqual(await create()(), { status: 'awaiting_reconciled_evidence' });
  assert.equal(drive.uploads.length, 3);
});

test('internal publication holds a changed owner, role, archive or competing attempt before dispatch', async t => {
  const { create, decide, release, runs, sends, drive, attempt } = await publicationFixture(t, 0);
  for (const fields of [{ recipientSha256: id('other') }, { role: 'supporting' }, { manifestSha256: id('old') },
    { reviewedSummarySha256: id('other') }, { summarySourceKey: id('different') }, { destination: drive.binding },
    { destination: { ...release.destination, externalSharing: true } },
    { destination: { ...release.destination, expiresAt: release.destination.verifiedAt } }]) {
    await assert.rejects(create({ readArchiveReview: (ref, signal) => decide(ref, signal, { ...release, ...fields }) })(), draftHeld);
  }
  const rival = runs.make();
  const original = await rival.get(attempt.key);
  await assert.rejects(create({ async readArchiveReview(ref, signal) {
    if (ref.stage === 'begin') await rival.compareAndSwap(original, { ...original.state, phase: 'working' });
    return decide(ref, signal);
  } })(), draftHeld);
  assert.equal(runs.writes.length, 15);
  assert.equal(sends.length, 2);
  assert.equal(drive.uploads.length, 2);
});

test('publication never adopts supporting bytes or repeats a lost upload on restart', async t => {
  const duplicate = await publicationFixture(t, 0, n => Math.min(n, 2));
  await assert.rejects(duplicate.create()(), draftHeld);
  assert.equal(duplicate.drive.uploads.length, 2);
  const { create, f, workdrive, sends, drive, release } = await publicationFixture(t, 0);
  const upload = workdrive.upload;
  workdrive.upload = async (...args) => {
    await upload(...args);
    throw new Error('synthetic lost reply');
  };
  await assert.rejects(create()(), draftHeld);
  assert.equal(drive.uploads.length, 3);
  f.clock.value += 126000;
  const parent = release.destination.parentParentId;
  const metadata = workdrive.getMetadata;
  release.destination.parentParentId = 'different_parent';
  workdrive.getMetadata = async (key, options) => {
    const row = await metadata(key, options);
    return key === release.destination.parentId ? { ...row, parentId: release.destination.parentParentId } : row;
  };
  await assert.rejects(create()(), draftHeld);
  release.destination.parentParentId = parent;
  f.clock.value += 126000;
  assert.equal((await create()()).status, 'internal_qa_summary_verified_not_for_delivery');
  assert.equal(sends.length, 3);
  assert.equal(drive.uploads.length, 3);
});

test('internal publication withholds a revoked approval before upload and after final storage readback', async t => {
  for (const stage of ['upload', 'return']) {
    const { create, decide, release, sends, drive } = await publicationFixture(t, 0);
    await assert.rejects(create({ readArchiveReview: (ref, signal) => decide(ref, signal,
      ref.stage === stage ? { ...release, recipientSha256: id('revoked') } : release) })(), draftHeld);
    assert.equal(sends.length, 3);
    assert.equal(drive.uploads.length, stage === 'upload' ? 2 : 3);
    assert.deepEqual(await create()(), { status: 'awaiting_reconciled_evidence' });
  }
});

test('private review archive reconciles a lost upload exactly once and never repeats uncertain rendering', async t => {
  const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(t, 0);
  await bind().stageSummary();
  const { review, draft, guard } = await importFinal(f, sources, prepared, rows[0]);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const options = { ...draft, inventory, finalReadbackDigest };
  const lost = await archiveFixture(options);
  const upload = lost.drive.workdrive.upload;
  lost.drive.workdrive.upload = async (...args) => {
    await upload(...args);
    throw new Error('synthetic missing upload response');
  };
  await assert.rejects(lost.execute(), draftHeld);
  assert.equal(lost.drive.uploads.length, 1);
  assert.equal(lost.sends.length, 1);
  assert.equal((await lost.execute()).status, 'awaiting_reconciled_evidence');
  lost.drive.workdrive.upload = upload;
  f.clock.value += 126000;
  const recovered = await lost.execute({ reportRunStore: lost.runs.make() });
  assert.equal(recovered.status, 'private_review_archive_verified_not_for_delivery');
  assert.equal(lost.drive.uploads.length, 2);
  assert.equal(lost.sends.length, 2);
  const duplicate = await archiveFixture(options, () => 1);
  await assert.rejects(duplicate.execute(), draftHeld);
  assert.equal(duplicate.drive.uploads.length, 1);
  const unknown = await archiveFixture(options, () => { throw new Error('synthetic lost render'); });
  await assert.rejects(unknown.execute(), draftHeld);
  f.clock.value += 126000;
  await assert.rejects(unknown.execute({ reportRunStore: unknown.runs.make() }), draftHeld);
  assert.equal(unknown.sends.length, 1);
  assert.equal(unknown.drive.uploads.length, 0);
  const changed = await archiveFixture(options, () => { guard.confirmedOperationKey = id('superseded'); return 1; });
  await assert.rejects(changed.execute(), draftHeld);
  assert.equal(changed.sends.length, 1);
  assert.equal(changed.drive.uploads.length, 0);
});

function packetRenderer(projectId, sends, onRender = n => n) {
  return createNativePdfRenderer({ binding: {
    apiOrigin: 'https://api.catalyst.zoho.com', projectId, organizationId: '987654',
    environment: 'Development', connectionReference: 'syntheticRenderer', timeoutMs: 3000,
    version: PDF_VERSION, qualificationDigest: id('synthetic renderer'),
  }, authorizationProvider: async () => 'Zoho-oauthtoken synthetic_offline_only_000000000000',
  async fetchImpl(_url, request) {
    const payload = JSON.parse(request.body);
    assert.equal(payload.page_options.javascript_enabled, false);
    assert.match(payload.html, /@font-face/);
    sends.push(payload.html);
    const envelope = Buffer.from('%PDF-1.7\n% synthetic envelope ' + onRender(sends.length) + '\n%%EOF\n');
    return new Response(envelope, { headers: { 'content-type': 'application/pdf' } });
  } });
}

async function verifyPrivatePacket(options, count) {
  await verifyPacketReadCost(options, options.inventory.manualRestoration ? 223 : 202);
  const sends = [];
  const renderer = packetRenderer(options.runtimeConfig.projectId, sends);
  const reader = createTelnyxPrivatePacketReader({ ...options, pdfRenderer: renderer });
  const budget = packetBudget();
  const result = await reader({ budget });
  assert.deepEqual(Object.keys(result), ['status', 'sourceGenerationKey']);
  assert.equal(result.status, 'PrivatePacketSourcesHeld');
  assert.throws(() => takeTelnyxPacketSources(structuredClone(result)), draftHeld);
  const pair = takeTelnyxPacketSources(result);
  assert.throws(() => takeTelnyxPacketSources(result), draftHeld);
  await assert.rejects(prepareTelnyxPacketPdfs(result), draftHeld);
  assert.notEqual(pair.summary.generationKey, pair.supporting.generationKey);
  assert.deepEqual(budget.snapshot(), { analytics_read: 6,
    source_read: options.inventory.manualRestoration ? 74 : 67,
    checkpoint_write: 0, report_run_write: 0, report_run_read: 0, workdrive_read: 0, workdrive_write: 0 });
  const writer = createWorkDriveDraftWriter({ reportRunStore: {}, workdrive: {}, readDestinationBinding: assert.fail });
  const held = { code: 'WORKDRIVE_DRAFT_RECONCILIATION_REQUIRED' };
  // HTML inspection and PDF rehearsal require separate fresh reviews.
  const pdfBudget = packetBudget();
  try {
    const receipt = await reader({ budget: pdfBudget });
    assert.deepEqual(receipt, result);
    await assert.rejects(prepareTelnyxPacketPdfs(structuredClone(receipt)), draftHeld);
    const first = prepareTelnyxPacketPdfs(receipt);
    await assert.rejects(prepareTelnyxPacketPdfs(receipt), draftHeld);
    assert.throws(() => takeTelnyxPacketSources(receipt), draftHeld);
    const pdfs = await first;
    assert.deepEqual(pdfBudget.snapshot(), budget.snapshot());
    assert.deepEqual(Object.keys(pdfs), ['summary', 'supporting']);
    for (const role of ['summary', 'supporting']) {
      const source = pair[role], pdf = pdfs[role];
      assert.equal(isPreparedFreeTestDocument(source), false);
      assert.throws(() => pdfDocumentIdentity({ ...source }, renderer), draftHeld);
      const identity = pdfDocumentIdentity(source, renderer);
      assert.throws(() => pdfDocumentIdentity(source, { ...renderer }), draftHeld);
      for (const other of [pdfs.summary, pdfs.supporting]) {
        assert.throws(() => preparePdfFromSource(source, renderer, other.document), draftHeld);
      }
      assert.equal(pdf.generationKey, identity.generationKey);
      assert.equal(pdf.sourceGenerationKey, source.generationKey);
      assert.ok(pdf.document.toString().includes('synthetic envelope ' + (role === 'summary' ? 1 : 2)));
      assert.equal(isPreparedFreeTestDocument(pdf), false);
      await assert.rejects(writer(pdf), held);
      await assert.rejects(writer.readExistingPdf(source, renderer), held);
      source.document[0] ^= 1;
      assert.throws(() => pdfDocumentIdentity(source, renderer), draftHeld);
      source.document[0] ^= 1;
    }
    assert.equal(sends.length, 2);
    assert.match(sends[0], /Synthetic preview - no live calls/);
    assert.doesNotMatch(sends[0], /C-0001|class="call-detail"/);
    assert.match(sends[1], /Private Review Draft - Not for delivery/);
    assert.match(sends[1], /Complete supporting packet/);
    assert.equal(sends[1].split('<section class="call-detail">').length - 1, count);
    for (const html of sends) {
      assert.ok(html.includes('Calls requesting a callback (' + count + ')'));
      assert.doesNotMatch(html, /telnyx_dev_v1_|call_[0-9a-f]|client_A|400000001|[0-9a-f]{64}/);
    }
  } finally { budget.close(); pdfBudget.close(); }
  assert.throws(() => pdfDocumentIdentity(pair.summary, renderer));
}

test('a held packet never accepts a foreign renderer, raw PDF or second release after an uncertain render', async t => {
  const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(t, 0);
  await bind().stageSummary();
  const { review, draft } = await importFinal(f, sources, prepared, rows[0]);
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const options = { ...draft, inventory, finalReadbackDigest };
  const project = options.runtimeConfig.projectId;
  const unused = [];
  for (const pdfRenderer of [{ ...packetRenderer(project, unused) }, packetRenderer(project + '1', unused)]) {
    assert.throws(() => createTelnyxPrivatePacketReader({ ...options, pdfRenderer }), draftHeld);
  }
  assert.equal(unused.length, 0);
  for (const mode of ['unbound', 'extra', 'aborted', 'lost', 'duplicate']) {
    const budget = packetBudget();
    const sends = [];
    const pdfRenderer = mode === 'unbound' ? null : packetRenderer(project, sends, n => {
      if (mode === 'aborted') budget.close();
      if (mode === 'lost' && n === 2) throw new Error('private synthetic provider error');
      return 1;
    });
    try {
      const receipt = await createTelnyxPrivatePacketReader({ ...options, pdfRenderer })({ budget });
      const args = mode === 'extra' ? [Buffer.from('%PDF-1.7\n% Other\n%%EOF\n')] : [];
      await assert.rejects(prepareTelnyxPacketPdfs(receipt, ...args), draftHeld);
      assert.throws(() => takeTelnyxPacketSources(receipt), draftHeld);
      await assert.rejects(prepareTelnyxPacketPdfs(receipt), draftHeld);
      assert.equal(sends.length, { unbound: 0, extra: 0, aborted: 1, lost: 2, duplicate: 2 }[mode]);
    } finally { budget.close(); }
  }
});

test('a restored import queues once and reaches the actual v3 CRM consumer and private reader', async t => {
  for (const [count, manual] of [[0, false], [2, true], [25, false]]) await t.test(String(count), async child => {
    const { f, receipt, rows, state, bind, sources, prepared, inventory } = await summaryHandoff(child, count, manual);
    const expected = { status: 'CrmSummaryPendingReportHeld', finalSourceDigest: prepared.finalSourceDigest };
    const writer = bind();
    state.lost = true;
    assert.deepEqual(Object.keys(writer), ['stageSummary']);
    await assert.rejects(writer.stageSummary({ dealId: 'other' }), evidenceHeld);
    const contenders = await Promise.allSettled([writer.stageSummary(), bind().stageSummary()]);
    assert.deepEqual(contenders.filter(r => r.status === 'fulfilled').map(r => r.value), [expected]);
    assert.equal(receipt.commits, 2); // One final grant, then one distinct summary grant.
    assert.equal(state.sends, 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].STATUS, 'pending');
    assert.deepEqual(JSON.parse(rows[0].OPERATION_PAYLOAD_JSON), prepared.crmSummaryCandidate);
    await assert.rejects(writer.stageSummary(), evidenceHeld);
    await assert.rejects(bind().stageSummary(), evidenceHeld);
    const cold = bind(true);
    assert.deepEqual(Object.keys(cold), ['verifyPendingSummary']);
    assert.deepEqual(await cold.verifyPendingSummary(), expected);
    state.rowId = '993';
    await assert.rejects(bind(true).verifyPendingSummary(), evidenceHeld);
    state.rowId = '994';
    const { review, draft } = await importFinal(f, sources, prepared, rows[0]);
    assert.equal(rows[0].STATUS, 'completed');
    const { finalReadbackDigest } = await review().reconcileFinalSources();
    assert.equal((await preview({ ...draft, finalReadbackDigest })).result.status, 'PrivateDraftHeld');
    await verifyPrivatePacket({ ...draft, inventory, finalReadbackDigest }, count);
    await verifyPrivateArchive({ ...draft, inventory, finalReadbackDigest });
    await assert.rejects(cold.verifyPendingSummary(), evidenceHeld);
    assert.equal(state.sends, 1);
  });
});

test('99 signed admissions including disconnects retain a complete single read without a saturated group', async () => {
  const { f, restoration } = stopFixture({ approvedZip: true });
  await f.connected(1);
  f.clock.value += 1000;
  await intakeService(f).recordIntake();
  const hungUp = Array.from({ length: 98 }, (_, index) => index + 2);
  for (const index of hungUp) {
    await f.admit(index);
    await f.run(index, { ended: disconnected });
  }
  await expire(f);
  const journal = disconnectJournal(f, [1, ...hungUp], hungUp);
  const sources = await closedSources(f, [], journal);
  const { review, draft } = await importFinal(f, sources, await sources.service.prepareFinalSources());
  const { finalReadbackDigest } = await review().reconcileFinalSources();
  const options = { ...draft, inventory: { ...journal, automaticRestoration: restoration }, finalReadbackDigest };
  const archive = await archiveFixture(options);
  await assert.rejects(archive.execute(), draftHeld);
  assert.equal(archive.runs.rows.size + archive.sends.length + archive.drive.uploads.length + archive.stages.length, 0);
  const budget = packetBudget();
  try {
    draft.runtimeStore.queryTelnyxReportGroup = assert.fail;
    const receipt = await createTelnyxPrivatePacketReader(options)({ budget });
    const { supporting } = takeTelnyxPacketSources(receipt);
    assert.equal(supporting.document.toString().split('<section class="call-detail">').length - 1, 1);
    assert.equal(budget.snapshot().source_read, 91);
    assert.equal(budget.snapshot().analytics_read, 6);
  } finally { budget.close(); }
});

function opportunityGroup(f, cohort, finalReadbackDigest) {
  const evidence = { schemaVersion: 1, methodId: 'contractor-documented-opportunity-value', methodVersion: 1,
    scope: cohort.partition, callRowsetDigest: factRowsetDigest('call', cohort.calls),
    review: { status: 'reviewed', reviewedAt: new Date(f.host.now()).toISOString(), reviewerReference: id('reviewer') },
    groups: [{ groupKey: id('one'), callKeys: cohort.calls.map(call => call.CALL_KEY),
      reviewStatus: 'qualified', knownJobValue: null, averageJobValue: null }] };
  const approved = (packet, original = packet) => ({
    opportunityReviewDigest: sha256(canonicalJson({ purpose: 'telnyx-opportunity-review-v1',
      finalReadbackDigest, review: original })),
    readOpportunityReview: async () => ({ finalReadbackDigest, bindingVerified: true,
      observedAt: f.host.now(), review: packet }),
  });
  return { evidence, approved };
}

test('private packet pair pins one review and holds stale, foreign, over-budget or expired sources', async t => {
  const { f, bind, rows, sources, prepared, inventory } = await summaryHandoff(t, 2);
  await bind().stageSummary();
  const { review, draft, guard } = await importFinal(f, sources, prepared, rows[0]);
  const verified = await review().reconcileFinalSources();
  const { finalReadbackDigest } = verified;
  const { cohort } = telnyxDraftSnapshot(verified, finalReadbackDigest, f.host.now());
  const options = { ...draft, inventory, finalReadbackDigest };
  const { evidence, approved } = opportunityGroup(f, cohort, finalReadbackDigest);
  async function run(changes = {}, limits) {
    const budget = packetBudget(limits);
    try {
      const receipt = await createTelnyxPrivatePacketReader({ ...options, ...changes })({ budget });
      const pair = takeTelnyxPacketSources(receipt);
      return { receipt, pair, used: budget.snapshot() };
    } finally { budget.close(); }
  }
  const original = await run();
  const reviewed = await run(approved(evidence));
  await verifyPacketReadCost({ ...options, ...approved(evidence) }, 205);
  await verifyPrivateArchive({ ...options, ...approved(evidence) });
  // Two challenges still surround restoration. Signed order may change,
  // but even one substituted terminal after restoration invalidates the pair.
  for (const changed of [false, true]) {
    const challenges = [];
    const later = inventoryInput(f, [1, 2], changed ? [1, 1] : [2, 1]);
    const pending = run({ inventory: { ...inventory, readTerminalInventory: (ref, signal) => {
      challenges.push(ref.challenge);
      return (challenges.length === 1 ? inventory : later).readTerminalInventory(ref, signal);
    } } });
    if (changed) await assert.rejects(pending, draftHeld);
    else assert.deepEqual((await pending).receipt, original.receipt);
    assert.equal(new Set(challenges).size, 2);
  }
  // Poison the last read only. No stale first-page reuse or single-kind
  // fallback may erase a dispute, legacy row or ambiguous group response.
  for (const [group, kind] of [['owners', 'provider_event'], ['calls', 'inbound_resolution'],
    ['automatic', 'telnyx_dispute'], ['automatic', null]]) {
    let reads = 0;
    const runtimeStore = Object.create(options.runtimeStore);
    runtimeStore.queryTelnyxReportGroup = async (deploymentId, name) => {
      const page = await options.runtimeStore.queryTelnyxReportGroup(deploymentId, name);
      if (name === group && ++reads === 3) {
        if (!kind) throw new Error('synthetic missing response');
        page.push({ DEPLOYMENT_ID: deploymentId, RECEIPT_KIND: kind });
      }
      return page;
    };
    await assert.rejects(run({ runtimeStore }), draftHeld);
    assert.equal(reads, 3);
  }
  assert.equal(reviewed.used.source_read, original.used.source_read + 1);
  assert.equal(reviewed.used.analytics_read, 6);
  assert.notEqual(reviewed.receipt.sourceGenerationKey, original.receipt.sourceGenerationKey);
  assert.match(reviewed.pair.summary.document.toString(), />1<\/div><div class="label">Reviewed opportunity groups/);
  assert.match(reviewed.pair.supporting.document.toString(), /C-0001, C-0002/);
  f.clock.value += 1000;
  const repeat = await run(approved(evidence));
  assert.deepEqual(repeat.receipt, reviewed.receipt);
  for (const role of ['summary', 'supporting']) {
    assert.equal(repeat.pair[role].generationKey, reviewed.pair[role].generationKey);
    assert.deepEqual(repeat.pair[role].document, reviewed.pair[role].document);
  }
  const mismatched = { ...evidence, scope: { ...evidence.scope, CLIENT_KEY: id('other') } };
  for (const change of [
    { finalSourceDigest: id('swapped') }, { finalReadbackDigest: id('other') },
    { inventory: draft.inventory }, { inventory: { ...inventory, binding: { ...inventory.binding, clientId: 'client_B' } } },
    { inventory: { ...inventory, automaticRestoration: { ...inventory.automaticRestoration, readRestoration: async () => [] } } },
    approved(mismatched), approved({ ...evidence, groups: [] }, evidence),
  ]) await assert.rejects(run(change), draftHeld);
  await assert.rejects(run({}, { source_read: original.used.source_read - 1 }), draftHeld);
  const budget = packetBudget();
  const reader = createTelnyxPrivatePacketReader(options);
  await assert.rejects(reader({ budget, html: '<p>copied preview</p>' }), draftHeld);
  const receipt = await reader({ budget });
  budget.close();
  assert.throws(() => takeTelnyxPacketSources(receipt), { code: 'REPORT_ATTEMPT_ABORTED' });
  const observer = inventory.automaticRestoration;
  await assert.rejects(run({ inventory: { ...inventory, automaticRestoration: { ...observer,
    async readRestoration(...args) {
      const response = await observer.readRestoration(...args);
      guard.confirmedOperationKey = id('superseded');
      return response;
    },
  } } }), draftHeld);
  await assert.rejects(run(), draftHeld);
});

test('summary handoff requires exact settled import, exclusive grant, restoration and paused dispatch', async t => {
  for (const fault of ['grant', 'journey', 'schema', 'length', 'encrypted', 'audit', 'history',
    'restoration', 'prior', 'guard', 'withdrawn', 'stale',
    'replaced', 'analytics', 'lost']) await t.test(fault, async child => {
    const { f, state, receipt, rows, columns, inventory, prepared, sources, reads, bind } = await summaryHandoff(child, 0);
    if (fault === 'grant') receipt.grant.grantDigest = id('one separate final grant');
    if (fault === 'journey') inventory.binding.journeyId = 'journey_b';
    if (fault === 'schema') columns[0].is_unique = false;
    if (fault === 'length') columns.find(c => c.column_name === 'CRM_DEAL_ID').max_length = 29;
    const payload = columns.find(c => c.column_name === 'OPERATION_PAYLOAD_JSON');
    if (fault === 'audit') payload.audit_consent = false;
    if (fault === 'history') receipt.grant.fullHistoryDigest = id('different history');
    if (fault === 'restoration') inventory.automaticRestoration.readRestoration = () => [];
    const existing = fault === 'prior' || fault === 'guard';
    if (existing) rows.push({ CRM_DEAL_ID: prepared.crmSummaryCandidate.dealId,
      ACTION: fault === 'prior' ? 'sync_report_summary' : 'report_summary_write_guard',
      STATUS: 'pending', OPERATION_KEY: id('different') });
    state.login = () => {
      if (fault === 'encrypted') payload.data_type = 'text';
      if (fault === 'withdrawn') state.dispatchHeld = false;
      if (fault === 'stale') f.clock.value += 61000;
      if (fault === 'replaced') sources.batch.store.rows.find(r => r.RECORD_TYPE === 'final_test_result').ROWID = '999';
      if (fault === 'analytics') reads.data.final_test_result.length = 0;
    };
    state.drop = state.lost = fault === 'lost';
    await assert.rejects(bind().stageSummary(), evidenceHeld);
    assert.equal(rows.length, existing ? 1 : 0);
    if (['withdrawn', 'stale', 'replaced', 'analytics', 'lost', 'encrypted'].includes(fault)) {
      assert.equal(receipt.commits, 2);
      state.login = null;
      state.dispatchHeld = true;
      await assert.rejects(bind().stageSummary(), evidenceHeld);
    }
    assert.equal(state.sends, fault === 'lost' ? 1 : 0);
    assert.equal(f.rows('NOTIFICATION_TABLE').length, 0);
  });
});

test('a reviewed final stages once after settlement, recovers cold and reaches the existing importer', async t => {
  for (const [size, manual] of [[0, false], [2, true], [25, false]]) {
    await t.test(String(size), async child => {
      const { f, rows, state, sources, receipt, prepared, bind } = await finalHandoff(child, size, manual);
      const initial = [...sources.batch.submissions];
      state.lost = 1;
      const writer = bind();
      assert.deepEqual(Object.keys(writer), ['stageFinal']);
      const expected = { status: 'FinalResultPendingReportHeld', finalSourceDigest: prepared.finalSourceDigest };
      assert.deepEqual(await writer.stageFinal(), expected);
      assert.equal(receipt.commits, 1);
      assert.deepEqual(state.sizes, [1]);
      assert.equal(rows[0].RECORD_TYPE, 'final_test_result');
      assert.equal(rows[0].PAYLOAD_HASH, prepared.finalResultCandidate.PAYLOAD_HASH);
      assert.deepEqual(sources.batch.submissions, initial);
      assert.equal(f.rows('OPERATION_TABLE').length, 0);
      await assert.rejects(writer.stageFinal(), evidenceHeld);
      await assert.rejects(bind().stageFinal(), evidenceHeld);
      const cold = bind(true);
      assert.deepEqual(Object.keys(cold), ['verifyPendingFinal']);
      assert.deepEqual(await cold.verifyPendingFinal(), expected);
      assert.equal(state.attempts, 1);
      assert.equal(receipt.posts, 1);
      await assert.rejects(sources.service.prepareFinalSources(), evidenceHeld);
      // Explicitly run the controlled synthetic importer on the saved row.
      assert.equal(await sources.batch.sync([]), 'Idle');
      assert.equal(sources.batch.tables.get('final_test_result').size, 1);
      await assert.rejects(cold.verifyPendingFinal(), evidenceHeld);
    });
  }
});

test('a reviewed final cannot use the deployment writer or stage call rows through its own transport', async t => {
  const { f, app, prepared, sources, receipt, state, bind } = await finalHandoff(t);
  const { config, store } = f.host;
  const final = createTelnyxFinalStore(app, config, true);
  const projection = sources.batch.store.rows.find(row => row.RECORD_TYPE === 'call');
  const call = createOutboxRow('call', JSON.parse(projection.PAYLOAD_JSON), projection.CREATED_AT);
  await assert.rejects(store.insertTelnyxOutboxOnce([prepared.finalResultCandidate], assert.fail, assert.fail), evidenceHeld);
  await assert.rejects(final.insertFinalOnce(call, assert.fail, assert.fail), evidenceHeld);
  assert.equal(createTelnyxFinalStore(app, config).insertFinalOnce, undefined);
  assert.throws(() => receipt.bind(), evidenceHeld);
  await assert.rejects(bind().stageFinal(prepared), evidenceHeld);
  assert.equal(receipt.posts + state.attempts, 0);
});

test('a reviewed final holds stale approval, authority and source drift before any final bytes', async t => {
  for (const fault of ['settlementDigest', 'finalSourceDigest', 'schema', 'restoration', 'scope', 'withdrawn',
    'receipt', 'history', 'call', 'analytics', 'expired', 'timeout']) {
    await t.test(fault, { timeout: 5000 }, async child => {
      const { f, columns, inventory, sources, receipt, rows, state, bind } = await finalHandoff(child);
      if (fault.endsWith('Digest')) receipt.grant[fault] = id('different review');
      if (fault === 'schema') columns.pop();
      if (fault === 'restoration') inventory.automaticRestoration.readRestoration = () => [];
      if (fault === 'scope') receipt.change = proof => { proof.mode = 'stage'; };
      const resume = Promise.withResolvers();
      const ended = Promise.withResolvers();
      const changes = {};
      if (fault === 'timeout') changes.config = Object.freeze({ ...f.host.config, platformTimeoutMs: 100 });
      state.outboxLogin = async () => {
        if (fault === 'expired') f.clock.value += 60_000;
        if (fault === 'withdrawn') receipt.active = false;
        if (fault === 'receipt') receipt.db.exec('UPDATE RevenueDeskEventReceipts SET ROWID = 44');
        if (fault === 'history') sources.batch.store.rows.find(r => r.RECORD_TYPE === 'call').SYNC_STATUS = 'Pending';
        if (fault === 'call') f.rows('CANONICAL_CALL_TABLE')[0].CALL_VERSION++;
        if (fault === 'analytics') sources.reads.data.call.length = 0;
        if (fault === 'timeout') { await resume.promise; ended.resolve(); }
      };
      try { await assert.rejects(bind(false, changes).stageFinal(), evidenceHeld); }
      finally { resume.resolve(); }
      if (fault === 'timeout') {
        await ended.promise;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(receipt.posts, ['settlementDigest', 'finalSourceDigest', 'schema', 'restoration', 'scope']
        .includes(fault) ? 0 : 1);
      assert.deepEqual(state.sizes, []);
      assert.deepEqual(rows, []);
    });
  }
});

test('a reviewed final keeps one winner and rejects cold drift or an incomplete result', async t => {
  const { receipt, state, rows, sources, bind } = await finalHandoff(t);
  const barrier = Promise.withResolvers();
  let logins = 0;
  receipt.login = () => {
    if (++logins === 2) barrier.resolve();
    return barrier.promise;
  };
  const attempts = await Promise.allSettled([bind().stageFinal(), bind().stageFinal()]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(receipt.commits, 1);
  assert.equal(state.attempts, 1);
  const cold = () => bind(true).verifyPendingFinal();
  await cold();
  const saved = rows[0];
  const history = sources.batch.store.rows;
  const pending = history.pop();
  await assert.rejects(cold(), evidenceHeld);
  history.push(pending, structuredClone(pending));
  await assert.rejects(cold(), evidenceHeld);
  history.pop();
  for (const change of [{ ROWID: '234' }, { ATTEMPT_COUNT: 1 }, { PROVIDER_JOB_ID: '9' },
    { LAST_ERROR_CODE: 'held' }, { PAYLOAD_HASH: id('different') }, { UPDATED_AT: '2030-05-22T09:01:01.000Z' }]) {
    const prior = { ...saved };
    Object.assign(saved, change);
    Object.assign(pending, change);
    await assert.rejects(cold(), evidenceHeld);
    Object.assign(saved, prior);
    Object.assign(pending, prior);
  }
  receipt.archivedFinalRowId = undefined;
  await assert.rejects(cold(), evidenceHeld);
  assert.equal(state.attempts, 1);
  assert.equal(receipt.posts, 2);
});

test('a reviewed final detects mutations during the last authority read or either physical lookup', async t => {
  for (const fault of ['call', 'history', 'analytics', 'provider', 'cold']) {
    await t.test(fault, async child => {
      const { f, sources, receipt, rows, state, bind } = await finalHandoff(child);
      const store = f.host.store;
      const byIdentity = store.uniqueOutboxProviderIdentity.bind(store);
      store.uniqueOutboxProviderIdentity = async (...args) => {
        const row = await byIdentity(...args);
        return fault === 'provider' && row ? { ...row, SYNC_STATUS: 'Claimed', ATTEMPT_COUNT: 1 } : row;
      };
      let changed = false;
      receipt.change = proof => {
        if (fault === 'cold') {
          if (proof.mode === 'verify_final' && sources.reads.reads.length) {
            sources.reads.data.call.length = 0;
            changed = true;
          }
        } else if (state.attempts && !rows.length && !changed) {
          changed = true;
          if (fault === 'call') f.rows('CANONICAL_CALL_TABLE')[0].CALL_VERSION++;
          if (fault === 'history') sources.batch.store.rows.find(r => r.RECORD_TYPE === 'call').SYNC_STATUS = 'Pending';
          if (fault === 'analytics') sources.reads.data.call.length = 0;
        }
      };
      if (fault === 'cold') {
        await bind().stageFinal();
        sources.reads.reads.length = 0;
        await assert.rejects(bind(true).verifyPendingFinal(), evidenceHeld);
      } else await assert.rejects(bind().stageFinal(), evidenceHeld);
      assert.equal(changed, true);
      assert.equal(rows.length, ['provider', 'cold'].includes(fault) ? 1 : 0);
    });
  }
});

test('pending final checks require current original handling after the last authority read', async t => {
  for (const manual of [true, false]) {
    for (const cold of [false, true]) {
      await t.test((manual ? 'Stop' : 'cutoff') + (cold ? ' on restart' : ' after lost reply'), async child => {
        const { state, rows, receipt, sources, restoration, readRestoration, bind } = await finalHandoff(child, 1, manual);
        let resumed = false;
        restoration.readRestoration = ref => readRestoration(ref, resumed ? { forwarding: 'AfterHoursOnly' } : {});
        state.lost = 1;
        if (cold) {
          assert.equal((await bind().stageFinal()).status, 'FinalResultPendingReportHeld');
          sources.reads.reads.length = 0;
        }
        receipt.change = () => { if (rows.length && sources.reads.reads.length) resumed = true; };
        await assert.rejects(cold ? bind(true).verifyPendingFinal() : bind().stageFinal(), evidenceHeld);
        assert.equal(resumed, true);
        assert.equal(rows.length, 1);

        resumed = false;
        delete receipt.change;
        assert.equal((await bind(true).verifyPendingFinal()).status, 'FinalResultPendingReportHeld');
        assert.equal(state.attempts, 1);
        assert.equal(receipt.posts, 1);
      });
    }
  }
});

test('a reviewed final never retries a lost send with no independent ownership', async t => {
  const { state, rows, receipt, bind } = await finalHandoff(t);
  state.lost = 1;
  state.accepted = 0;
  await assert.rejects(bind().stageFinal(), evidenceHeld);
  await assert.rejects(bind().stageFinal(), evidenceHeld);
  await assert.rejects(bind(true).verifyPendingFinal(), evidenceHeld);
  assert.equal(receipt.posts, 1);
  assert.equal(state.attempts, 1);
  assert.deepEqual(rows, []);
});

test('a restored batch has one durable winner even after losing the SDK receipt response', async t => {
  const phase = await pendingHandoff(2, { manualStop: true });
  const reservation = physicalReservation(t, phase);
  const gate = Promise.withResolvers();
  let logins = 0;
  reservation.login = async () => {
    if (++logins === 2) gate.resolve();
    await gate.promise;
  };
  const run = () => phase.service(reservation.bind(), true).enqueueReportSources();
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, evidenceHeld.code);
  assert.equal(reservation.posts, 2);
  assert.equal(reservation.commits, 1);
  assert.equal(phase.state.attempts, 1);
  const verify = reservation.bind(true);
  assert.equal(Object.hasOwn(verify, 'reserveBatch'), false);
  const cold = phase.service(verify, true);
  assert.equal((await cold.verifyQueuedSources()).pending, 3);
  await assert.rejects(run(), evidenceHeld);
  const losing = reservation.losingReceipt;
  assert.notEqual(losing.PAYLOAD_FINGERPRINT, reservation.archivedFingerprint);
  reservation.db.exec('SAVEPOINT winning_receipt');
  // Preserve the winning ID and substitute the other worker's authentic
  // candidate. A fresh verifier has no previous in-memory copy to compare.
  reservation.db.prepare('UPDATE RevenueDeskEventReceipts SET EVENT_DATA_JSON=?, PAYLOAD_FINGERPRINT=?, ' +
    'RECEIVED_AT=?, PROCESSED_AT=?').run(losing.EVENT_DATA_JSON, losing.PAYLOAD_FINGERPRINT,
    losing.RECEIVED_AT, losing.PROCESSED_AT);
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  reservation.db.exec('ROLLBACK TO winning_receipt; RELEASE winning_receipt');
  reservation.change = proof => { delete proof.archivedFingerprint; };
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  let approvals = 0;
  reservation.change = proof => { if (++approvals === 2) proof.archivedFingerprint = losing.PAYLOAD_FINGERPRINT; };
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  delete reservation.change;
  reservation.db.exec('UPDATE RevenueDeskEventReceipts SET ROWID = 2');
  await assert.rejects(cold.verifyQueuedSources(), evidenceHeld);
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  reservation.db.exec("UPDATE RevenueDeskEventReceipts SET ROWID = 1, EVENT_DATA_JSON = '{}'");
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  assert.equal(phase.state.attempts, 1);
});

test('a missed outbox write cannot spend the same durable reservation from a fresh worker', async t => {
  const phase = await pendingHandoff(0);
  const reservation = physicalReservation(t, phase);
  phase.state.lost = 1;
  phase.state.accepted = 0;
  const run = () => phase.service(reservation.bind(), true).enqueueReportSources();
  await assert.rejects(run(), { code: 'OUTBOX_WRITE_AMBIGUOUS' });
  await assert.rejects(run(), evidenceHeld);
  await assert.rejects(phase.service(reservation.bind(true), true).verifyQueuedSources(), evidenceHeld);
  assert.deepEqual([reservation.posts, reservation.commits, phase.state.attempts], [1, 1, 1]);
  assert.deepEqual(phase.rows, []);
});

test('a restored batch detects replacement during the final permission read before dispatch and cold verification', async t => {
  for (const mode of ['stage', 'verify']) await t.test(mode, async child => {
    const phase = await pendingHandoff();
    const state = physicalReservation(child, phase);
    const run = () => phase.service(state.bind(), true).enqueueReportSources();
    if (mode === 'verify') await run();
    let reads = 0;
    state.onRead = rows => { if (phase.state.attempts === 1 && rows.length) reads++; };
    state.change = () => {
      // A cold verification checks the owner twice before final inspection.
      if (reads === (mode === 'stage' ? 1 : 3)) state.db.exec('UPDATE RevenueDeskEventReceipts SET ROWID = 2');
    };
    await assert.rejects(mode === 'stage' ? run() : phase.service(state.bind(true), true).verifyQueuedSources(),
      evidenceHeld);
    assert.equal(state.db.prepare('SELECT ROWID FROM RevenueDeskEventReceipts').get().ROWID, 2);
    assert.equal(phase.rows.length, mode === 'stage' ? 0 : 2);
    assert.equal(phase.state.attempts, 1);
  });
});

test('a restored batch cannot use a grant and settings from the other outbox artifact', async t => {
  const phase = await pendingHandoff(0);
  const state = physicalReservation(t, phase);
  const { config } = phase.f.host;
  const other = state.grant.outbox === 'AnalyticsSyncOutbox' ? 'AnalyticsSyncOutboxV2' : 'AnalyticsSyncOutbox';
  const tables = Object.freeze({ ...config.tables, ANALYTICS_OUTBOX_TABLE: other });
  state.grant.outbox = other;
  assert.throws(() => state.bind(false, { config: Object.freeze({ ...config, tables }) }), evidenceHeld);
  assert.deepEqual([state.posts, phase.state.attempts], [0, 0]);
});

test('a restored batch rejects revoked, late and incomplete ownership without submitting facts', async t => {
  for (const fault of ['binding', 'scope', 'schema', 'login', 'expiry', 'timeout', 'absent', 'replaced', 'withdrawn']) {
    await t.test(fault, { timeout: 5000 }, async child => {
      const phase = await pendingHandoff();
      const state = physicalReservation(child, phase);
      const gate = Promise.withResolvers();
      const settings = {};
      if (fault === 'binding') state.grant.scope = id('other visit');
      if (fault === 'scope') state.change = proof => { proof.grant.readerHash = proof.grant.writerHash; };
      if (fault === 'schema') state.change = proof => { proof.uniqueEventKey = false; };
      if (fault === 'login') state.login = () => { state.active = false; };
      if (fault === 'expiry') {
        let initial = true;
        state.change = proof => {
          if (initial) proof.expiresAt = phase.f.clock.value + 1;
          initial = false;
        };
        state.login = () => { phase.f.clock.value++; };
      }
      if (fault === 'timeout') {
        state.finished = Promise.withResolvers();
        settings.config = Object.freeze({ ...phase.f.host.config, platformTimeoutMs: 60 });
        state.login = () => gate.promise;
      }
      if (fault === 'absent') state.drop = true;
      if (fault === 'replaced') state.onRead = rows => {
        if (rows.length) rows[0].RevenueDeskEventReceipts.PAYLOAD_FINGERPRINT = id('other owner');
      };
      if (fault === 'withdrawn') state.onRead = rows => { if (rows.length) state.active = false; };
      const service = phase.service(state.bind(false, settings), true);
      try { await assert.rejects(service.enqueueReportSources(), evidenceHeld); }
      finally { gate.resolve(); }
      if (fault === 'timeout') assert.equal(await state.finished.promise, 0);
      if (['login', 'expiry'].includes(fault)) assert.deepEqual(state.bytes, [0]);
      assert.equal(state.posts, ['binding', 'scope', 'schema'].includes(fault) ? 0 : 1);
      assert.equal(phase.state.attempts, 0);
      assert.deepEqual(phase.rows, []);
    });
  }
});

test('the pinned Catalyst client transmits one JSON batch even if the socket fails after acceptance', async t => {
  const phase = await pendingHandoff(2);
  const { service, rows, state } = phase;
  const { requests, finished } = captureOutboxTransport(t, phase);
  assert.equal((await service().enqueueReportSources()).pending, 3);
  assert.ok(await finished > 0);
  assert.equal(state.reservations, 1);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.headers['Content-Type'], 'application/json');
  assert.match(request.path, /\/project\/[^/]+\/table\/AnalyticsSyncOutbox\/row$/);
  assert.deepEqual(rows.map(row => row.RECORD_TYPE), ['deployment', 'call', 'call']);
});

test('the SDK cannot pull a pending batch after withdrawal or inventory drift during login', async t => {
  for (const reason of ['permission', 'owner', 'scope', 'inventory', 'stop', 'claim', 'expiry', 'concurrent']) {
    await t.test(reason, async child => {
      const phase = await pendingHandoff(1, { holdStop: reason === 'stop', manualStop: reason === 'claim' });
      const { f, app, service, state, rows, stop, journal, inventoryDigest } = phase;
      const { candidates } = reason === 'concurrent'
        ? await preparation(f, journal, inventoryDigest).prepareReportSources() : {};
      const { requests, finished } = captureOutboxTransport(child, phase, () => {
        assert.equal(state.reservations, 1);
        if (reason === 'permission') state.approved = false;
        if (reason === 'owner') state.owner = id('other');
        if (reason === 'scope') app.credential.strictScope = false;
        if (reason === 'inventory') f.rows('CANONICAL_CALL_TABLE')[0].CALL_VERSION++;
        if (reason === 'stop') f.receipts.push(stop);
        if (reason === 'claim') f.receipts.find(row => row.RECEIPT_KIND === 'control_claim').STATUS = 'Pending';
        if (reason === 'expiry') f.clock.value += f.host.config.maxSignatureAgeMs + 1;
        if (reason === 'concurrent') rows.push(...candidates.map((row, i) => ({ ...row, ROWID: String(i + 1) })));
      });
      await assert.rejects(service().enqueueReportSources(), evidenceHeld);
      assert.equal(await finished, 0);
      assert.equal(requests.length, 1);
      assert.equal(rows.length, reason === 'concurrent' ? 2 : 0);
      assert.equal(state.reservations, 1);
    });
  }
});

test('a delayed SDK login or stalled final permission check cannot outlive the outbox timeout', async t => {
  for (const reason of ['login', 'inventory', 'permission']) {
    await t.test(reason, { timeout: 5000 }, async child => {
      const phase = await pendingHandoff();
      const { f, app, service, state, rows } = phase;
      const store = createCatalystStore(app, { ...f.host.config, platformTimeoutMs: 60 });
      f.host.store.insertTelnyxOutboxOnce = store.insertTelnyxOutboxOnce;
      let resume;
      const paused = new Promise(resolve => { resume = resolve; });
      let waiting = false;
      const { requests, finished } = captureOutboxTransport(child, phase, () => {
        if (reason === 'login') { waiting = true; return paused; }
      });
      const query = f.host.store.queryBounded.bind(f.host.store);
      f.host.store.queryBounded = async (...args) => {
        if (reason === 'inventory' && requests.length && args[0] === f.host.config.tables.CANONICAL_CALL_TABLE) {
          waiting = true;
          await paused;
        }
        return query(...args);
      };
      const authority = [];
      const writer = service({ authorize: async ref => {
        if (requests.length) authority.push(ref.signal);
        if (reason === 'permission' && requests.length) {
          waiting = true;
          await paused;
        }
        return !ref.batchOwner || ref.batchOwner === state.owner;
      } });
      try {
        await assert.rejects(writer.enqueueReportSources(), evidenceHeld);
        assert.equal(waiting, true);
        // The SDK must close even if the active read never cooperates.
        if (reason !== 'login') assert.equal(await finished, 0);
        if (reason === 'permission') assert.equal(authority[0].aborted, true);
      } finally { resume(); }
      assert.equal(await finished, 0);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(authority.length, reason === 'permission' ? 1 : 0);
      assert.equal(requests.length, 1);
      assert.equal(state.reservations, 1);
      assert.deepEqual(rows, []);
      await assert.rejects(writer.enqueueReportSources(), evidenceHeld);
      assert.equal(state.reservations, 1);
    });
  }
});

test('a handoff cannot split an oversized cohort, repeat a key or mix deployments', async () => {
  const { f, state, journal, inventoryDigest } = await pendingHandoff();
  const { candidates } = await preparation(f, journal, inventoryDigest).prepareReportSources();
  const [deployment, call] = candidates;
  let approvals = 0;
  for (const batch of [
    [],
    [deployment, deployment],
    [deployment, { ...call, DEPLOYMENT_KEY: id('other deployment') }],
    Array.from({ length: 100 }, (_, i) => ({ ...call, OUTBOX_KEY: id(i) })),
    Array.from({ length: 60 }, (_, i) => ({ ...call, OUTBOX_KEY: id(i), PAYLOAD_JSON: 'a'.repeat(9500) })),
  ]) {
    await assert.rejects(f.host.store.insertTelnyxOutboxOnce(batch, async () => { approvals++; return true; }),
      evidenceHeld);
  }
  assert.equal(approvals, 0);
  assert.equal(state.attempts, 0);
});

test('a missing reservation reply or lost batch owner holds the same grant across a cold start', async () => {
  for (const alter of [
    state => { state.onReserve = () => { throw new Error('lost reservation reply'); }; },
    state => { state.onReserve = () => { state.owner = id('different batch'); }; },
  ]) {
    const { service, state } = await pendingHandoff();
    alter(state);
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    state.onReserve = undefined;
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    assert.equal(state.attempts, 0);
    assert.equal(state.reservations, 2);
  }
  const { service, state } = await pendingHandoff(2);
  state.onWrite = () => { state.owner = id('later owner'); };
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 1);
  assert.equal(state.reservations, 1);
});

test('a concurrent exact owner cannot clear a denied batch reservation for subsequent calls', async () => {
  const { f, service, state, rows, journal, inventoryDigest } = await pendingHandoff();
  const { candidates } = await preparation(f, journal, inventoryDigest).prepareReportSources();
  const writer = service({
    reserveBatch: async () => {
      rows.push({ ...candidates[0], ROWID: '100' });
      return false;
    },
    authorize: async () => true,
  });
  await assert.rejects(writer.enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 0);
  assert.equal(rows.length, 1);
});

test('handoff checks the full cohort after metadata and reads pending status after the final recheck', async () => {
  for (const driftAt of [1, 2, 3]) {
    const { f, service, state } = await pendingHandoff(1);
    state.beforeSend = () => {
      if (state.metadata === driftAt) f.rows('CANONICAL_CALL_TABLE')[0].CALL_VERSION++;
    };
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    assert.equal(state.attempts, driftAt === 3 ? 1 : 0);
  }
  const { f, service, state, rows } = await pendingHandoff();
  const store = f.host.store;
  const query = store.queryBounded.bind(store);
  store.queryBounded = async (...args) => {
    if (rows.length && args[0] === f.host.config.tables.CANONICAL_CALL_TABLE) {
      rows[0].SYNC_STATUS = 'Claimed';
    }
    return query(...args);
  };
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 1);
  assert.equal(rows[0].SYNC_STATUS, 'Claimed');
});

test('read-only handoff checks the same Development identity and physical schema without a batch grant', async () => {
  const { service, state, columns, app } = await pendingHandoff();
  const result = await service().enqueueReportSources();
  const reader = service({}, true);
  assert.deepEqual(Object.keys(reader), ['verifyQueuedSources']);
  assert.deepEqual(await reader.verifyQueuedSources(), result);
  columns.push({ column_name: 'SyncKey', is_mandatory: true, is_unique: true });
  await assert.rejects(reader.verifyQueuedSources(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  await assert.rejects(service().enqueueReportSources(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  columns.pop();
  state.beforeSend = () => { app.credential.strictScope = false; };
  await assert.rejects(reader.verifyQueuedSources(), evidenceHeld);
  assert.equal(state.attempts, 1);
  assert.equal(state.reservations, 1);
});

test('a changed outbox, disputed owner or started import cannot acquire new pending rows', async () => {
  const { rows, state, service, columns } = await pendingHandoff();
  columns.push({ column_name: 'SyncKey', is_mandatory: true, is_unique: true });
  await assert.rejects(service().enqueueReportSources(), { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
  assert.equal(state.attempts, 0);
  columns.pop();
  await service().enqueueReportSources();
  const [deployment, call] = rows;
  for (const change of [{ PAYLOAD_HASH: id('wrong') }, { SYNC_STATUS: 'Submitted' }, { SyncKey: 'legacy' },
    { RECORD_TYPE: 'final_test_result' }, { OUTBOX_KEY: id('different') }, { CLAIM_COUNT: 1 }]) {
    rows.splice(0, rows.length, { ...call, ...change });
    await assert.rejects(service().enqueueReportSources(), evidenceHeld);
    assert.equal(state.attempts, 1);
  }
  rows.splice(0, rows.length, deployment, deployment);
  await assert.rejects(service().verifyQueuedSources(), evidenceHeld);
});

test('pending handoff requires final intake, original restoration, current authority and no late Stop', async () => {
  const missing = await pendingHandoff(1, { noIntake: true });
  await assert.rejects(missing.service().enqueueReportSources(), evidenceHeld);
  assert.equal(missing.state.attempts, 0);
  const { f, service, state, stop, restoration } = await pendingHandoff(1, { holdStop: true });
  assert.throws(() => service({ finalResultCandidate: {} }), evidenceHeld);
  await assert.rejects(service({ enqueueForInventoryDigest: id('wrong') }).enqueueReportSources(), evidenceHeld);
  await assert.rejects(service({ automaticRestoration: { ...restoration, readRestoration: async () => [] } })
    .enqueueReportSources(), evidenceHeld);
  state.beforeSend = () => { state.approved = false; };
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  state.approved = true;
  state.beforeSend = () => { f.clock.value += f.host.config.maxSignatureAgeMs + 1; };
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  state.beforeSend = () => f.receipts.push(stop);
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 0);
});

test('handoff never moves to a different project, deployment or queue during metadata readback', async () => {
  for (const alter of [
    ({ app }) => { app.config = Object.freeze({ ...app.config, projectId: '100000009' }); },
    ({ app }) => { app.credential.strictScope = false; },
    ({ f }) => { f.deployment.COUNT_VERSION++; },
    ({ f }) => { f.deployment.REPORT_RECONCILIATION_STATUS = 'Completed'; },
    ({ f }) => { f.receipts.push({ DEPLOYMENT_ID: f.deployment.DEPLOYMENT_ID, RECEIPT_KIND: 'telnyx_dispute' }); },
  ]) {
    const phase = await pendingHandoff(0);
    phase.state.beforeSend = () => alter(phase);
    await assert.rejects(phase.service().enqueueReportSources(), evidenceHeld);
    assert.equal(phase.state.attempts, 0);
  }
});

test('an interrupted batch preserves ownership and a new approved pass only inserts missing sources', async () => {
  const { f, rows, state, service } = await pendingHandoff(2);
  state.accepted = 1;
  await assert.rejects(service().enqueueReportSources(), evidenceHeld);
  assert.equal(state.attempts, 1);
  const original = structuredClone(rows[0]);
  state.accepted = undefined;
  state.owner = undefined; // The host issued a distinct grant after reviewing the prior prefix.
  f.clock.value += 1000;
  assert.equal((await service().enqueueReportSources()).pending, 3);
  assert.equal(state.attempts, 2);
  assert.deepEqual(state.sizes, [3, 2]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], original);
  assert.equal(rows[1].RECORD_TYPE, 'call');
});

test('admission rejects a signed activation without the original route and four independent verifiers', async () => {
  for (const changed of [
    { routeEvidenceRef: id('route-A') }, { terminalSigner: admission },
    { operatorKey: admission.publicKey }, { observerKey: admission.publicKey }, { operatorKey: terminal.publicKey },
    { observerKey: terminal.publicKey }, { operatorKey: restorationVerifier },
  ]) {
    const f = setup(changed);
    const before = structuredClone(f.host.store.rows);
    await assert.rejects(f.admit(), evidenceHeld);
    assert.deepEqual(f.host.store.rows, before);
  }
});

test('losing the public pins on the same reader blocks replay but settles the original seal exactly once', async () => {
  const f = setup();
  const input = f.admissionCandidate();
  let readTerminal;
  input.readTerminal = (...args) => readTerminal(...args);
  const service = createRuntimeService({ ...f.host, telnyxTerminal: input });
  const { admissionSeal } = await service.admit();
  readTerminal = f.candidate(1, { ended: { admissionSeal } }).readTerminal;
  delete input.admissionRestoration;
  await assert.rejects(service.admit(), evidenceHeld);
  f.clock.value += 5000;
  assert.deepEqual(await service.settle(), { status: 'ConnectedIntakeHeld', duplicate: false });
  assert.deepEqual(await service.settle(), { status: 'ConnectedIntakeHeld', duplicate: true });
  assert.equal(f.calls.length, 1);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('new and replayed admissions require only the exact public restoration binding before any reservation', async () => {
  const { f, control } = stopFixture();
  const source = f.admissionCandidate();
  const pin = source.admissionRestoration;
  let reads = 0;
  const unexpected = () => { reads++; };
  const extra = Object.defineProperty({ ...pin }, 'readStop', { value: unexpected });
  const service = change => createRuntimeService({ ...f.host, telnyxTerminal: {
    ...source, readAdmission: unexpected, ...change,
  } });
  for (const replay of [false, true]) {
    if (replay) assert.equal((await f.admit()).duplicate, false);
    const before = structuredClone(f.host.store.rows);
    await assert.rejects(createRuntimeService({ ...f.host, telnyxTerminal: f.candidate() }).admit(), evidenceHeld);
    for (const admissionRestoration of [undefined, null, {}, extra,
      { ...pin, originalRoute: id('other') }, { ...pin, observerKey: operatorVerifier },
      { ...pin, operatorKey: admission.privateKey }, { ...pin, readRestoration: unexpected },
      { ...pin, operatorKey: pin.observerKey, observerKey: pin.operatorKey },
    ]) await assert.rejects(service({ admissionRestoration }).admit(), evidenceHeld);
    await assert.rejects(service({ readStop: unexpected }).admit(), evidenceHeld);
    assert.equal(reads, 0);
    assert.deepEqual(f.host.store.rows, before);
  }
  assert.equal((await f.admit()).duplicate, true);
  assert.equal((await control().holdAdmissions()).status, 'AdmissionsHeld');
  // Settlement uses the original admission seal without any new restoration inputs.
  assert.equal((await f.run()).status, 'ConnectedIntakeHeld');
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal((await control().observeRestoration()).status, 'OriginalHandlingObserved');
});

test('private stop blocks new and replayed admissions while prior calls settle without releasing a report', async () => {
  const { f, control } = stopFixture();
  await f.admit(1);
  f.clock.value += 10;
  const before = structuredClone(f.deployment);
  const service = control();
  assert.deepEqual(Object.keys(service).sort(), ['holdAdmissions', 'observeRestoration']);
  await assert.rejects(service.observeRestoration(), evidenceHeld);
  assert.deepEqual(await service.holdAdmissions(), { status: 'AdmissionsHeld' });
  assert.deepEqual(await control().holdAdmissions(), { status: 'AdmissionsHeld' });
  assert.deepEqual(f.deployment, before);
  await assert.rejects(f.admit(2), evidenceHeld);
  await assert.rejects(f.admit(1), evidenceHeld);
  assert.equal(f.receipts.length, 5);
  assert.deepEqual(await control().observeRestoration(), { status: 'OriginalHandlingObserved' });
  assert.deepEqual(await f.run(1), { status: 'ConnectedIntakeHeld', duplicate: false });
  assert.equal((await f.run(1)).duplicate, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  await expire(f);
  await assert.rejects(inventory(f, inventoryInput(f, [1])), evidenceHeld);
  assert.equal(f.rows('OPERATION_TABLE').length + f.rows('NOTIFICATION_TABLE').length, 0);
});

test('private stop is pinned to the approved route and separate operator and observer keys', async () => {
  const { f, control, readStop } = stopFixture();
  const held = async options => control(options).holdAdmissions();
  for (const change of [{ operatorKey: admission.publicKey }, { observerKey: terminal.publicKey },
    { originalRoute: id('replacement') }, { binding: setup().candidate().binding },
    { readStop: async () => [] }, { readStop: ref => readStop(ref, { scope: id('another deployment') }) },
    { readStop: ref => readStop(ref, { observedAt: f.clock.value - 1 }) },
    { readStop: ref => readStop(ref, { action: 'resume' }) }]) {
    await assert.rejects(held(change), evidenceHeld);
  }
  assert.equal(f.receipts.length, 0);
});

test('private stop requires a fresh, matching independent observation even on replay', async () => {
  const { f, control, readRestoration } = stopFixture();
  await control().holdAdmissions();
  let prior;
  const reader = async ref => prior ??= await readRestoration(ref);
  await control({ readRestoration: reader }).observeRestoration();
  await assert.rejects(control({ readRestoration: reader }).observeRestoration(), evidenceHeld);
  for (const changes of [{ originalRoute: id('different') }, { forwarding: 'active' }, { stopRef: id('prior') },
    { scope: id('other') }, { observedAt: f.clock.value - 1 }, { observedAt: f.clock.value + 1 }]) {
    await assert.rejects(control({ readRestoration: ref => readRestoration(ref, changes) }).observeRestoration(),
      evidenceHeld);
  }
  f.receipts[0].PAYLOAD_FINGERPRINT = id('wrong');
  await assert.rejects(control().observeRestoration(), evidenceHeld);
  await assert.rejects(control().holdAdmissions(), evidenceHeld);
  await assert.rejects(f.admit(1), evidenceHeld);
  assert.equal(f.receipts.length, 1);
});

function changeVerifiedActivation(f) {
  const { store, config } = f.host;
  const activation = store.authorizationRows.find(row => row.EVENT_KEY === f.deployment.ACTIVATION_EVENT_KEY);
  const data = JSON.parse(activation.EVENT_DATA_JSON);
  data.controlBinding.idempotencyKey = '00000000-0000-4000-8000-000000000099';
  activation.EVENT_DATA_JSON = JSON.stringify(data);
  activation.PAYLOAD_FINGERPRINT = authorizationReceiptFingerprint(config.authorizationEventSecret,
    activation.EVENT_DATA_JSON);
}

test('private stop holds restoration if the deployment, signed activation or Stop changes during observation', async () => {
  for (const fault of ['deployment', 'activation', 'replaced stop', 'changed stop']) {
    const { f, control, readRestoration } = stopFixture();
    await control().holdAdmissions();
    let observations = 0;
    const service = control({ readRestoration: async ref => {
      observations++;
      const proof = await readRestoration(ref);
      if (fault === 'deployment') f.deployment.ROWID = '777';
      if (fault === 'activation') changeVerifiedActivation(f);
      if (fault === 'replaced stop') f.receipts[0].ROWID = '778';
      if (fault === 'changed stop') f.receipts[0].PAYLOAD_FINGERPRINT = id('wrong');
      return proof;
    } });
    await assert.rejects(service.observeRestoration(), evidenceHeld);
    assert.equal(observations, 1);
    await assert.rejects(f.admit(2), evidenceHeld);
    assert.equal(f.receipts.length, 1);
  }
});

test('private stop includes both ownership reads in the restoration freshness window', async () => {
  for (const overrun of ['before', 'after']) {
    const { f, control, readRestoration } = stopFixture();
    await control().holdAdmissions();
    const { store, config } = f.host;
    const query = store.queryBounded.bind(store);
    let observations = 0;
    store.queryBounded = async (...args) => {
      if (args[5]?.RECEIPT_KIND === 'telnyx_operator_stop') {
        f.clock.value += observations ? 1 : config.maxSignatureAgeMs + Number(overrun === 'before');
      }
      return query(...args);
    };
    const service = control({ readRestoration: ref => { observations++; return readRestoration(ref); } });
    await assert.rejects(service.observeRestoration(), evidenceHeld);
    assert.equal(observations, overrun === 'before' ? 0 : 1);
  }
});

test('private stop keeps an in-flight settlement and needs a fresh restoration observation after it', async () => {
  const { f, control, readRestoration } = stopFixture();
  await f.admit(1);
  f.clock.value += 10;
  await control().holdAdmissions();
  const service = control({ readRestoration: async ref => {
    const proof = await readRestoration(ref);
    await f.run(1);
    return proof;
  } });
  await assert.rejects(service.observeRestoration(), evidenceHeld);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.deepEqual(await control().observeRestoration(), { status: 'OriginalHandlingObserved' });
  await assert.rejects(f.admit(2), evidenceHeld);
  assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_operator_stop').length, 1);
});

test('private stop recovers a lost write reply through ownership readback without a second insert', async () => {
  const { f, control } = stopFixture();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  let writes = 0;
  f.host.store.insertUnique = async (...args) => {
    writes++;
    await insert(...args);
    throw new Error('response lost');
  };
  await control().holdAdmissions();
  await control().holdAdmissions();
  assert.equal(writes, 1);
  assert.equal(f.receipts.length, 1);
});

test('private stop cannot strand a sealed admission during delayed persistence or in the same tick', async () => {
  for (const delay of [0, 1]) {
    const { f, control } = stopFixture();
    const insert = f.host.store.insertUnique.bind(f.host.store);
    f.host.store.insertUnique = async (...args) => {
      if (args[2].RECEIPT_KIND === 'telnyx_operator_stop') {
        f.clock.value += delay;
        assert.equal((await f.admit(1)).status, 'AdmissionRecorded');
      }
      return insert(...args);
    };
    await control().holdAdmissions();
    await assert.rejects(f.admit(2), evidenceHeld);
    assert.equal((await f.run(1)).status, 'ConnectedIntakeHeld');
    assert.equal(f.deployment.HANDLED_COUNT, 1);
  }
});

test('private stop interrupts admission before the final seal can be returned', async () => {
  const { f, control } = stopFixture();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].RECEIPT_KIND === 'telnyx_admission') await control().holdAdmissions();
    return result;
  };
  await assert.rejects(f.admit(1), evidenceHeld);
  await assert.rejects(f.admit(1), evidenceHeld);
  await assert.rejects(f.run(1), evidenceHeld);
  assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
});

for (const replay of [false, true]) {
  test(`manual hold committed before the last terminal lookup blocks a ${replay ? 'replayed' : 'new'} seal`, async () => {
    const { f, control } = stopFixture();
    if (replay) await f.admit();
    const { store, config } = f.host;
    const { binding, admissionRef } = f.candidate();
    const terminalKey = 'tel_' + keyedDigest(config.eventSecret, purpose + '/admission', [binding.accountRef, admissionRef]);
    const blocked = store.hasTelnyxAdmissionBlocker;
    store.hasTelnyxAdmissionBlocker = async (stop, ended) => {
      assert.equal(ended, terminalKey);
      assert.deepEqual(await control().holdAdmissions(), { status: 'AdmissionsHeld' });
      return blocked(stop, ended);
    };
    await assert.rejects(f.admit(), evidenceHeld);
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_operator_stop').length, 1);
    assert.equal(f.deployment.HANDLED_COUNT + f.calls.length, 0);
  });
}

test('admission holds on an unavailable or uncertain combined lookup without repeating the reservation', async () => {
  const f = setup();
  const { store, config } = f.host;
  const blocked = store.hasTelnyxAdmissionBlocker;
  delete store.hasTelnyxAdmissionBlocker;
  await assert.rejects(f.admit(), evidenceHeld);
  assert.equal(f.receipts.length, 0);
  let requests = 0;
  store.hasTelnyxAdmissionBlocker = createCatalystStore({ datastore() { assert.fail(); },
    zcql: () => ({ async executeZCQLQuery() {
      if (++requests === 1) throw new Error('lost read response');
      return null;
    } }),
  }, config).hasTelnyxAdmissionBlocker;
  await assert.rejects(f.admit(), { code: 'CATALYST_QUERY_FAILED' });
  const reserved = structuredClone(f.receipts);
  assert.equal(reserved.length, 4);
  await assert.rejects(f.admit(), { code: 'CATALYST_RESPONSE_INVALID' });
  assert.equal(requests, 2);
  assert.deepEqual(f.receipts, reserved);
  store.hasTelnyxAdmissionBlocker = blocked;
  assert.equal((await f.admit()).duplicate, true);
  assert.deepEqual(f.receipts, reserved);
});

test('private stop survives a new event secret and detects changed receipt ownership', async () => {
  const { f, control } = stopFixture();
  await control().holdAdmissions();
  const changed = { ...f.host.config, eventSecret: 'z'.repeat(50) };
  await assert.rejects(createRuntimeService({ ...f.host, config: changed, telnyxTerminal: f.admissionCandidate(1) }).admit(),
    evidenceHeld);
  f.receipts[0].EVENT_KEY = 'tel_' + id('changed');
  await assert.rejects(f.admit(1), evidenceHeld);
  await assert.rejects(control().holdAdmissions(), evidenceHeld);
  await assert.rejects(control().observeRestoration(), evidenceHeld);
  assert.equal(f.receipts.length, 1);
});

test('private stop rejects a restoration readback when the clock retreats during its final lookup', async () => {
  const { f, control, readRestoration } = stopFixture();
  await control().holdAdmissions();
  const unique = f.host.store.unique.bind(f.host.store);
  await assert.rejects(control({ readRestoration: ref => {
    f.host.store.unique = async (...args) => {
      if (args[2] === f.receipts[0].EVENT_KEY) f.clock.value -= 1;
      return unique(...args);
    };
    return readRestoration(ref);
  } }).observeRestoration(), evidenceHeld);
});

test('private stop resolves concurrent signed requests to a single durable hold', async () => {
  const { f, control } = stopFixture();
  const results = await Promise.all([control().holdAdmissions(), control().holdAdmissions()]);
  assert.deepEqual(results.map(r => r.status), ['AdmissionsHeld', 'AdmissionsHeld']);
  assert.equal(f.receipts.length, 1);
  await assert.rejects(f.admit(1), evidenceHeld);
});

async function restorationJob(f, cutoffInput, logs = []) {
  const job = createAutomaticCutoffJobHandler({
    telnyxTerminal: { ...cutoffInput, includeManualRestoration: true },
    catalystSdk: f.catalystSdk, environment: f.env, now: f.host.now, storeFactory: () => f.host.store,
    artifactSourceRevision: f.host.config.sourceRevision,
    logger: createSafeConsoleLogger({ log: line => logs.push(JSON.parse(line)) }),
  });
  let completed = 0;
  const result = await job(retryJobRequest(f.env, { mode: 'automatic_cutoff' }),
    { closeWithSuccess() { completed++; } });
  assert.equal(completed, 1);
  return result;
}

test('a one-time operator schedule rounds forward without extending admission or delaying a due check', async () => {
  const { f, cutoffInput } = stopFixture({ actualStartAt: '2026-08-20T12:00:00.001Z' });
  const plan = await restorationJob(f, cutoffInput);
  assert.equal(plan.expiresAt, '2026-08-27T12:00:00.001Z');
  assert.equal(plan.operatorSchedule.date, '2026-08-27');
  assert.equal(plan.operatorSchedule.time, '12:00:01');
  f.clock.value = Date.parse(plan.expiresAt);
  const closed = await restorationJob(f, cutoffInput);
  assert.equal(closed.manualRestoration.stoppedAt, plan.expiresAt);
  await assert.rejects(f.admit(3), evidenceHeld);
});

test('private restoration Job exposes only confirmed closure work and logs no activation details', async () => {
  const { f, cutoffInput, cutoff } = stopFixture();
  const logs = [];
  const expiresAt = f.deployment.EXPIRES_AT;
  f.clock.value = Date.parse(expiresAt) - 1;
  const plan = await restorationJob(f, cutoffInput, logs);
  const { operatorSchedule, ...timing } = plan;
  assert.deepEqual(timing, { status: 'AutomaticCutoffNotDue', expiresAt });
  assert.ok(Object.isFrozen(operatorSchedule));
  assert.equal(operatorSchedule.type, 'OneTime');
  assert.equal(operatorSchedule.timeZone, 'UTC');
  assert.equal(operatorSchedule.mode, 'automatic_cutoff');
  assert.equal(operatorSchedule.retries, 0);
  assert.equal(operatorSchedule.status, 'ScheduleUnverified');
  assert.match(operatorSchedule.cronName, /^rdc[a-f0-9]{16}$/);
  assert.match(operatorSchedule.jobName, /^rdj[a-f0-9]{16}$/);
  const runAt = Date.parse(operatorSchedule.date + 'T' + operatorSchedule.time + 'Z');
  assert.ok(runAt >= Date.parse(expiresAt) && runAt - Date.parse(expiresAt) < 1000);
  assert.deepEqual(await cutoff({ includeManualRestoration: true }).checkAutomaticCutoff(), plan);
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), timing);
  assert.equal(logs[0].state, 'AutomaticCutoffNotDue');
  f.clock.value++;
  const { store } = f.host;
  const mutate = store.mutate.bind(store);
  store.mutate = async (...args) => {
    args[4](structuredClone(f.deployment));
    throw new Error('expiry not persisted');
  };
  await assert.rejects(restorationJob(f, cutoffInput, logs), evidenceHeld);
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  assert.equal(logs.some(row => row.event === 'manual_restoration_required'), false);
  store.mutate = mutate;
  const result = await restorationJob(f, cutoffInput, logs);
  assert.equal(Object.hasOwn(result, 'operatorSchedule'), false);
  const activationRef = id(canonicalJson(cutoffInput.binding));
  assert.deepEqual(result.manualRestoration, {
    requestId: id(JSON.stringify([purpose, 'manual-restoration/1', activationRef])), activationRef,
    status: 'ManualRestorationRequired', action: 'restore_original_handling',
    instruction: 'Check the original line now. Restore its approved handling if needed, then verify test forwarding is off.',
    stoppedAt: expiresAt, stopReason: 'seven_day_limit_reached',
  });
  assert.ok(Object.isFrozen(result.manualRestoration));
  assert.deepEqual(logs.at(-1), { level: 'info', event: 'manual_restoration_required', state: 'ManualRestorationRequired' });
  const before = structuredClone(store.rows);
  assert.deepEqual(await cutoff({ includeManualRestoration: true }).checkAutomaticCutoff(), result);
  assert.equal(Object.hasOwn(await cutoff().checkAutomaticCutoff(), 'manualRestoration'), false);
  assert.deepEqual(store.rows, before);
  const second = f.candidate(1, { company: 'B' });
  const other = await restorationJob(f, { ...cutoffInput, binding: second.binding });
  assert.notEqual(other.manualRestoration.requestId, result.manualRestoration.requestId);
});

test('the 25th call immediately returns one restoration item across restart, late overshoot and expiry', async () => {
  const { f, cutoffInput } = stopFixture();
  const sources = { admissionRestoration: cutoffInput.automaticCutoff, includeManualRestoration: true };
  for (let i = 1; i <= 23; i++) await f.connected(i);
  assert.deepEqual(await f.connected(24, { sources }), { status: 'ConnectedIntakeHeld', duplicate: false });
  await f.admit(25);
  await f.admit(26);
  const end = Date.parse(f.deployment.EXPIRES_AT);
  f.clock.value = end - 1;
  const { manualRestoration } = await f.run(25, { sources });
  assert.equal(manualRestoration.stopReason, 'call_limit_reached');
  assert.equal(manualRestoration.stoppedAt, new Date(end - 1).toISOString());
  assert.deepEqual(await f.run(25), { status: 'ConnectedIntakeHeld', duplicate: true });
  assert.deepEqual((await f.run(25, { sources })).manualRestoration, manualRestoration);
  f.clock.value = end + 1;
  assert.deepEqual((await f.run(26, { sources })).manualRestoration, manualRestoration);
  const before = structuredClone(f.host.store.rows);
  const result = await restorationJob(f, cutoffInput);
  assert.deepEqual(result.manualRestoration, manualRestoration);
  assert.equal(result.inFlightOvershoot, 1);
  assert.deepEqual(f.host.store.rows, before);
});

test('a lost 25th count reply leaves the same private work available before terminal recovery', async () => {
  const { f, cutoffInput } = stopFixture();
  const sources = { admissionRestoration: cutoffInput.automaticCutoff, includeManualRestoration: true };
  for (let i = 1; i <= 24; i++) await f.connected(i);
  await f.admit(25);
  const { store } = f.host;
  const mutate = store.mutate.bind(store);
  store.mutate = async (...args) => {
    const row = await mutate(...args);
    if (args[3] === 'COUNT_VERSION') {
      store.mutate = mutate;
      throw new Error('lost count reply');
    }
    return row;
  };
  await assert.rejects(f.run(25, { sources }), /lost count reply/);
  const before = structuredClone(store.rows);
  const result = await restorationJob(f, cutoffInput);
  assert.equal(result.manualRestoration.status, 'ManualRestorationRequired');
  assert.deepEqual(store.rows, before);
  f.clock.value += 31_000;
  assert.deepEqual((await f.run(25, { sources })).manualRestoration, result.manualRestoration);
  assert.equal(f.deployment.HANDLED_COUNT, 25);
});

test('restoration projections cannot switch routes or claim an operator Stop as automatic', async () => {
  const { f, control, cutoffInput } = stopFixture();
  const source = f.admissionCandidate();
  assert.throws(() => createRuntimeService({ ...f.host, telnyxTerminal: { ...source, includeManualRestoration: true,
    admissionRestoration: { ...source.admissionRestoration, originalRoute: id('different') } } }), evidenceHeld);
  await control().holdAdmissions();
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(restorationJob(f, cutoffInput), evidenceHeld);
  assert.deepEqual(f.host.store.rows, before);
});

test('private cutoff closes only the selected quiet test at 168 hours and recovers a lost response', async () => {
  const { f, cutoff, automatic } = stopFixture();
  const [selected, other] = f.rows('DEPLOYMENT_TABLE');
  const untouched = structuredClone(other);
  const expiresAt = selected.EXPIRES_AT;
  const version = selected.COUNT_VERSION;
  const { store, config } = f.host;
  const mutate = store.mutate.bind(store);
  let attempts = 0;
  store.mutate = async (...args) => {
    attempts++;
    assert.deepEqual(args.slice(0, 4), [config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID',
      selected.DEPLOYMENT_ID, 'COUNT_VERSION']);
    assert.equal(args[5], 1);
    await mutate(...args);
    throw new Error('lost expiry response');
  };
  f.clock.value = Date.parse(expiresAt) - 1;
  assert.deepEqual(Object.keys(cutoff()), ['checkAutomaticCutoff']);
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), { status: 'AutomaticCutoffNotDue', expiresAt });
  assert.equal(attempts, 0);
  f.clock.value++;
  const closed = { status: 'AutomaticCutoffRestorationRequired', connectedCalls: 0,
    inFlightOvershoot: 0, stoppedAt: expiresAt, stopReason: 'seven_day_limit_reached' };
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), closed);
  f.clock.value += 60000;
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), closed);
  assert.equal(attempts, 1);
  assert.equal(selected.COUNT_VERSION, version + 1);
  assert.equal(selected.REPORT_RECONCILIATION_STATUS, 'Pending');
  assert.deepEqual(other, untouched);
  assert.equal((await automatic().observeAutomaticRestoration()).connectedCalls, 0);
  for (const table of ['NOTIFICATION_TABLE', 'OPERATION_TABLE', 'ANALYTICS_OUTBOX_TABLE', 'EVENT_RECEIPT_TABLE']) {
    assert.equal(f.rows(table).length, 0);
  }
});

test('private cutoff requires the original activation and route and never supersedes a manual stop', async () => {
  const { f, control, cutoff, restoration } = stopFixture();
  const { binding } = f.candidate();
  const { operatorKey, observerKey } = restoration;
  assert.throws(() => cutoff({ automaticCutoff: { operatorKey, observerKey, originalRoute: id('wrong') } }), evidenceHeld);
  assert.throws(() => cutoff({ ...inventoryInput(f) }), evidenceHeld);
  const earlier = f.clock.value;
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(cutoff().checkAutomaticCutoff(binding.deploymentId), evidenceHeld);
  await assert.rejects(cutoff({ binding: { ...binding, journeyId: 'journey_b' } }).checkAutomaticCutoff(), evidenceHeld);
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  f.clock.value = earlier;
  await control().holdAdmissions();
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
  assert.deepEqual(f.host.store.rows, before);
});

test('private cutoff rejects a premature expiry watermark or missing version on either read', async t => {
  for (const fault of ['watermark', 'version']) for (const snapshot of [1, 2]) {
    await t.test(`${fault} on read ${snapshot}`, async () => {
      const { f, cutoff } = stopFixture();
      f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
      await cutoff().checkAutomaticCutoff();
      const { store, config } = f.host;
      const unique = store.unique.bind(store);
      let reads = 0;
      store.unique = async (...args) => {
        const row = await unique(...args);
        if (args[0] === config.tables.DEPLOYMENT_TABLE && ++reads === snapshot) {
          if (fault === 'watermark') row.UPDATED_AT = new Date(f.clock.value - 1).toISOString();
          else row.COUNT_VERSION--;
        }
        return row;
      };
      await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
    });
  }
});

test('private cutoff never combines two different verified activation decisions', async () => {
  const { f, cutoff } = stopFixture();
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await cutoff().checkAutomaticCutoff();
  const { store, config } = f.host;
  const unique = store.unique.bind(store);
  let reads = 0;
  store.unique = async (...args) => {
    if (args[0] === config.tables.DEPLOYMENT_TABLE && ++reads === 2) {
      const index = store.authorizationRows.findIndex(row => row.EVENT_KEY === f.deployment.ACTIVATION_EVENT_KEY);
      const activation = { ...store.authorizationRows[index] };
      const data = JSON.parse(activation.EVENT_DATA_JSON);
      data.controlBinding.idempotencyKey = '00000000-0000-4000-8000-000000000099';
      activation.EVENT_DATA_JSON = JSON.stringify(data);
      activation.PAYLOAD_FINGERPRINT = authorizationReceiptFingerprint(config.authorizationEventSecret,
        activation.EVENT_DATA_JSON);
      store.authorizationRows[index] = activation;
    }
    return unique(...args);
  };
  await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
});

test('private cutoff preserves a 25th count that wins while the expiry worker reads Stop', async () => {
  const { f, cutoff } = stopFixture();
  for (let i = 1; i <= 24; i++) await f.connected(i);
  await f.admit(25);
  const { store } = f.host;
  const end = Date.parse(f.deployment.EXPIRES_AT);
  const version = f.deployment.COUNT_VERSION;
  f.clock.value = end - 1;
  const query = store.queryBounded.bind(store);
  store.queryBounded = async (...args) => {
    if (args[5]?.RECEIPT_KIND === 'telnyx_operator_stop') {
      store.queryBounded = query;
      await f.run(25);
      f.clock.value = end;
    }
    return query(...args);
  };
  const result = await cutoff().checkAutomaticCutoff();
  assert.deepEqual(result, { status: 'AutomaticCutoffRestorationRequired', connectedCalls: 25,
    inFlightOvershoot: 0, stoppedAt: new Date(end - 1).toISOString(), stopReason: 'call_limit_reached' });
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), result);
  assert.equal(f.deployment.COUNT_VERSION, version + 1);
});

test('a late 25th count cannot retroactively justify an earlier 24-call limit snapshot', async () => {
  const { f, cutoff } = stopFixture();
  for (let i = 1; i <= 25; i++) await f.connected(i);
  const { store, config } = f.host;
  const unique = store.unique.bind(store);
  store.unique = async (...args) => {
    const row = await unique(...args);
    if (args[0] === config.tables.DEPLOYMENT_TABLE) {
      store.unique = unique;
      row.HANDLED_COUNT--;
      row.COUNT_VERSION--;
      row.COUNTED_CALL_KEYS_JSON = JSON.stringify(JSON.parse(row.COUNTED_CALL_KEYS_JSON).slice(0, -1));
    }
    return row;
  };
  await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
});

test('private cutoff holds an unconfirmed expiry, changed deployment or overlapping Stop without replay', async () => {
  for (const fault of ['lost', 'changed', 'stop']) {
    const { f, cutoff, control } = stopFixture();
    await control().holdAdmissions();
    const stop = f.receipts.pop();
    f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 1;
    const { store } = f.host;
    const mutate = store.mutate.bind(store);
    let attempts = 0;
    store.mutate = async (...args) => {
      attempts++;
      if (fault === 'changed') f.deployment.ROWID = '777';
      if (fault === 'lost') {
        args[4](structuredClone(f.deployment));
        throw new Error('no confirmation');
      }
      const written = await mutate(...args);
      if (fault === 'stop') f.receipts.push(stop);
      return written;
    };
    await assert.rejects(cutoff().checkAutomaticCutoff(), evidenceHeld);
    assert.equal(attempts, 1);
    assert.equal(f.deployment.TEST_STATUS, fault === 'stop' ? 'Completed' : 'Live');
    assert.equal(f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
  }
});

function cutoffHandling({ f, cutoffInput, restoration }, changes = {}, extra = {}) {
  const { binding, admissionKey, terminalKey } = cutoffInput;
  return createRuntimeService({ ...f.host, telnyxTerminal: {
    binding, admissionKey, terminalKey, cutoffHandling: { ...restoration, ...changes }, ...extra,
  } });
}

test('cutoff handling is read-only and needs a confirmed closure and a fresh independent observation', async () => {
  const fixture = stopFixture();
  const { f, cutoff, cutoffInput, readRestoration } = fixture;
  let first;
  const check = cutoffHandling(fixture, { readRestoration: ref => first ??= readRestoration(ref) });
  assert.deepEqual(Object.keys(check), ['observeCutoffHandling']);
  assert.throws(() => cutoffHandling(fixture, { observerKey: admission.publicKey }), evidenceHeld);
  assert.throws(() => cutoffHandling(fixture, { originalRoute: id('other') }), evidenceHeld);
  assert.throws(() => cutoffHandling(fixture, {}, cutoffInput), evidenceHeld);
  assert.throws(() => cutoffHandling(fixture, {}, inventoryInput(f)), evidenceHeld);
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(check.observeCutoffHandling(), evidenceHeld);
  assert.equal(first, undefined);
  assert.equal(f.deployment.TEST_STATUS, 'Live');
  await cutoff().checkAutomaticCutoff();
  const before = structuredClone(f.host.store.rows);
  await assert.rejects(check.observeCutoffHandling(f.deployment.DEPLOYMENT_ID), evidenceHeld);
  assert.deepEqual(await check.observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  await assert.rejects(check.observeCutoffHandling(), evidenceHeld);
  for (const changes of [{ forwarding: 'active' }, { originalRoute: id('other') }, { stopRef: id('other') },
    { observedAt: f.clock.value - 1 }]) {
    await assert.rejects(cutoffHandling(fixture, {
      readRestoration: ref => readRestoration(ref, changes),
    }).observeCutoffHandling(), evidenceHeld);
  }
  assert.deepEqual(f.host.store.rows, before);
});

test('cutoff handling can be checked on call 25 without treating a pending admission as settled', async () => {
  const fixture = stopFixture();
  const { f, automatic, cutoff, readRestoration } = fixture;
  const indexes = Array.from({ length: 26 }, (_, i) => i + 1);
  for (const i of indexes.slice(0, 24)) await f.connected(i);
  await f.admit(25);
  await f.admit(26);
  await f.run(25);
  assert.equal((await cutoff().checkAutomaticCutoff()).stopReason, 'call_limit_reached');
  const journal = inventoryInput(f, indexes);
  let early;
  const before = structuredClone(f.host.store.rows);
  const check = cutoffHandling(fixture, { readRestoration: ref => early = readRestoration(ref) });
  assert.deepEqual(await check.observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  await assert.rejects(automatic(journal).observeAutomaticRestoration(), evidenceHeld);
  assert.deepEqual(f.host.store.rows, before);
  await assert.rejects(f.admit(27), evidenceHeld);
  await f.run(26);
  await assert.rejects(automatic(journal, { readRestoration: () => early }).observeAutomaticRestoration(), evidenceHeld);
  const [previous] = await early;
  let final;
  const result = await automatic(journal, { readRestoration: ref => {
    final = ref;
    return readRestoration(ref);
  } }).observeAutomaticRestoration();
  assert.notEqual(final.stopRef, previous.facts.stopRef);
  assert.equal(result.connectedCalls, 26);
  assert.equal(result.inFlightOvershoot, 1);
  assert.equal(result.status, 'AutomaticRestorationObservedReportHeld');
});

test('cutoff handling holds a concurrent operator Stop, changed activation, physical row or clock drift', async () => {
  for (const fault of ['stop', 'activation', 'row', 'stale']) {
    const fixture = stopFixture();
    const { f, cutoff, control, readRestoration } = fixture;
    await control().holdAdmissions();
    const stop = f.receipts.pop();
    f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
    await cutoff().checkAutomaticCutoff();
    let observations = 0;
    const check = cutoffHandling(fixture, { readRestoration: async ref => {
      observations++;
      const proof = await readRestoration(ref);
      if (fault === 'stop') f.receipts.push(stop);
      if (fault === 'row') f.deployment.ROWID = '777';
      if (fault === 'stale') f.clock.value += f.host.config.maxSignatureAgeMs + 1;
      if (fault === 'activation') changeVerifiedActivation(f);
      return proof;
    } });
    await assert.rejects(check.observeCutoffHandling(), evidenceHeld);
    if (fault === 'stop') await assert.rejects(check.observeCutoffHandling(), evidenceHeld);
    assert.equal(observations, 1);
  }
});

test('automatic restoration covers expiry and late settlement with one signed pass, without a stop write', async () => {
  const fixture = stopFixture();
  const { f, automatic, readRestoration, cutoff } = fixture;
  await f.admit();
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 5000;
  const closed = await cutoff().checkAutomaticCutoff();
  assert.equal(closed.stoppedAt, f.deployment.EXPIRES_AT);
  assert.equal(closed.connectedCalls, 0);
  assert.deepEqual(await cutoffHandling(fixture).observeCutoffHandling(), { status: 'OriginalHandlingObserved' });
  let observed = 0;
  const options = { readRestoration: ref => { observed++; return readRestoration(ref); } };
  const journal = inventoryInput(f, [1]);
  const reader = automatic(journal, options);
  assert.deepEqual(Object.keys(reader), ['observeAutomaticRestoration']);
  await assert.rejects(reader.observeAutomaticRestoration(), evidenceHeld);
  assert.equal(observed, 0);
  await f.run();
  assert.deepEqual(await cutoff().checkAutomaticCutoff(), { ...closed, connectedCalls: 1 });
  f.clock.value += 1000;
  const before = structuredClone(f.host.store.rows);
  let signedReads = 0;
  let localInventories = 0;
  const query = f.host.store.queryBounded.bind(f.host.store);
  f.host.store.queryBounded = async (...args) => {
    if (args[5]?.RECEIPT_KIND === 'telnyx_terminal') localInventories++;
    return query(...args);
  };
  const once = callback => (...args) => { signedReads++; return callback(...args); };
  const result = await automatic({ ...journal,
    readAdmissionInventory: once(journal.readAdmissionInventory),
    readTerminalInventory: once(journal.readTerminalInventory) }, options).observeAutomaticRestoration();
  assert.equal(signedReads, 2);
  assert.equal(localInventories, 2);
  assert.equal(observed, 1);
  assert.deepEqual(result, { status: 'AutomaticRestorationObservedReportHeld',
    connectedCalls: 1, inFlightOvershoot: 0, inventoryDigest: result.inventoryDigest });
  const prepared = await preparation(f, journal, result.inventoryDigest).prepareReportSources();
  assert.equal(prepared.candidates.length, 2);
  assert.deepEqual(f.host.store.rows, before);
});

test('automatic restoration requires a pinned independent reader and fresh proof for this activation', async () => {
  const { f, automatic, readRestoration } = stopFixture();
  await assert.rejects(automatic().observeAutomaticRestoration(), evidenceHeld);
  await expire(f);
  const run = async overrides => automatic(undefined, overrides).observeAutomaticRestoration();
  for (const change of [{ observerKey: admission.publicKey }, { originalRoute: id('other') }, { readStop: () => {} },
    { readRestoration: async () => [] }, { readRestoration: ref => readRestoration(ref, { forwarding: 'active' }) },
    { readRestoration: ref => readRestoration(ref, { originalRoute: id('changed') }) },
    { readRestoration: ref => readRestoration(ref, { observedAt: f.clock.value - 1 }) }]) {
    await assert.rejects(run(change), evidenceHeld);
  }
  let first;
  const observeOnce = { readRestoration: ref => first ??= readRestoration(ref) };
  const empty = await run(observeOnce);
  assert.equal(empty.connectedCalls, 0);
  await assert.rejects(run(observeOnce), evidenceHeld);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment(f.rows('DEPLOYMENT_TABLE')[1].DEPLOYMENT_ID),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  const other = inventoryInput(f, [], [], 'B');
  assert.equal((await automatic(other).observeAutomaticRestoration()).connectedCalls, 0);
  const { stopRef } = (await first)[0].facts;
  const replay = automatic(other, { readRestoration: ref => readRestoration(ref, { stopRef }) });
  await assert.rejects(replay.observeAutomaticRestoration(), evidenceHeld);
  assert.equal(f.receipts.length, 0);
});

test('automatic restoration cannot supersede a manual hold or ignore changes during observation', async () => {
  const manual = stopFixture();
  await manual.control().holdAdmissions();
  await expire(manual.f);
  let observed = false;
  const reader = manual.automatic(undefined, { readRestoration: ref => {
    observed = true;
    return manual.readRestoration(ref);
  } });
  await assert.rejects(reader.observeAutomaticRestoration(), evidenceHeld);
  assert.equal(observed, false);
  for (const change of [f => { f.deployment.COUNT_VERSION++; }, f => { f.receipts.pop(); },
    f => { f.clock.value += f.host.config.maxSignatureAgeMs + 1; }, f => { f.clock.value--; }]) {
    const { f, automatic, readRestoration } = stopFixture();
    await f.connected();
    await expire(f);
    const changed = automatic(inventoryInput(f, [1]), { readRestoration: async ref => {
      const signed = await readRestoration(ref);
      change(f);
      return signed;
    } });
    await assert.rejects(changed.observeAutomaticRestoration(), evidenceHeld);
  }
});

async function stopAcrossExpiry(lateCall = false) {
  const { f, control, automatic } = stopFixture({ approvedZip: lateCall });
  if (lateCall) await f.admit();
  const { store, config } = f.host;
  const insert = store.insertUnique.bind(store);
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_operator_stop') {
      waiting.resolve();
      await release.promise;
    }
    return insert(...args);
  };
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) - 1;
  const hold = control().holdAdmissions();
  await waiting.promise;
  await expire(f);
  if (lateCall) {
    await f.run();
    f.clock.value += 1000;
    await intakeService(f).recordIntake();
  }
  // The hold changes a receipt, not the deployment. Commit during the
  // last inventory query after the reader already looked up the stop key.
  async function expectHeld(pass, run) {
    const query = store.queryBounded.bind(store);
    let notifications = 0;
    store.queryBounded = async (...args) => {
      if (args[0] === config.tables.NOTIFICATION_TABLE && ++notifications === pass) {
        release.resolve();
        assert.deepEqual(await hold, { status: 'AdmissionsHeld' });
      }
      return query(...args);
    };
    const before = structuredClone(f.deployment);
    await assert.rejects(run(), evidenceHeld);
    assert.equal(notifications, pass);
    assert.equal(f.receipts.filter(row => row.RECEIPT_KIND === 'telnyx_operator_stop').length, 1);
    assert.deepEqual(f.deployment, before);
    await assert.rejects(run(), evidenceHeld);
  }
  return { f, automatic, expectHeld };
}

test('automatic restoration catches a pre-expiry stop committed during the last notification read', async () => {
  const { f, automatic, expectHeld } = await stopAcrossExpiry();
  const reader = automatic();
  await expectHeld(2, () => reader.observeAutomaticRestoration());
  assert.equal(f.receipts.length, 1);
});

test('a stop crossing expiry invalidates the final inventory even after automatic restoration', async t => {
  for (const phase of ['empty inventory', 'late intake', 'prepare sources']) {
    await t.test(phase, async () => {
      const late = phase !== 'empty inventory';
      const { f, automatic, expectHeld } = await stopAcrossExpiry(late);
      const input = inventoryInput(f, late ? [1] : []);
      const proof = await automatic(input).observeAutomaticRestoration();
      assert.equal(proof.connectedCalls, late ? 1 : 0);
      await expectHeld(2, phase === 'prepare sources'
        ? () => preparation(f, input, proof.inventoryDigest).prepareReportSources()
        : () => inventory(f, input));
      assert.equal(f.rows('ANALYTICS_OUTBOX_TABLE').length, 0);
    });
  }
});

test('a stop crossing expiry during the last local check invalidates Analytics and CRM proof', async t => {
  for (const phase of ['compare', 'settle', 'prepare final', 'reconcile final']) {
    await t.test(phase, async () => {
      const { f, expectHeld } = await stopAcrossExpiry(true);
      const sources = await closedSources(f, [1]);
      const { input, batch, reads, service } = sources;
      if (phase === 'reconcile final') {
        const { review } = await importFinal(f, sources, await service.prepareFinalSources());
        await expectHeld(3, () => review().reconcileFinalSources());
      } else if (phase === 'prepare final') {
        await expectHeld(3, () => service.prepareFinalSources());
      } else if (phase === 'settle') {
        await expectHeld(3, () => settledSources(f, input, batch.store, reads.read).reconcileSettledSources());
      } else {
        await expectHeld(3, () => reportSources(f, input, reads.read).reconcileReportSources());
      }
      assert.equal(f.deployment.HANDLED_COUNT, 1);
      assert.equal(f.calls[0].CALL_VERSION, 3);
    });
  }
});
