'use strict';

const { KeyObject } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { analyticsHost, parseTargets } = require('../functions/analytics_sync/lib/config');
const { canonicalJson, sha256 } = require('../functions/analytics_sync/lib/facts');
const { ARTIFACT_OUTBOX_TABLE, ARTIFACT_SOURCE_REVISION } = require('../functions/analytics_sync/lib/source-revision');
const { createCatalystStore } = require('../functions/analytics_sync/lib/catalyst-store');
const { createConnectionAuthorizationProvider } = require('../functions/analytics_sync/lib/connection-boundary');
const { createAnalyticsClient } = require('../functions/analytics_sync/lib/analytics-client');
const { createWorkDriveClient } = require('../functions/analytics_sync/lib/workdrive-client');
const { createReportSuccessorStore } = require('../functions/analytics_sync/lib/report-successor-store');
const { createArchiveOwnerSummaryReader } = require('../functions/analytics_sync/lib/report-delivery-storage');
const { createReportCheckpointReattestor } = require('./reattest-report-checkpoints');
const { createDurableReportComposition, createTelnyxReviewArchive } = require('./create-durable-report-composition');
const { createTelnyxCrmProjectionReader } = require('./read-reconciled-free-test-input');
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
function createReportingFactory(options) { return prepareReporting(options); }

/** Separate private owner session. No upload connection is resolved, and
 * no renderer, delivery handler or record writer reaches the returned reader.
 */
function createManagedTelnyxOwnerSummary({ app, workdriveBinding, acceptance, ownerKey, readOwnerReview,
  ...extra } = {}) {
  const project = app?.config;
  const approved = structuredClone(acceptance);
  const storage = structuredClone(workdriveBinding);
  const review = approved?.ownerSummary;
  if (Object.keys(extra).length || !project || !storage || !review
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
    workdrive: { getMetadata, listVersions, downloadVersion }, ownerKey, readOwnerReview, now: active,
    policy: { ...review, archiveKeySha256: approved.archive?.reviewKeySha256,
      workdriveContractDigest: approved.workdriveContractDigest } });
}

/** Private worker construction only. There is no job/route parameter, standalone
 * document input, injected provider client or delivery callback on this path.
 * Independent journal, CRM and signed approval readers remain host obligations.
 */
function createManagedTelnyxReviewArchive({ app, runtimeConfig, analyticsConfig, workdriveBinding,
  acceptance, pdfBinding, inventory, crm, reviewKey, readArchiveReview, readOpportunityReview = null,
  ...extra } = {}) {
  const project = app?.config;
  const scope = inventory?.binding;
  const restoration = inventory?.automaticRestoration ?? inventory?.manualRestoration;
  const approval = acceptance?.archive;
  if (Object.keys(extra).length || !pdfBinding || !scope || !restoration || !approval
    || !/^[a-f0-9]{40}$/.test(ARTIFACT_SOURCE_REVISION)
    || runtimeConfig?.sourceRevision !== ARTIFACT_SOURCE_REVISION
    || !Object.isFrozen(runtimeConfig) || !Object.isFrozen(runtimeConfig.tables)
    || runtimeConfig.environment !== 'development' || runtimeConfig.mailMode !== 'dry_run'
    || !Number.isSafeInteger(runtimeConfig.platformTimeoutMs)
    || runtimeConfig.platformTimeoutMs < 250 || runtimeConfig.platformTimeoutMs > 5000
    || !(reviewKey instanceof KeyObject) || reviewKey.type !== 'public' || reviewKey.asymmetricKeyType !== 'ed25519'
    || approval.reviewKeySha256 !== sha256(reviewKey.export({ type: 'spki', format: 'der' }))
    || approval.scopeSha256 !== sha256(canonicalJson(scope))
    || !digest(approval.finalSourceDigest) || !digest(approval.finalReadbackDigest)
    || (readOpportunityReview === null ? approval.opportunityReviewDigest != null : !digest(approval.opportunityReviewDigest))
    || typeof readArchiveReview !== 'function'
    || [inventory.readAdmissionInventory, inventory.readTerminalInventory, restoration.readRestoration,
      readOpportunityReview, crm?.readDeal, crm?.readReportGuard].includes(readArchiveReview)) fail();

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
  const { unique, queryBounded, queryTelnyxReportGroup } = createGatewayStore(app, runtime);
  const configuration = scope.configurationVersionId;
  const runtimeStore = Object.freeze({ queryBounded, queryTelnyxReportGroup,
    async unique(table, ...args) {
      const row = await unique(table, ...args);
      if (table === runtime.tables.DEPLOYMENT_TABLE && row?.ACTIVE_CONFIGURATION_VERSION_ID !== configuration) fail();
      return row;
    } });
  // Validate the original reader identities, signed route and CRM contract
  // before even an attempt claim. Neither constructor performs an I/O operation.
  createRuntimeService({ config: runtime, store: runtimeStore, now: active, telnyxTerminal: inventory });
  createTelnyxCrmProjectionReader({ ...crm, now: active });
  return prepareReporting({ analyticsConfig, workdriveBinding, acceptance, pdfBinding,
    readOpportunityReview, now: active }, { inventory, crm, reviewKey, readArchiveReview })(app, runtime, runtimeStore);
}

function prepareReporting({ analyticsConfig, workdriveBinding, acceptance,
  readDestinationBinding, readOpportunityReview = null, now = Date.now,
  fetchImpl = globalThis.fetch, synthetic = false, pdfRenderer, pdfBinding, deliveryFactory = null } = {}, archive = null) {
  if (deliveryFactory !== null && typeof deliveryFactory !== 'function') fail();
  if ((pdfRenderer && pdfBinding) || (!pdfRenderer && !pdfBinding)) fail();
  const nativeBinding = pdfBinding ? validatePdfRendererBinding(pdfBinding) : null;
  const rendererMetadata = pdfRenderer || nativeBinding;
  if (!analyticsConfig || !workdriveBinding || !acceptance
    || (!archive && typeof readDestinationBinding !== 'function') || typeof now !== 'function'
    || typeof fetchImpl !== 'function' || typeof synthetic !== 'boolean'
    || (!nativeBinding && typeof rendererMetadata.render !== 'function')
    || typeof rendererMetadata.version !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(rendererMetadata.version)
    || !digest(rendererMetadata.qualificationDigest)
    || (readOpportunityReview !== null && typeof readOpportunityReview !== 'function')) fail();
  const config = structuredClone(analyticsConfig);
  const storage = structuredClone(workdriveBinding);
  const approved = structuredClone(acceptance);
  const renderer = nativeBinding || Object.freeze({ render: pdfRenderer.render, version: pdfRenderer.version,
    qualificationDigest: pdfRenderer.qualificationDigest });
  if (nativeBinding && (nativeBinding.projectId !== config.expectedProjectId
    || nativeBinding.environment !== config.catalystEnvironment)) fail();
  if (approved.pdfRendererDigest !== renderer.qualificationDigest) fail();
  const assertAccepted = () => {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || approved.verifiedAt < 0
      || approved.verifiedAt > at || approved.expiresAt <= at) fail();
    return at;
  };
  const reference = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(value);
  if (archive && (!reference(storage.readConnectionReference) || new Set([storage.connectionReference,
    storage.readConnectionReference, config.provider?.readConnection, nativeBinding.connectionReference]).size !== 4)) fail();
  if (config.environment !== 'development' || config.catalystEnvironment !== 'Development'
    || !/^[a-f0-9]{40}$/.test(config.sourceRevision) || !/^[0-9]{3,30}$/.test(config.expectedProjectId)
    || config.tables?.outbox !== ARTIFACT_OUTBOX_TABLE || config.tables?.checkpoint !== 'AnalyticsSyncCheckpoints'
    || !reference(config.provider?.readConnection) || !reference(storage.connectionReference)
    || !digest(config.provider?.migrationEvidenceDigest)
    || !['schemaDigest', 'analyticsContractDigest', 'workdriveContractDigest', 'releaseCompositionDigest'].every(k => digest(approved[k]))
    || approved.sourceRevision !== config.sourceRevision || approved.environment !== 'development'
    || !Number.isSafeInteger(approved.verifiedAt) || !Number.isSafeInteger(approved.expiresAt)
    || approved.expiresAt <= approved.verifiedAt
    || !Number.isSafeInteger(config.analyticsTimeoutMs) || config.analyticsTimeoutMs < 1000 || config.analyticsTimeoutMs > 60000
    || !Number.isSafeInteger(config.responseMaxBytes) || config.responseMaxBytes < 1024 || config.responseMaxBytes > 5242880
    || !/^[0-9]{3,30}$/.test(config.provider.organizationId) || !/^[0-9]{3,30}$/.test(config.provider.workspaceId)
    || !Number.isSafeInteger(storage.timeoutMs) || storage.timeoutMs < 1000 || storage.timeoutMs > 60000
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
  return function terminalDraftReconcilerFactory(app, runtimeConfig, runtimeStore) {
    if (runtimeConfig?.environment !== 'development' || runtimeConfig.sourceRevision !== config.sourceRevision
      || runtimeConfig.projectId !== config.expectedProjectId
      || ((ARTIFACT_OUTBOX_TABLE === 'AnalyticsSyncOutboxV2' || runtimeConfig.tables?.ANALYTICS_OUTBOX_TABLE !== undefined)
        && runtimeConfig.tables?.ANALYTICS_OUTBOX_TABLE !== ARTIFACT_OUTBOX_TABLE)) fail();
    assertAccepted();
    const runtimeRenderer = nativeBinding
      ? createManagedPdfRenderer({ app, binding: nativeBinding, fetchImpl, now: assertAccepted }) : renderer;
    const analyticsStore = createCatalystStore(app, config);
    const readAuthorizationProvider = createConnectionAuthorizationProvider(app,
      config.provider.readConnection, config.platformTimeoutMs);
    const adapter = createAnalyticsClient({ config, readAuthorizationProvider,
      writeAuthorizationProvider: async () => fail(), fetchImpl, now: assertAccepted });
    const drive = connection => createWorkDriveClient({ authorizationProvider: createConnectionAuthorizationProvider(app,
      connection, config.platformTimeoutMs), apiOrigin: storage.apiOrigin,
      downloadOrigin: storage.downloadOrigin, timeoutMs: storage.timeoutMs, fetchImpl, now: assertAccepted });
    const workdrive = drive(storage.connectionReference);
    const reportRunStore = createReportSuccessorStore({ app, environment: config.environment,
      timeoutMs: config.platformTimeoutMs });
    if (archive) {
      const { getReportCheckpoint, listReportRows } = analyticsStore;
      const { finalSourceDigest, finalReadbackDigest, opportunityReviewDigest } = approved.archive;
      const { inventory, crm, reviewKey, readArchiveReview } = archive;
      const execute = createTelnyxReviewArchive({ reportRunStore, reviewKey,
        workdrive: Object.freeze({ ...drive(storage.readConnectionReference), upload: workdrive.upload }),
        packet: { runtimeStore, runtimeConfig, analyticsStore: { getReportCheckpoint, listReportRows },
          readCompleteScope: adapter.readCompleteScope, inventory, crm, finalSourceDigest, finalReadbackDigest,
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
      readCompleteScope: adapter.readCompleteScope, readOpportunityReview, reportRunStore, workdrive,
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

module.exports = { createReportingFactory, createManagedTelnyxReviewArchive, createManagedTelnyxOwnerSummary };
