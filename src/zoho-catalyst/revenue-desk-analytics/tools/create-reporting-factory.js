'use strict';

const { KeyObject } = require('node:crypto');
const { debuglog, isDeepStrictEqual } = require('node:util');
const { analyticsHost, parseTargets } = require('../functions/analytics_sync/lib/config');
const { canonicalJson, sha256 } = require('../functions/analytics_sync/lib/facts');
const { ARTIFACT_OUTBOX_TABLE, ARTIFACT_SOURCE_REVISION } = require('../functions/analytics_sync/lib/source-revision');
const { createCatalystStore } = require('../functions/analytics_sync/lib/catalyst-store');
const { createConnectionAuthorizationProvider } = require('../functions/analytics_sync/lib/connection-boundary');
const { createAnalyticsClient } = require('../functions/analytics_sync/lib/analytics-client');
const { createWorkDriveClient } = require('../functions/analytics_sync/lib/workdrive-client');
const { createReportSuccessorStore } = require('../functions/analytics_sync/lib/report-successor-store');
const { createReportRunTransport } = require('../functions/analytics_sync/lib/report-run-transport');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } = require('../functions/analytics_sync/lib/report-attempt-budget');
const { createArchiveOwnerSummaryReader } = require('../functions/analytics_sync/lib/report-delivery-storage');
const { createReportCheckpointReattestor } = require('./reattest-report-checkpoints');
const { createDurableReportComposition, createTelnyxReviewArchive,
  createTelnyxSummaryPublication } = require('./create-durable-report-composition');
const { createTelnyxCrmProjectionReader, createTelnyxFinalInspectionReader } = require('./read-reconciled-free-test-input');
const { attachTerminalReportDelivery } = require('../functions/analytics_sync/lib/report-delivery-handlers');
const { createManagedPdfRenderer, validatePdfRendererBinding } = require('../functions/analytics_sync/lib/native-pdf-renderer');

function fail() { throw Object.assign(new Error('REPORTING_BINDING_REQUIRED'), { code: 'REPORTING_BINDING_REQUIRED' }); }
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);

/** Construct the existing worker's trusted hook from an approved private binding.
 * No Job parameter/environment toggle calls this factory. index.js remains null.
 * Installation must supply the actual accepted config and protected Connection
 * references; this module neither invents references nor provisions credentials.
 * Only the Analytics reader is reachable: its import authorization always fails.
 */
function createReportingFactory(options) {
  // The outcome pin must come from the accepted binding, never an adapter option.
  if (options && Object.hasOwn(options, 'outcomeReviewDigest')) fail();
  return prepareReporting(options);
}

/** Separate private owner session. No upload connection is resolved, and
 * no renderer, delivery handler or record writer reaches the returned reader.
 */
function createManagedTelnyxOwnerSummary(options) { return managedOwnerSummary(options); }

function managedOwnerSummary({ app, workdriveBinding, acceptance, ownerKey, readOwnerReview,
  ...extra } = {}, verifySession, signal, publication) {
  const project = app?.config;
  const approved = structuredClone(acceptance);
  const storage = structuredClone(workdriveBinding);
  const review = approved?.ownerSummary;
  if (Object.keys(extra).length || !project || !storage || !review
    || (Object.hasOwn(approved, 'summaryPublication') && !publication)
    || approved.environment !== 'development' || !/^[a-f0-9]{40}$/.test(ARTIFACT_SOURCE_REVISION)
    || approved.sourceRevision !== ARTIFACT_SOURCE_REVISION || review.identity?.sourceRevision !== approved.sourceRevision
    || !Number.isSafeInteger(approved.verifiedAt) || !Number.isSafeInteger(approved.expiresAt)
    || approved.verifiedAt < 0 || !digest(approved.schemaDigest) || !digest(approved.releaseCompositionDigest)
    || ![storage.readConnectionReference, storage.connectionReference].every(value =>
      typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(value))
    || storage.readConnectionReference === storage.connectionReference) fail();
  function active() {
    const now = Date.now();
    if (now < approved.verifiedAt || now >= approved.expiresAt || app.config !== project
      || project.environment !== 'Development' || project.projectId !== review.projectId) fail();
    return now;
  }
  active();
  const { get, storageRevision } = createReportSuccessorStore({ app, environment: 'development' });
  const { getMetadata, listVersions, downloadVersion } = createWorkDriveClient({
    authorizationProvider: createConnectionAuthorizationProvider(app, storage.readConnectionReference, 3000),
    apiOrigin: storage.apiOrigin, downloadOrigin: storage.downloadOrigin, timeoutMs: storage.timeoutMs, now: active });
  return createArchiveOwnerSummaryReader({ reportRunStore: { get, storageRevision },
    workdrive: { getMetadata, listVersions, downloadVersion }, ownerKey, readOwnerReview, verifySession, signal, publication, now: active,
    policy: { ...review, archiveKeySha256: approved.archive?.reviewKeySha256,
      workdriveContractDigest: approved.workdriveContractDigest } });
}

// Load the SDK only in the private Advanced I/O host. The SDK defaults a
// missing environment to Development and caches transport settings on load.
function ownerSdk() {
  if (process.env.X_ZOHO_CATALYST_ENVIRONMENT !== 'Development'
    || process.env.ZC_SECURE?.toLowerCase() === 'override'
    || Object.hasOwn(process.env, 'X_ZOHO_CATALYST_REQ_RETRY')
    || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_DEBUG
    || debuglog('http').enabled || debuglog('https').enabled || debuglog('net').enabled
    || require('zcatalyst-sdk-node/package.json').version !== '3.4.0') fail();
  const constants = require('zcatalyst-sdk-node/lib/utils/constants').default;
  const { logOptions } = require('zcatalyst-sdk-node/lib/utils/logger').LOGGER;
  if (constants.IS_LOCAL !== 'false' || constants.CATALYST_ORIGIN !== 'https://api.catalyst.zoho.com'
    || constants.REQ_RETRY_THRESHOLD !== 2 || logOptions.enable_debug !== false || logOptions.enable_fine !== false) fail();
  return require('zcatalyst-sdk-node');
}

/** Unmounted owner-only response. The private host supplies one approved
 * binding. A browser cannot select the report, role, user or destination.
 */
function createManagedTelnyxOwnerSummaryResponse({ origin, workdriveBinding, acceptance, ownerKey,
  readOwnerReview, publicationKey, readPublicationReview, ...extra } = {}) {
  const approved = structuredClone(acceptance);
  const storage = structuredClone(workdriveBinding);
  const owner = approved?.ownerSummary;
  if (Object.keys(extra).length || typeof readOwnerReview !== 'function' || !digest(owner?.ownerSha256)
    || approved.environment !== 'development' || approved.sourceRevision !== ARTIFACT_SOURCE_REVISION
    || !/^[a-f0-9]{40}$/.test(ARTIFACT_SOURCE_REVISION) || !/^[1-9]\d{2,29}$/.test(owner.projectId)
    || !Number.isSafeInteger(approved.verifiedAt) || !Number.isSafeInteger(approved.expiresAt)
    || typeof origin !== 'string' || !/^https:\/\/[a-z0-9-]+\.development\.catalystserverless\.com$/.test(origin)) fail();
  // A protected publication binding always selects the issued edition.
  // Incomplete setup can never silently select the earlier archive instead.
  let publication;
  if (Object.hasOwn(approved, 'summaryPublication') || publicationKey !== undefined || readPublicationReview !== undefined) {
    const release = approved.summaryPublication;
    if (!release?.output || !digest(release.keySha256)
      || !(publicationKey instanceof KeyObject) || publicationKey.type !== 'public'
      || typeof readPublicationReview !== 'function' || readPublicationReview === readOwnerReview) fail();
    publication = { key: publicationKey, keySha256: release.keySha256, read: readPublicationReview, output: release.output };
  }
  return Object.freeze(async function respond(req, res) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    let bytes;
    const client = new AbortController();
    const stop = () => client.abort();
    req.once?.('aborted', stop);
    res.once?.('close', stop);
    try {
      if (req.method !== 'POST' || req.url !== '/' || req.headers.origin !== origin
        || req.headers['content-length'] !== '0' || req.headers['transfer-encoding'] !== undefined
        || (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')
        || req.headers.range !== undefined) fail();
      const sdk = ownerSdk();
      const session = sdk.initialize(req, { scope: 'user' });
      const project = Object.freeze(session.config);
      function active() {
        if (client.signal.aborted || req.aborted || res.destroyed || res.writableEnded || res.headersSent || ownerSdk() !== sdk
          || session.config !== project || project.environment !== 'Development' || project.projectId !== owner.projectId
          || session.credential.getCurrentUser() !== 'user' || session.credential.getCurrentUserType() !== 'user'
          || Date.now() < approved.verifiedAt || Date.now() >= approved.expiresAt) fail();
      }
      // A raw, zero-length GET suppresses the SDK's automatic retries. Its
      // own timer and the enclosing challenge can cancel pending transport.
      const { assertCurrentOwner } = createReportRunTransport({ app: session, timeoutMs: 3000, storageAssertActive: active });
      async function authenticate(deadline) {
        active();
        const signal = deadline ? AbortSignal.any([client.signal, deadline]) : client.signal;
        await assertCurrentOwner(owner.ownerSha256, { signal });
        active();
      }
      await authenticate();
      const app = sdk.initialize(req, { scope: 'admin' });
      if (app === session) fail();
      Object.freeze(app.config);
      const read = managedOwnerSummary({ app, workdriveBinding: storage, acceptance: approved, ownerKey,
        async readOwnerReview(ref, signal) {
          active();
          const signed = await readOwnerReview(ref, signal);
          signal.throwIfAborted();
          // Return authentication follows the last attempt reread below.
          if (ref.stage !== 'return') await authenticate(signal);
          return signed;
        } }, authenticate, client.signal, publication);
      bytes = await read();
      active();
    } catch {
      if (client.signal.aborted || res.destroyed || res.writableEnded || res.headersSent) return;
      res.statusCode = 403;
      return res.end();
    } finally {
      req.off?.('aborted', stop);
      res.off?.('close', stop);
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Sylvara-review.pdf"');
    res.setHeader('Content-Length', String(bytes.length));
    res.end(bytes);
  });
}

// Both private operations must resolve the same stamped runtime and original
// signed restoration. The inspection never constructs any document client.
function telnyxSources(app, runtimeConfig, inventory, crm, approval) {
  const project = app?.config;
  const scope = inventory?.binding;
  const restoration = inventory?.automaticRestoration ?? inventory?.manualRestoration;
  if (!scope || !restoration || !approval
    || !/^[a-f0-9]{40}$/.test(ARTIFACT_SOURCE_REVISION)
    || runtimeConfig?.sourceRevision !== ARTIFACT_SOURCE_REVISION
    || !Object.isFrozen(runtimeConfig) || !Object.isFrozen(runtimeConfig.tables)
    || runtimeConfig.environment !== 'development' || runtimeConfig.mailMode !== 'dry_run'
    || !Number.isSafeInteger(runtimeConfig.platformTimeoutMs)
    || runtimeConfig.platformTimeoutMs < 250 || runtimeConfig.platformTimeoutMs > 5000
    || approval.scopeSha256 !== sha256(canonicalJson(scope)) || !digest(approval.finalSourceDigest)) fail();

  // Resolve the single gateway dependency in the stamped worker. Do not
  // import a second runtime from a checkout or trust a caller's table map.
  const { APPROVED_TABLES } = require('revenue_desk_call_gateway/lib/config');
  const { assertArtifactSourceRevision } = require('revenue_desk_call_gateway/lib/source-revision');
  const { createCatalystStore: createGatewayStore } = require('revenue_desk_call_gateway/lib/catalyst-store');
  const { createRuntimeService } = require('revenue_desk_call_gateway/lib/runtime-service');
  assertArtifactSourceRevision(ARTIFACT_SOURCE_REVISION);
  if (!isDeepStrictEqual(runtimeConfig.tables, APPROVED_TABLES)) fail();
  // Workers do not load the inbound HTTP configuration. Keep the gateway's
  // signature ceiling without importing credentials for a phone listener.
  const maxSignatureAgeMs = runtimeConfig.maxSignatureAgeMs ?? 300000;
  if (!Number.isSafeInteger(maxSignatureAgeMs) || maxSignatureAgeMs < 1 || maxSignatureAgeMs > 300000) fail();
  const runtime = Object.freeze({ ...runtimeConfig, maxSignatureAgeMs });
  const active = () => {
    if (!project || app.config !== project || project.projectId !== runtime.projectId
      || project.environment !== 'Development') fail();
    return Date.now();
  };
  active();
  const { unique, queryBounded, queryTelnyxReportGroup, queryTelnyxReportAuthorizationPair } =
    createGatewayStore(app, runtime);
  const configuration = scope.configurationVersionId;
  const runtimeStore = Object.freeze({ queryBounded, queryTelnyxReportGroup,
    ...(inventory.manualRestoration && scope.requestKindRequired === true ? {
      async queryTelnyxReportAuthorizationPair(deploymentId, decisionKey, activationKey) {
        active();
        if (deploymentId !== scope.deploymentId || activationKey !== scope.activationEventKey) fail();
        const rows = await queryTelnyxReportAuthorizationPair(deploymentId, decisionKey, activationKey);
        active();
        if (rows.some(row => row.CONFIGURATION_VERSION_ID !== configuration)) fail();
        return rows;
      },
    } : {}),
    async unique(table, ...args) {
      const row = await unique(table, ...args);
      if (table === runtime.tables.DEPLOYMENT_TABLE && row?.ACTIVE_CONFIGURATION_VERSION_ID !== configuration) fail();
      return row;
    } });
  // Validate the original reader identities, signed route and CRM contract
  // before even an attempt claim. Neither constructor performs an I/O operation.
  createRuntimeService({ config: runtime, store: runtimeStore, now: active, telnyxTerminal: inventory });
  createTelnyxCrmProjectionReader({ ...crm, now: active });
  return { active, runtime, runtimeStore };
}

/** First, independently inspect the completed import and CRM operation.
 * No report claim, renderer, WorkDrive client or archive decision is needed.
 */
function createManagedTelnyxFinalInspection({ app, runtimeConfig, analyticsConfig, acceptance, inventory, crm,
  ...extra } = {}) {
  const approval = acceptance?.finalInspection;
  if (Object.keys(extra).length || !approval || acceptance.archive || acceptance.ownerSummary
    || Object.keys(approval).sort().join(',') !== 'finalSourceDigest,scopeSha256') fail();
  const { active, runtime, runtimeStore } = telnyxSources(app, runtimeConfig, inventory, crm, approval);
  const { assertAccepted, bind, approved } = prepareAnalyticsReads(analyticsConfig, acceptance, active, globalThis.fetch);
  const { analyticsStore: { getReportCheckpoint, listReportRows }, readCompleteScope } = bind(app, runtime);
  const inspect = createTelnyxFinalInspectionReader({ runtimeStore, runtimeConfig: runtime, inventory, crm,
    analyticsStore: { getReportCheckpoint, listReportRows }, readCompleteScope,
    finalSourceDigest: approved.finalInspection.finalSourceDigest, now: assertAccepted });
  return Object.freeze(async function inspectFinal(...args) {
    if (args.length || approved.expiresAt - assertAccepted() < 120000) fail();
    const budget = createReportAttemptBudget({ now: assertAccepted, timeoutMs: 120000,
      limits: { ...REPORT_ATTEMPT_MAXIMUMS, analytics_read: 6, checkpoint_write: 0, workdrive_read: 0,
        workdrive_write: 0, report_run_read: 0, report_run_write: 0 } });
    try { return await inspect({ budget }); }
    finally { budget.close(); }
  });
}

/** Private worker construction only. There is no job/route parameter, standalone
 * document input, injected provider client or delivery callback on this path.
 * Independent journal, CRM and signed approval readers remain host obligations.
 */
function createManagedTelnyxReviewArchive(options) { return managedTelnyxDocuments(options); }

// A separate host operation. The original archive signer and authenticated
// owner cannot issue the release. There is no recipient or file selector.
function createManagedTelnyxSummaryPublication({ ownerKey, readOwnerReview,
  publicationKey, readPublicationReview, ...options } = {}) {
  const { acceptance, inventory, crm, readOpportunityReview } = options;
  const review = acceptance?.ownerSummary;
  const signer = acceptance?.summaryPublication?.keySha256;
  const restoration = inventory?.automaticRestoration;
  if (!review || !restoration || inventory.manualRestoration || !digest(signer)
    || !(publicationKey instanceof KeyObject) || publicationKey.type !== 'public' || publicationKey.asymmetricKeyType !== 'ed25519'
    || signer !== sha256(publicationKey.export({ type: 'spki', format: 'der' }))
    || !(ownerKey instanceof KeyObject) || ownerKey.type !== 'public' || ownerKey.asymmetricKeyType !== 'ed25519'
    || review.ownerKeySha256 !== sha256(ownerKey.export({ type: 'spki', format: 'der' }))
    || new Set([signer, review.ownerKeySha256, acceptance.archive?.reviewKeySha256]).size !== 3
    || [inventory.admissionKey, inventory.terminalKey, restoration.operatorKey, restoration.observerKey]
      .some(key => !(key instanceof KeyObject) || key.equals(ownerKey))
    || typeof readOwnerReview !== 'function' || [readPublicationReview, inventory.readAdmissionInventory,
      inventory.readTerminalInventory, restoration.readRestoration, readOpportunityReview, crm?.readDeal,
      crm?.readReportGuard].includes(readOwnerReview)
    || Object.hasOwn(options, 'reviewKey') || Object.hasOwn(options, 'readArchiveReview')) fail();
  const policy = structuredClone({ ...review, archiveKeySha256: acceptance.archive?.reviewKeySha256,
    workdriveContractDigest: acceptance.workdriveContractDigest });
  return managedTelnyxDocuments({ ...options, reviewKey: publicationKey, readArchiveReview: readPublicationReview },
    { ownerKey, readOwnerReview, policy, signer });
}

function managedTelnyxDocuments({ app, runtimeConfig, analyticsConfig, workdriveBinding,
  acceptance, pdfBinding, inventory, crm, reviewKey, readArchiveReview, readOpportunityReview = null,
  ...extra } = {}, publication = null) {
  const approval = acceptance?.archive;
  const restoration = inventory?.automaticRestoration ?? inventory?.manualRestoration;
  if (Object.keys(extra).length || !pdfBinding || !approval || acceptance.finalInspection || !restoration
    || !(reviewKey instanceof KeyObject) || reviewKey.type !== 'public' || reviewKey.asymmetricKeyType !== 'ed25519'
    || (publication?.signer ?? approval.reviewKeySha256) !== sha256(reviewKey.export({ type: 'spki', format: 'der' }))
    || !digest(approval.finalReadbackDigest)
    || (readOpportunityReview === null ? approval.opportunityReviewDigest != null : !digest(approval.opportunityReviewDigest))
    || typeof readArchiveReview !== 'function'
    || [inventory.readAdmissionInventory, inventory.readTerminalInventory, restoration.readRestoration,
      readOpportunityReview, crm?.readDeal, crm?.readReportGuard].includes(readArchiveReview)) fail();
  const { active, runtime, runtimeStore } = telnyxSources(app, runtimeConfig, inventory, crm, approval);
  return prepareReporting({ analyticsConfig, workdriveBinding, acceptance, pdfBinding,
    readOpportunityReview, now: active }, { inventory, crm, reviewKey, readArchiveReview, publication })(app, runtime, runtimeStore);
}

const reference = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(value);

function prepareAnalyticsReads(analyticsConfig, acceptance, now, fetchImpl) {
  if (!analyticsConfig || !acceptance || typeof now !== 'function' || typeof fetchImpl !== 'function') fail();
  const config = structuredClone(analyticsConfig);
  const approved = structuredClone(acceptance);
  const assertAccepted = () => {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || approved.verifiedAt < 0
      || approved.verifiedAt > at || approved.expiresAt <= at) fail();
    return at;
  };
  if (config.environment !== 'development' || config.catalystEnvironment !== 'Development'
    || !/^[a-f0-9]{40}$/.test(config.sourceRevision) || !/^[0-9]{3,30}$/.test(config.expectedProjectId)
    || config.tables?.outbox !== ARTIFACT_OUTBOX_TABLE || config.tables?.checkpoint !== 'AnalyticsSyncCheckpoints'
    || !reference(config.provider?.readConnection)
    || !digest(config.provider?.migrationEvidenceDigest)
    || !['schemaDigest', 'analyticsContractDigest', 'releaseCompositionDigest'].every(k => digest(approved[k]))
    || approved.sourceRevision !== config.sourceRevision || approved.environment !== 'development'
    || !Number.isSafeInteger(approved.verifiedAt) || !Number.isSafeInteger(approved.expiresAt)
    || approved.expiresAt <= approved.verifiedAt
    || !Number.isSafeInteger(config.analyticsTimeoutMs) || config.analyticsTimeoutMs < 1000 || config.analyticsTimeoutMs > 60000
    || !Number.isSafeInteger(config.responseMaxBytes) || config.responseMaxBytes < 1024 || config.responseMaxBytes > 5242880
    || !/^[0-9]{3,30}$/.test(config.provider.organizationId) || !/^[0-9]{3,30}$/.test(config.provider.workspaceId)
    || !Number.isSafeInteger(config.platformTimeoutMs) || config.platformTimeoutMs < 1000 || config.platformTimeoutMs > 30000
    || !Number.isSafeInteger(config.staleAfterMs) || config.staleAfterMs < 300000 || config.staleAfterMs > 86400000) fail();
  assertAccepted();
  try {
    // Reuse the regional-origin and exact table map rules from loadConfig.
    // Protected configuration is still validated before any credential read.
    config.provider.apiBaseUrl = analyticsHost(config.provider.apiBaseUrl);
    const targets = Object.fromEntries(Object.entries(config.provider.targets || {}).map(([type, target]) => {
      if (!target || Object.keys(target).sort().join(',') !== 'table,viewId'
        || typeof target.viewId !== 'string') fail();
      return [type, { table: target.table, view_id: target.viewId }];
    }));
    config.provider.targets = parseTargets(JSON.stringify(targets));
  } catch { fail(); }
  function bind(app, runtimeConfig) {
    if (runtimeConfig?.environment !== 'development' || runtimeConfig.sourceRevision !== config.sourceRevision
      || runtimeConfig.projectId !== config.expectedProjectId
      || ((ARTIFACT_OUTBOX_TABLE === 'AnalyticsSyncOutboxV2' || runtimeConfig.tables?.ANALYTICS_OUTBOX_TABLE !== undefined)
        && runtimeConfig.tables?.ANALYTICS_OUTBOX_TABLE !== ARTIFACT_OUTBOX_TABLE)) fail();
    assertAccepted();
    const analyticsStore = createCatalystStore(app, config);
    const readAuthorizationProvider = createConnectionAuthorizationProvider(app,
      config.provider.readConnection, config.platformTimeoutMs);
    const adapter = createAnalyticsClient({ config, readAuthorizationProvider,
      writeAuthorizationProvider: async () => fail(), fetchImpl, now: assertAccepted });
    return { analyticsStore, readCompleteScope: adapter.readCompleteScope };
  }
  return { assertAccepted, approved, config, bind };
}

function prepareReporting({ analyticsConfig, workdriveBinding, acceptance,
  readDestinationBinding, readOpportunityReview = null, now = Date.now,
  readOutcomes = null, readFinancialPermission = null,
  fetchImpl = globalThis.fetch, synthetic = false, pdfRenderer, pdfBinding, deliveryFactory = null } = {}, archive = null) {
  if (deliveryFactory !== null && typeof deliveryFactory !== 'function') fail();
  if ((pdfRenderer && pdfBinding) || (!pdfRenderer && !pdfBinding)) fail();
  const nativeBinding = pdfBinding ? validatePdfRendererBinding(pdfBinding) : null;
  const rendererMetadata = pdfRenderer || nativeBinding;
  if (!workdriveBinding || (!archive && typeof readDestinationBinding !== 'function') || typeof synthetic !== 'boolean'
    || (!nativeBinding && typeof rendererMetadata.render !== 'function')
    || typeof rendererMetadata.version !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(rendererMetadata.version)
    || !digest(rendererMetadata.qualificationDigest)
    || (readOpportunityReview !== null && typeof readOpportunityReview !== 'function')) fail();
  const { assertAccepted, approved, config, bind } = prepareAnalyticsReads(analyticsConfig, acceptance, now, fetchImpl);
  const { outcomeReviewDigest = null } = approved;
  if (readOutcomes !== null || readFinancialPermission !== null || outcomeReviewDigest !== null) {
    const readers = [readOutcomes, readOpportunityReview, readDestinationBinding];
    if (readFinancialPermission !== null) readers.push(readFinancialPermission);
    if (archive || deliveryFactory !== null || !digest(outcomeReviewDigest)
      || readers.some(reader => typeof reader !== 'function') || new Set(readers).size !== readers.length) fail();
  }
  const storage = structuredClone(workdriveBinding);
  const renderer = nativeBinding || Object.freeze({ render: pdfRenderer.render, version: pdfRenderer.version,
    qualificationDigest: pdfRenderer.qualificationDigest });
  if (nativeBinding && (nativeBinding.projectId !== config.expectedProjectId
    || nativeBinding.environment !== config.catalystEnvironment)) fail();
  if (approved.pdfRendererDigest !== renderer.qualificationDigest || !digest(approved.workdriveContractDigest)
    || !reference(storage.connectionReference)
    || !Number.isSafeInteger(storage.timeoutMs) || storage.timeoutMs < 1000 || storage.timeoutMs > 60000) fail();
  if (archive && (!reference(storage.readConnectionReference) || new Set([storage.connectionReference,
    storage.readConnectionReference, config.provider.readConnection, nativeBinding.connectionReference]).size !== 4)) fail();
  return function terminalDraftReconcilerFactory(app, runtimeConfig, runtimeStore) {
    const { analyticsStore, readCompleteScope } = bind(app, runtimeConfig);
    const runtimeRenderer = nativeBinding
      ? createManagedPdfRenderer({ app, binding: nativeBinding, fetchImpl, now: assertAccepted }) : renderer;
    const drive = connection => createWorkDriveClient({ authorizationProvider: createConnectionAuthorizationProvider(app,
      connection, config.platformTimeoutMs), apiOrigin: storage.apiOrigin,
      downloadOrigin: storage.downloadOrigin, timeoutMs: storage.timeoutMs, fetchImpl, now: assertAccepted });
    const workdrive = drive(storage.connectionReference);
    const reportRunStore = createReportSuccessorStore({ app, environment: config.environment,
      timeoutMs: config.platformTimeoutMs });
    if (archive) {
      const { getReportCheckpoint, listReportRows } = analyticsStore;
      const { finalSourceDigest, finalReadbackDigest, opportunityReviewDigest } = approved.archive;
      const { inventory, crm, reviewKey, readArchiveReview, publication } = archive;
      const operation = publication ? createTelnyxSummaryPublication : createTelnyxReviewArchive;
      const execute = operation({ ...publication, reportRunStore, reviewKey,
        workdrive: Object.freeze({ ...drive(storage.readConnectionReference), upload: workdrive.upload }),
        packet: { runtimeStore, runtimeConfig, analyticsStore: { getReportCheckpoint, listReportRows },
          readCompleteScope, inventory, crm, finalSourceDigest, finalReadbackDigest,
          readOpportunityReview, opportunityReviewDigest, pdfRenderer: runtimeRenderer, now: assertAccepted },
        async readArchiveReview(challenge, signal) {
          assertAccepted();
          const receipt = structuredClone(await readArchiveReview(challenge, signal));
          assertAccepted();
          if (receipt?.facts?.approval?.destination?.contractQualificationDigest !== approved.workdriveContractDigest) fail();
          // The archive verifies the signature, nonce, stage and both rebuilt
          // identities. A matching WorkDrive contract alone grants nothing.
          return receipt;
        } });
      return Object.freeze(async function archiveForReview(...args) {
        // Leave the full bounded attempt inside the approved installation window.
        if (args.length || approved.expiresAt - assertAccepted() < 120000) fail();
        return execute();
      });
    }
    const reattestCheckpoints = createReportCheckpointReattestor({ analyticsStore, now: assertAccepted, freshnessMs: config.staleAfterMs });
    const reconcile = createDurableReportComposition({ runtimeStore, runtimeConfig, analyticsStore,
      readCompleteScope, readOpportunityReview, reportRunStore, workdrive,
      readOutcomes, readFinancialPermission, outcomeReviewDigest,
      async readDestinationBinding(...args) {
        assertAccepted();
        const destination = await readDestinationBinding(...args);
        assertAccepted();
        if (destination?.contractQualificationDigest !== approved.workdriveContractDigest) fail();
        return destination;
      },
      // The shared budget checks this clock before every reservation, so expiry
      // also blocks immediate promise chains before the timer gets its turn.
      reattestCheckpoints, now: assertAccepted, synthetic, pdfRenderer: runtimeRenderer, reportBundle: true });
    async function acceptedOperation(scope, options, operation) {
      const at = assertAccepted();
      if (!options || typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some(key => key !== 'signal')
        || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) fail();
      const controller = new AbortController();
      let timer;
      let rejectCancellation;
      const cancelled = new Promise((resolve, reject) => { rejectCancellation = reject; });
      const cancel = () => {
        controller.abort();
        rejectCancellation(Object.assign(new Error('REPORTING_BINDING_REQUIRED'), { code: 'REPORTING_BINDING_REQUIRED' }));
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();
      // Expiry during a pending bounded read aborts the same whole-attempt
      // budget; the late result cannot dispatch a later read or write.
      if (approved.expiresAt - at <= reconcile.attemptTimeoutMs) {
        timer = setTimeout(cancel, approved.expiresAt - at);
      }
      try {
        return await Promise.race([cancelled, operation(scope, { signal: controller.signal })]);
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', cancel);
        controller.abort();
      }
    }
    const approvedAttempt = (scope, options = {}) => acceptedOperation(scope, options, reconcile);
    Object.defineProperty(approvedAttempt, 'inspectExhausted', { value: Object.freeze(
      (scope, options = {}) => acceptedOperation(scope, options, reconcile.inspectExhausted)) });
    Object.defineProperty(approvedAttempt, 'attemptTimeoutMs', { value: reconcile.attemptTimeoutMs });
    return deliveryFactory === null ? Object.freeze(approvedAttempt)
      : attachTerminalReportDelivery(approvedAttempt, deliveryFactory(app, runtimeConfig, runtimeStore));
  };
}

module.exports = { createReportingFactory, createManagedTelnyxFinalInspection, createManagedTelnyxReviewArchive,
  createManagedTelnyxSummaryPublication,
  createManagedTelnyxOwnerSummary,
  createManagedTelnyxOwnerSummaryResponse };
