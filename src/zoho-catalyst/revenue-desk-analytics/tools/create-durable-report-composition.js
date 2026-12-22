'use strict';

const crypto = require('node:crypto');
const { canonicalJson } = require('../functions/analytics_sync/lib/facts');
const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS, REPORT_PAIR_ATTEMPT_MAXIMUMS } = require('../functions/analytics_sync/lib/report-attempt-budget');
const { createReconciledFreeTestInputReader, createTelnyxPrivatePacketReader,
  takeTelnyxPacketSources } = require('./read-reconciled-free-test-input');
const { prepareFreeTestDocument, prepareFreeTestPdfDocument, pdfDocumentIdentity,
  preparePdfFromSource, preparePublishedSummary } = require('./prepare-free-test-draft');
const { createWorkDriveDraftWriter, requireDraftDestination } = require('./prepare-workdrive-draft');
const { reviewCallOutcomes } = require('./opportunity-value');
const { createReportDeliveryStorageReader, createArchiveOwnerSummaryReader, readSignedReview, distinctReportDocuments,
  ARCHIVE, PICKUP, PUBLICATION, publicationDigest, VERSION_READS } = require('../functions/analytics_sync/lib/report-delivery-storage');
const { REPORT_SUCCESSOR_REVISION } = require('../functions/analytics_sync/lib/report-successor-store');
const LIMITS = REPORT_ATTEMPT_MAXIMUMS;
const WAITING = Object.freeze({ status: 'awaiting_reconciled_evidence' });
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value);
function fail() { throw Object.assign(new Error('DRAFT_RECONCILIATION_REQUIRED'), { code: 'DRAFT_RECONCILIATION_REQUIRED' }); }

const archiveAccess = new WeakSet();
const digest = value => crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
const keyed = (prefix, identity) => crypto.createHash('sha256').update(prefix + '\0' + canonicalJson(identity)).digest('hex');

// Anchor the new edition to the current reviewed pair, including the private
// supporting source. Only the original summary is downloaded. Charge the
// bounded owner reader's entire allocation against this operation as well.
async function reviewedSummary({ publication, projectId, pdfRenderer, now, reviewDigest }, identity, pair, budget) {
  const { policy, ownerKey, readOwnerReview, reportRunStore, workdrive } = publication;
  if (policy.projectId !== projectId || canonicalJson(policy.identity) !== canonicalJson(identity)) fail();
  const attemptKey = keyed(ARCHIVE + '\0report-attempt-v1', identity);
  const bundleKey = keyed(ARCHIVE + '\0report-pdf-pair-v1', {
    ...identity, sourceGenerationKey: pair.generationKey, rendererVersion: 'free-test-pair-v1',
    reviewSnapshotSha256: reviewDigest, artifacts: { summary: pdfDocumentIdentity(pair.summary, pdfRenderer),
      supporting: pdfDocumentIdentity(pair.supporting, pdfRenderer) },
  });
  const context = { signal: budget.signal, budget };
  const original = await reportRunStore.get(attemptKey, context);
  if (original?.state.phase !== 'verified' || original.state.lastGenerationKey !== bundleKey) fail();
  budget.consume('source_read', 3);
  budget.consume('workdrive_read', VERSION_READS);
  budget.consume('report_run_read', 12);
  let approval;
  const read = createArchiveOwnerSummaryReader({ reportRunStore, workdrive, policy, ownerKey, now,
    signal: budget.signal, async readOwnerReview(ref, signal) {
      const response = structuredClone(await readOwnerReview(ref, signal));
      approval = response.facts.approval;
      return response;
    } });
  const reviewedSummarySha256 = crypto.createHash('sha256').update(await read()).digest('hex');
  budget.assertActive();
  const { ownerSha256: recipientSha256, manifestSha256 } = policy;
  const manifest = (await reportRunStore.get(bundleKey, context))?.state?.manifest;
  if (!manifest || digest(manifest) !== manifestSha256
    || manifest.artifacts.summary.documentSha256 !== reviewedSummarySha256) fail();
  async function current(stage) {
    if (stage !== 'begin') {
      const fresh = await readSignedReview(PICKUP, 'return', readOwnerReview, ownerKey, budget, now);
      if (canonicalJson(fresh.approval) !== canonicalJson(approval)) fail();
    }
    const latest = await reportRunStore.get(attemptKey, context);
    budget.assertActive();
    if (canonicalJson(original) !== canonicalJson(latest) || now() >= approval.destination.expiresAt) fail();
  }
  return { current, destination: approval.destination, priorDocuments: Object.values(manifest.artifacts)
    .map(role => role.documentSha256), selection: Object.freeze({ recipientSha256,
    manifestSha256, reviewedSummarySha256, summarySourceKey: pair.summary.generationKey }) };
}

// A review binds a previously examined pair and private destination. The
// reviewer receives a nonce and stage, never the expected values to echo.
async function openArchive(archive, identity, pair, budget) {
  const { readArchiveReview, reviewKey, projectId, pdfRenderer, now } = archive;
  const original = archive.publication ? await reviewedSummary(archive, identity, pair, budget) : null;
  const expected = original ? { purpose: PUBLICATION, projectId, role: 'summary',
    identitySha256: digest(identity), ...original.selection }
    : { purpose: ARCHIVE, projectId, sourceGenerationKey: pair.generationKey,
    summaryGenerationKey: pdfDocumentIdentity(pair.summary, pdfRenderer).generationKey,
    supportingGenerationKey: pdfDocumentIdentity(pair.supporting, pdfRenderer).generationKey };
  let approved;
  async function check(stage) {
    const facts = await readSignedReview(expected.purpose, stage, readArchiveReview, reviewKey, budget, now);
    const { destination, ...selected } = facts.approval;
    if (canonicalJson(selected) !== canonicalJson(expected) || destination.clientId !== identity.clientId
      || destination.deploymentId !== identity.deploymentId || destination.verifiedAt > facts.observedAt
      || (approved && canonicalJson(approved) !== canonicalJson(destination))) fail();
    requireDraftDestination(destination, pair.summary.scope, now());
    if (original) {
      if (destination.parentId === original.destination.parentId
        || destination.organizationId !== original.destination.organizationId
        || destination.contractQualificationDigest !== original.destination.contractQualificationDigest
        || destination.expiresAt > original.destination.expiresAt) fail();
      if (stage !== 'destination') await original.current(stage);
      requireDraftDestination(destination, pair.summary.scope, now());
    }
    approved = destination;
    return destination;
  }
  const destination = await check('begin');
  const access = Object.freeze({ budget, destination, check, pdfRenderer, publication: original?.selection,
    archiveDestination: original?.destination, priorDocuments: original?.priorDocuments, active() {
    budget.assertActive();
    if (now() < destination.verifiedAt || now() >= destination.expiresAt) fail();
  } });
  archiveAccess.add(access);
  return access;
}

/** No caller-supplied documents, trigger, recipient or live delivery hook.
 * Every invocation re-reads the signed closed journals, CRM and Analytics.
 * Rehearsal receipts never cross this private construction boundary.
 */
function createTelnyxReviewArchive(options) { return telnyxOperation(options); }

function createTelnyxSummaryPublication({ ownerKey, readOwnerReview, policy, ...options } = {}) {
  const { reviewKey, readArchiveReview, reportRunStore, workdrive, packet } = options;
  const hashKey = key => crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
  if (!policy || !packet?.inventory?.automaticRestoration || packet.inventory.manualRestoration
    || !(ownerKey instanceof crypto.KeyObject) || ownerKey.type !== 'public'
    || !(reviewKey instanceof crypto.KeyObject) || reviewKey.type !== 'public'
    || [policy.archiveKeySha256, hashKey(ownerKey)].includes(hashKey(reviewKey))
    || readArchiveReview === readOwnerReview) fail();
  return telnyxOperation(options, { policy: structuredClone(policy), ownerKey, readOwnerReview, reportRunStore, workdrive });
}

function telnyxOperation({ packet, reportRunStore, workdrive, reviewKey, readArchiveReview } = {}, publication = null) {
  const { runtimeConfig, runtimeStore, inventory, pdfRenderer, now = Date.now } = packet ?? {};
  const restore = inventory?.manualRestoration ?? inventory?.automaticRestoration;
  if (!pdfRenderer || !restore || typeof readArchiveReview !== 'function'
    || reportRunStore?.storageRevision !== REPORT_SUCCESSOR_REVISION
    || !['get', 'insert', 'compareAndSwap'].every(name => typeof reportRunStore[name] === 'function')
    || !['getMetadata', 'listChildren', 'listVersions', 'downloadVersion', 'upload'].every(name => typeof workdrive?.[name] === 'function')
    || !(reviewKey instanceof crypto.KeyObject) || reviewKey.type !== 'public' || reviewKey.asymmetricKeyType !== 'ed25519'
    || [inventory.admissionKey, inventory.terminalKey, restore.operatorKey, restore.observerKey].some(key =>
      !(key instanceof crypto.KeyObject) || key.equals(reviewKey))
    || [inventory.readAdmissionInventory, inventory.readTerminalInventory, restore.readRestoration,
      packet.readOpportunityReview, packet.readCompleteScope, packet.crm?.readDeal, packet.crm?.readReportGuard]
      .includes(readArchiveReview)) fail();
  const reader = createTelnyxPrivatePacketReader(packet);
  const { clientId, deploymentId } = inventory.binding;
  const archive = { reviewKey, readArchiveReview, publication, pdfRenderer, now, projectId: runtimeConfig.projectId,
    reviewDigest: packet.opportunityReviewDigest ?? digest({ review: null }),
    async read(_scope, { budget }) {
      const receipt = await reader({ budget });
      return { ...takeTelnyxPacketSources(receipt), generationKey: receipt.sourceGenerationKey };
    } };
  const reconcile = compose({ runtimeConfig, runtimeStore, reportRunStore, workdrive, now,
    reportBundle: true, synthetic: true, pdfRenderer }, archive);
  return async function archiveForReview(...args) {
    if (args.length) fail();
    return reconcile({ clientId, deploymentId });
  };
}

/** Trusted worker construction only; never selected by Job parameters or a toggle.
 * A durable scope claim runs BEFORE source/provider reads, with a six-failure
 * ceiling and persisted backoff. Reusing an exact draft resets failure count but
 * retains a 15-minute minimum read interval. A reviewed revision uses the same
 * validated renderer and its new content key; the old document stays immutable.
 */
function createDurableReportComposition(options) { return compose(options); }

function compose({ runtimeStore, runtimeConfig, analyticsStore,
  readCompleteScope, readOpportunityReview = null, reportRunStore: runs, workdrive,
  readOutcomes = null, outcomeReviewDigest = null, readFinancialPermission = null,
  readDestinationBinding, reattestCheckpoints = null, now = Date.now,
  budgetOptions = {}, synthetic = false, pdfRenderer = null, reportBundle = false } = {}, archive = null) {
  if (!runs || !runtimeConfig || runtimeConfig.environment !== 'development'
    || !/^[a-f0-9]{40}$/.test(runtimeConfig.sourceRevision)
    || typeof now !== 'function' || typeof synthetic !== 'boolean'
    || typeof reportBundle !== 'boolean' || (reportBundle && !pdfRenderer)
    || (readOpportunityReview !== null && typeof readOpportunityReview !== 'function')) fail();
  const reviewed = readOutcomes !== null || outcomeReviewDigest !== null || readFinancialPermission !== null;
  if (reviewed) {
    const readers = [readOutcomes, readOpportunityReview, readCompleteScope, readDestinationBinding];
    if (readFinancialPermission !== null) readers.push(readFinancialPermission);
    if (archive || !reportBundle || typeof outcomeReviewDigest !== 'string' || !/^(?!0{64}$)[a-f0-9]{64}$/.test(outcomeReviewDigest)
      || readers.some(reader => typeof reader !== 'function') || new Set(readers).size !== readers.length) fail();
  }
  async function reviewSnapshot(prepared, review, budget) {
    if (!reviewed) return digest({ review: review ?? null });
    if (!review) fail();
    // This pin covers the full history, including reversals. No private total
    // or raw confirmation enters a document, durable row or delivery reader.
    await reviewCallOutcomes({ input: prepared.input, details: prepared.callDetails, budget, opportunityReview: review },
      { readOutcomes, reviewDigest: outcomeReviewDigest, readFinancialPermission, now });
    return digest({ purpose: 'private-outcome-pair-v1', review, outcomeReviewDigest });
  }
  const timeoutMs = budgetOptions.timeoutMs ?? (reportBundle ? 120000 : 60000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000
    || Object.keys(budgetOptions).some(key => !['timeoutMs', 'limits'].includes(key))) fail();
  const ceilings = reportBundle ? REPORT_PAIR_ATTEMPT_MAXIMUMS : LIMITS;
  const limits = { ...ceilings, ...budgetOptions.limits };
  // Trusted configuration may narrow ceilings, never expand them silently.
  if (Object.keys(limits).length !== Object.keys(LIMITS).length
    || Object.keys(limits).some(key => !Number.isSafeInteger(limits[key])
      || limits[key] < 1 || limits[key] > ceilings[key])) fail();
  // Reject a known-incomplete HTTP plan before any durable/render claim is consumed.
  // Each complete partition pass is three fixed metadata/export pairs; review
  // adds the existing extra source fence. Narrowing remains allowed above this floor.
  if (reportBundle && (timeoutMs !== 120000
    || limits.analytics_read < (readOpportunityReview ? 24 : 18)
    || Object.keys(ceilings).some(kind => kind !== 'analytics_read' && limits[kind] !== ceilings[kind]))) fail();
  const read = archive?.read ?? createReconciledFreeTestInputReader({ runtimeStore, runtimeConfig,
    analyticsStore, readCompleteScope, reattestCheckpoints, now });
  async function reconcile(scope, options = {}) {
    let budget, access;
    try {
      if (!scope || Object.keys(scope).sort().join(',') !== 'clientId,deploymentId'
        || !id(scope.clientId) || !id(scope.deploymentId)
        || Object.keys(options).some(key => key !== 'signal')) fail();
      const clock = archive ? () => {
        const at = now();
        if (access && (at < access.destination.verifiedAt || at >= access.destination.expiresAt)) fail();
        return at;
      } : now;
      budget = createReportAttemptBudget({ signal: options.signal, timeoutMs, limits, now: clock });
      const context = Object.freeze({ signal: budget.signal, budget });
      // ReportRuns requires true period/relationship identity even for a pending
      // verification attempt. Read the existing canonical terminal row; do not
      // fabricate a period from the retry clock or manufacture report success.
      budget.consume('source_read');
      const terminal = await runtimeStore.unique(runtimeConfig.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', scope.deploymentId);
      budget.assertActive();
      const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString() === value;
      if (!terminal || terminal.CLIENT_ID !== scope.clientId
        || terminal.SOURCE_REVISION !== runtimeConfig.sourceRevision
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(terminal.ACTIVE_CONFIGURATION_VERSION_ID)
        || !instant(terminal.ACTUAL_START_AT) || !instant(terminal.STOPPED_AT)
        || terminal.STOPPED_AT < terminal.ACTUAL_START_AT) fail();
      const identity = { ...scope, environment: runtimeConfig.environment, sourceRevision: runtimeConfig.sourceRevision,
        configurationVersionId: terminal.ACTIVE_CONFIGURATION_VERSION_ID,
        periodStart: terminal.ACTUAL_START_AT.slice(0, 10), periodEnd: terminal.STOPPED_AT.slice(0, 10) };
      const publishing = Boolean(archive?.publication);
      if (publishing && terminal.TEST_STATUS !== 'Completed') fail();
      const prefix = archive ? (publishing ? PUBLICATION : ARCHIVE) + '\0' : '';
      const key = crypto.createHash('sha256').update(`${prefix}report-attempt-v1\0${canonicalJson(identity)}`).digest('hex');
      let row = await runs.get(key, context);
      budget.assertActive();
      if (row) {
        if (row.state.kind !== 'report_attempt_v1' || canonicalJson(row.state.identity) !== canonicalJson(identity)
          || !Number.isSafeInteger(row.state.failures) || row.state.failures < 0 || row.state.failures > 6
          || !Number.isSafeInteger(row.state.nextAttemptAt)
          || !['working', 'waiting', 'verified'].includes(row.state.phase)) fail();
        if (row.state.failures >= 6 || row.state.nextAttemptAt > now()) return WAITING;
      }
      let prepared;
      if (archive) {
        // Size all three complete passes and all signed destination checks
        // before spending even a render claim. Never split an oversized pair.
        prepared = await read(scope, context);
        const used = budget.snapshot();
        const approvalReads = publishing ? 16 : 14;
        if ((used.source_read - 1) * 3 + 1 + approvalReads > limits.source_read || used.analytics_read * 3 > limits.analytics_read
          || terminal.DEPLOYMENT_ID !== scope.deploymentId
          || prepared.summary.scope.configurationVersion !== identity.configurationVersionId
          || prepared.summary.periodStart !== identity.periodStart || prepared.summary.periodEnd !== identity.periodEnd) fail();
        access = await openArchive(archive, identity, prepared, budget);
      }
      const failures = (row?.state.failures || 0) + 1;
      const backoffMs = Math.min(1800000, 60000 * 2 ** (failures - 1));
      const claim = { kind: 'report_attempt_v1', identity, phase: 'working', owner: crypto.randomUUID(),
        failures, nextAttemptAt: now() + Math.max(timeoutMs + 5000, backoffMs),
        lastGenerationKey: row?.state.lastGenerationKey || null };
      row = row ? await runs.compareAndSwap(row, claim, context) : await runs.insert(key, claim, context);
      budget.assertActive();
      if (!row || canonicalJson(row.state) !== canonicalJson(claim)) return WAITING;
      if (!archive) prepared = await read(scope, context);
      budget.assertActive();
      if (prepared === null) {
        if (!await runs.compareAndSwap(row, { ...claim, phase: 'waiting' }, context)) fail();
        return WAITING;
      }
      let opportunityReview = null;
      if (readOpportunityReview) {
        opportunityReview = structuredClone(await readOpportunityReview(scope, context));
        budget.assertActive();
        if (opportunityReview === undefined) fail();
        prepared = await read(scope, context);
        budget.assertActive();
        if (prepared === null) {
          if (!await runs.compareAndSwap(row, { ...claim, phase: 'waiting' }, context)) fail();
          return WAITING;
        }
      }
      const documentOptions = { callDetails: prepared.callDetails, opportunityReview, now: now(), synthetic };
      const reviewSnapshotSha256 = archive?.reviewDigest ?? await reviewSnapshot(prepared, opportunityReview, budget);
      const source = archive ? prepared : prepareFreeTestDocument(prepared.input, documentOptions);
      const write = createWorkDriveDraftWriter({ reportRunStore: runs, workdrive, now, archive: access,
        async readDestinationBinding(...args) {
          if (archive) return access.check('destination');
          const binding = await readDestinationBinding(...args);
          if (binding?.clientId !== scope.clientId || binding?.deploymentId !== scope.deploymentId) fail();
          return binding;
        } });
      const roles = publishing ? ['summary'] : reportBundle ? ['summary', 'supporting'] : [null];
      const sources = roles.map(role => ({ role, packetOptions: { ...documentOptions,
        ...(role ? { packetRole: role } : {}) }, source: publishing ? preparePublishedSummary(prepared.summary, access)
          : archive ? prepared[role] : role
          ? prepareFreeTestDocument(prepared.input, { ...documentOptions, packetRole: role }) : source }));
      let bundleRow = null;
      let bundleIdentity = null;
      if (reportBundle && !publishing) {
        bundleIdentity = { ...identity, sourceGenerationKey: source.generationKey,
          rendererVersion: 'free-test-pair-v1', reviewSnapshotSha256, artifacts: Object.fromEntries(sources.map(item =>
            [item.role, pdfDocumentIdentity(item.source, pdfRenderer)])) };
        const bundleKey = crypto.createHash('sha256').update(`${prefix}report-pdf-pair-v1\0${canonicalJson(bundleIdentity)}`).digest('hex');
        bundleRow = await runs.get(bundleKey, context);
        if (!bundleRow) bundleRow = await runs.insert(bundleKey, { kind: 'report_bundle_v1',
          identity: bundleIdentity, phase: 'working', manifest: null }, context);
        budget.assertActive();
        if (!bundleRow || bundleRow.state.kind !== 'report_bundle_v1'
          || canonicalJson(bundleRow.state.identity) !== canonicalJson(bundleIdentity)
          || !['working','accepted'].includes(bundleRow.state.phase)) fail();
      }
      const artifacts = {};
      for (const { role, packetOptions, source } of sources) {
        access?.active();
        let document = source;
        let cached = null;
        let generationRow = null;
        if (pdfRenderer) {
          const pdfIdentity = pdfDocumentIdentity(source, pdfRenderer);
          const renderIdentity = { ...identity, ...pdfIdentity };
          const renderKey = crypto.createHash('sha256')
            .update(`report-pdf-generation-v1\0${canonicalJson(renderIdentity)}`).digest('hex');
          generationRow = await runs.get(renderKey, context);
          budget.assertActive();
          const owner = crypto.randomUUID();
          let mine = false;
          if (!generationRow) {
            const state = { kind: 'pdf_generation_v1', identity: renderIdentity,
              phase: 'render_started', owner, accepted: null };
            generationRow = await runs.insert(renderKey, state, context);
            budget.assertActive();
            mine = generationRow?.state.owner === owner;
          }
          if (!generationRow || generationRow.state.kind !== 'pdf_generation_v1'
            || canonicalJson(generationRow.state.identity) !== canonicalJson(renderIdentity)
            || !['render_started', 'accepted'].includes(generationRow.state.phase)) fail();
          // A consumed dispatch never expires or resets. Unknown rendering/upload
          // completion may be reconciled from exact stored bytes, never rerendered.
          cached = await write.readExistingPdf(source, pdfRenderer, context);
          budget.assertActive();
          if (cached) document = cached.document;
          else if (mine && archive) {
            await access.check('render_' + role);
            const bytes = await pdfRenderer.render({ html: Buffer.from(source.document),
              revisionAt: prepared.revisionAt, signal: budget.signal });
            document = preparePdfFromSource(source, pdfRenderer, bytes, access);
          } else if (mine) document = await prepareFreeTestPdfDocument(prepared.input, packetOptions, pdfRenderer, context);
          else fail();
          budget.assertActive();
          if (document.generationKey !== pdfIdentity.generationKey || access?.priorDocuments?.includes(document.documentSha256)) fail();
          // Both new and recovered PDFs must pass before a second upload or pair acceptance.
          if (role === 'supporting' && !distinctReportDocuments({ summary: artifacts.summary, supporting: document })) fail();
          if (generationRow.state.phase === 'accepted'
            && (!cached || generationRow.state.accepted?.generationKey !== document.generationKey
              || generationRow.state.accepted?.documentSha256 !== document.documentSha256
              || generationRow.state.accepted?.receiptSha256 !== cached.result.receiptSha256)) fail();
          // Export/retrieval is asynchronous: re-attest the complete current
          // source before accepting the result, without replaying CRM/imports.
          const freshReview = readOpportunityReview
            ? structuredClone(await readOpportunityReview(scope, context)) : opportunityReview;
          budget.assertActive();
          const fresh = await read(scope, context);
          budget.assertActive();
          if (!fresh || (readOpportunityReview && freshReview === undefined)
            || (reportBundle && !archive && await reviewSnapshot(fresh, freshReview, budget) !== reviewSnapshotSha256)) fail();
          // A Telnyx packet pins its independent review digest in both
          // source identities, even when the visible numbers did not change.
          if (archive && fresh.generationKey !== prepared.generationKey) fail();
          const currentSource = publishing ? preparePublishedSummary(fresh.summary, access)
            : archive ? fresh[role] : prepareFreeTestDocument(fresh.input, {
            callDetails: fresh.callDetails, opportunityReview: freshReview, now: now(), synthetic, ...(role ? { packetRole: role } : {}) });
          if (currentSource.generationKey !== document.sourceGenerationKey) fail();
        }
        const result = cached?.result || await write(document, context);
        budget.assertActive();
        if (generationRow && generationRow.state.phase !== 'accepted') {
          const accepted = { generationKey: result.generationKey,
            documentSha256: result.documentSha256, receiptSha256: result.receiptSha256 };
          const state = { ...generationRow.state, phase: 'accepted', accepted };
          const saved = await runs.compareAndSwap(generationRow, state, context);
          budget.assertActive();
          const verified = saved || await runs.get(generationRow.key, context);
          budget.assertActive();
          if (!verified || canonicalJson(verified.state) !== canonicalJson(state)) fail();
        }
        budget.assertActive();
        artifacts[role || "legacy"] = result;
      }
      let result = artifacts.legacy;
      if (publishing) {
        // The upload and immutable version readback can span a source
        // revision. A superseded file stays private and cannot be replayed.
        const final = await read(scope, context);
        if (final.generationKey !== prepared.generationKey) fail();
        await access.check('accept_summary');
        result = artifacts.summary;
      } else if (reportBundle) {
        if (archive) await access.check('accept_pair');
        if (reviewed) {
          // A correction or revocation during the final upload leaves the
          // files private and the pair unverified, even on cached replay.
          const current = structuredClone(await readOpportunityReview(scope, context));
          if (await reviewSnapshot(prepared, current, budget) !== reviewSnapshotSha256) fail();
        }
        const manifest = { schemaVersion: 1, sourceGenerationKey: source.generationKey,
          initialDeliveryArtifact: 'summary', supportingAvailability: 'private', reviewSnapshotSha256,
          artifacts: Object.fromEntries(['summary','supporting'].map(role => [role, {
            generationKey: artifacts[role].generationKey, documentSha256: artifacts[role].documentSha256,
            receiptSha256: artifacts[role].receiptSha256,
            privateReceiptKey: crypto.createHash('sha256').update(`workdrive-draft-v1\0${artifacts[role].generationKey}`).digest('hex') }])) };
        const manifestSha256 = crypto.createHash('sha256').update(canonicalJson(manifest)).digest('hex');
        const state = { ...bundleRow.state, phase: 'accepted', manifest, manifestSha256 };
        if (bundleRow.state.phase === 'accepted') {
          if (canonicalJson(bundleRow.state) !== canonicalJson(state)) fail();
        } else {
          const saved = await runs.compareAndSwap(bundleRow, state, context);
          const verified = saved || await runs.get(bundleRow.key, context);
          if (!verified || canonicalJson(verified.state) !== canonicalJson(state)) fail();
        }
        budget.assertActive();
        result = Object.freeze({ status: 'report_pair_verified_not_for_delivery',
          generationKey: bundleRow.key, documentSha256: manifestSha256, receiptSha256: manifestSha256,
          manifestSha256, manifest: Object.freeze(manifest), artifacts: Object.freeze(artifacts) });
      }
      const finished = { ...claim, phase: 'verified', failures: 0,
        nextAttemptAt: now() + 900000, lastGenerationKey: result.generationKey };
      let output;
      if (publishing) {
        output = Object.freeze({ status: 'internal_qa_summary_verified_not_for_delivery',
          generationKey: result.generationKey, documentSha256: result.documentSha256, receiptSha256: result.receiptSha256 });
        // Bind the original owner and reviewed archive without another write.
        // This row precedes final approval and cannot authorize pickup alone.
        finished.publicationSha256 = publicationDigest(access.publication, output, archive.publication.policy,
          archive.reviewKey, access.archiveDestination);
      }
      if (!await runs.compareAndSwap(row, finished, context)) fail();
      budget.assertActive();
      if (publishing) {
        await access.check('return');
        return output;
      }
      return archive ? Object.freeze({ status: 'private_review_archive_verified_not_for_delivery',
        evidenceDigest: result.manifestSha256 }) : result;
    } catch { fail(); }
    finally { if (access) archiveAccess.delete(access); budget?.close(); }
  }
  // The trusted runtime wrapper recognizes this bounded duration; public job
  // input and environment configuration cannot install or lengthen this hook.

  /** Separately admitted inspection after ordinary attempts are exhausted. No
   * durable adoption: legacy ownership and every effect claim remain unchanged.
   * Exact stored receipts/bytes may support an ephemeral evidence attestation;
   * absent receipts or bytes never authorize rendering, upload or delivery. */
  async function inspectExhausted(scope, options = {}) {
    let budget;
    try {
      if (!reportBundle || !scope || Object.keys(scope).sort().join(',') !== 'clientId,deploymentId'
        || !id(scope.clientId) || !id(scope.deploymentId)
        || Object.keys(options).some(key => key !== 'signal')) fail();
      budget = createReportAttemptBudget({ signal: options.signal, timeoutMs: 120000, now,
        limits: { ...REPORT_PAIR_ATTEMPT_MAXIMUMS, checkpoint_write: 0, workdrive_read: 2 * VERSION_READS,
          workdrive_write: 0, report_run_write: 0 } });
      const context = { signal: budget.signal, budget };
      const active = () => budget.assertActive();
      const digest = value => crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
      budget.consume('source_read');
      const terminal = structuredClone(await runtimeStore.unique(runtimeConfig.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', scope.deploymentId));
      active();
      const instant = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
      if (terminal?.CLIENT_ID !== scope.clientId || terminal.SOURCE_REVISION !== runtimeConfig.sourceRevision
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(terminal.ACTIVE_CONFIGURATION_VERSION_ID)
        || !instant(terminal.ACTUAL_START_AT) || !instant(terminal.STOPPED_AT)
        || terminal.STOPPED_AT < terminal.ACTUAL_START_AT) fail();
      const identity = { ...scope, environment: runtimeConfig.environment, sourceRevision: runtimeConfig.sourceRevision,
        configurationVersionId: terminal.ACTIVE_CONFIGURATION_VERSION_ID,
        periodStart: terminal.ACTUAL_START_AT.slice(0, 10), periodEnd: terminal.STOPPED_AT.slice(0, 10) };
      const attemptKey = crypto.createHash('sha256').update(`report-attempt-v1\0${canonicalJson(identity)}`).digest('hex');
      const attempt = await runs.get(attemptKey, context); active();
      if (attempt?.state?.kind !== 'report_attempt_v1' || attempt.state.failures !== 6
        || canonicalJson(attempt.state.identity) !== canonicalJson(identity)
        || !['working','waiting','verified'].includes(attempt.state.phase)
        || !Number.isSafeInteger(attempt.state.nextAttemptAt)) fail();
      // Explicitly omit checkpoint re-attestation, even if routine composition
      // has it configured: inspection never repairs freshness with a write.
      const inspectSource = createReconciledFreeTestInputReader({ runtimeStore, runtimeConfig,
        analyticsStore, readCompleteScope, now });
      const prepared = await inspectSource(scope, context); active();
      if (!prepared) fail();
      const review = readOpportunityReview ? structuredClone(await readOpportunityReview(scope, context)) : null;
      active(); if (review === undefined) fail();
      const reviewSnapshotSha256 = await reviewSnapshot(prepared, review, budget);
      const documentOptions = { callDetails: prepared.callDetails, opportunityReview: review, now: now(), synthetic };
      const source = prepareFreeTestDocument(prepared.input, documentOptions);
      const artifacts = Object.fromEntries(['summary','supporting'].map(role => [role, pdfDocumentIdentity(
        prepareFreeTestDocument(prepared.input, { ...documentOptions, packetRole: role }), pdfRenderer)]));
      const bundleIdentity = { ...identity, sourceGenerationKey: source.generationKey,
        rendererVersion: 'free-test-pair-v1', reviewSnapshotSha256, artifacts };
      const bundleKey = crypto.createHash('sha256').update(`report-pdf-pair-v1\0${canonicalJson(bundleIdentity)}`).digest('hex');
      const bundle = await runs.get(bundleKey, context); active();
      if (bundle?.state?.kind !== 'report_bundle_v1' || canonicalJson(bundle.state.identity) !== canonicalJson(bundleIdentity)
        || !['working','accepted'].includes(bundle.state.phase)) fail();
      const evidenceRows = new Map([[attemptKey, attempt], [bundleKey, bundle]]);
      const refs = {};
      for (const role of ['summary','supporting']) {
        const generationIdentity = { ...identity, ...artifacts[role] };
        const generationKey = crypto.createHash('sha256').update(`report-pdf-generation-v1\0${canonicalJson(generationIdentity)}`).digest('hex');
        const generation = await runs.get(generationKey, context); active();
        if (generation?.state?.kind !== 'pdf_generation_v1'
          || canonicalJson(generation.state.identity) !== canonicalJson(generationIdentity)
          || !['render_started','accepted'].includes(generation.state.phase)) fail();
        const privateReceiptKey = crypto.createHash('sha256').update(`workdrive-draft-v1\0${artifacts[role].generationKey}`).digest('hex');
        const draft = await runs.get(privateReceiptKey, context); active();
        if (draft?.state?.kind !== 'workdrive_draft_v1' || draft.state.phase !== 'verified'
          || draft.state.identity?.generationKey !== artifacts[role].generationKey || !draft.state.receipt) fail();
        const ref = { generationKey: artifacts[role].generationKey,
          documentSha256: draft.state.identity.documentSha256, receiptSha256: digest(draft.state.receipt), privateReceiptKey };
        if (generation.state.phase === 'accepted' && canonicalJson(generation.state.accepted) !== canonicalJson({
          generationKey: ref.generationKey, documentSha256: ref.documentSha256, receiptSha256: ref.receiptSha256 })) fail();
        if (generation.state.phase === 'render_started' && generation.state.accepted !== null) fail();
        refs[role] = ref; evidenceRows.set(generationKey, generation); evidenceRows.set(privateReceiptKey, draft);
      }
      const manifest = { schemaVersion: 1, sourceGenerationKey: source.generationKey, initialDeliveryArtifact: 'summary',
        supportingAvailability: 'private', reviewSnapshotSha256: bundleIdentity.reviewSnapshotSha256, artifacts: refs };
      const manifestSha256 = digest(manifest);
      if (bundle.state.phase === 'accepted' && (bundle.state.manifestSha256 !== manifestSha256
        || canonicalJson(bundle.state.manifest) !== canonicalJson(manifest))) fail();
      if (bundle.state.phase === 'working' && bundle.state.manifest !== null) fail();
      // The reader validates both exact immutable versions against current
      // destination authority. Its accepted view is temporary, never persisted.
      const acceptedView = { ...bundle, state: { ...bundle.state, phase: 'accepted', manifest, manifestSha256 } };
      const readonlyRuns = { async get(key, readOptions) {
        const actual = await runs.get(key, readOptions);
        if (!evidenceRows.has(key) || canonicalJson(actual) !== canonicalJson(evidenceRows.get(key))) fail();
        return key === bundleKey ? structuredClone(acceptedView) : actual;
      } };
      for (const role of ['summary','supporting']) {
        // The nested reader has its own short deadline and budget.
        budget.consume('workdrive_read', VERSION_READS);
        const reader = createReportDeliveryStorageReader({ reportRunStore: readonlyRuns, workdrive,
          readDestinationBinding, now, artifactRole: role, timeoutMs: 10000 });
        await reader({ signal: budget.signal, snapshot: { binding: identity,
          report: { generationKey: bundleKey, manifestSha256, [role]: { role, ...refs[role] } } } }); active();
      }
      const finalReview = readOpportunityReview ? structuredClone(await readOpportunityReview(scope, context)) : null;
      const final = await inspectSource(scope, context); active();
      if (!final || finalReview === undefined || await reviewSnapshot(final, finalReview, budget) !== bundleIdentity.reviewSnapshotSha256
        || prepareFreeTestDocument(final.input, { callDetails: final.callDetails, opportunityReview: finalReview,
          now: now(), synthetic }).generationKey !== source.generationKey) fail();
      for (const [key, prior] of evidenceRows) {
        if (canonicalJson(await runs.get(key, context)) !== canonicalJson(prior)) fail(); active();
      }
      return Object.freeze({ status: 'exhausted_report_evidence_inspected_not_adopted', generationKey: bundleKey,
        manifestSha256, evidenceDigest: digest({ rows: [...evidenceRows].sort(([a],[b]) => a.localeCompare(b)) }),
        legacyEvidence: [...evidenceRows.values()].some(row => row.storageRevision === 'legacy_read_only_v1'),
        persisted: false, qualificationAuthority: false, deliveryAuthority: false });
    } catch { fail(); } finally { budget?.close(); }
  }
  Object.defineProperty(reconcile, 'inspectExhausted', { value: Object.freeze(inspectExhausted) });

  Object.defineProperty(reconcile, 'attemptTimeoutMs', { value: timeoutMs });
  return Object.freeze(reconcile);
}

module.exports = { createDurableReportComposition, createTelnyxReviewArchive, createTelnyxSummaryPublication,
  isArchiveAccess: value => archiveAccess.has(value),
  REPORT_ATTEMPT_LIMITS: LIMITS, REPORT_PAIR_ATTEMPT_LIMITS: REPORT_PAIR_ATTEMPT_MAXIMUMS };
