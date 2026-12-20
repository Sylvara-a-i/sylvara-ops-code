'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canonicalJson } = require('../functions/analytics_sync/lib/facts');
const { renderFreeTestReport, CLIENT_DRAFT_RENDERER_VERSION } = require('./render-free-test-report');
const { isClientCallDetails } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/reporting');
const { createReconciledFreeTestInputReader, telnyxPacketContext,
  takeTelnyxPacketSources } = require('./read-reconciled-free-test-input');

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 4096;
const REVIEW_STATE = 'draft_generated_owner_review_required_delivery_not_authorized';
const INPUT_KEYS = new Set(['privateDirectory', 'now', 'synthetic', 'callDetails', 'opportunityReview', 'packetRole']);
const preparedDocuments = new WeakSet();
// Rehearsal sources and derived PDF bytes never acquire writer provenance.
// Even local PDF identity checks expire with the original read attempt.
const heldPacketDocuments = new WeakMap();

function fail() {
  // Neither filesystem diagnostics nor renderer errors may expose private input,
  // document contents, identifiers or paths to callers or an execution log.
  const error = new Error('DRAFT_RECONCILIATION_REQUIRED');
  error.code = 'DRAFT_RECONCILIATION_REQUIRED';
  throw error;
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

function privateDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value)
    || (process.platform === 'win32' && value.slice(2).includes(':'))) fail();
  const requested = path.resolve(value);
  const physical = fs.realpathSync(requested);
  const normalize = (candidate) => process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  if (normalize(requested) !== normalize(physical)) fail();
  const metadata = fs.lstatSync(requested);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail();
  let current = physical;
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) fail();
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return physical;
}

function readOptional(file, maximumBytes) {
  let metadata;
  try { metadata = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1
    || metadata.size < 1 || metadata.size > maximumBytes) fail();
  const bytes = fs.readFileSync(file);
  const after = fs.lstatSync(file);
  if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1
    || after.ino !== metadata.ino || after.dev !== metadata.dev
    || after.size !== metadata.size || bytes.length !== metadata.size) fail();
  return bytes;
}

function exclusiveWrite(file, bytes) {
  let descriptor;
  try { descriptor = fs.openSync(file, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  return true;
}

function exactBytes(actual, expected) {
  if (!actual || !actual.equals(expected)) fail();
}

/** Prepare one private client draft from the existing terminal/reconciliation gate.
 *
 * This is the bounded local completion hook, not an installed cloud trigger.
 * The existing optional analytics_sync checkpoint hook still needs a trusted
 * adapter for ALL three partitions and approved private storage before binding.
 * Runtime REPORT_RECONCILIATION_STATUS=Completed alone is never accepted here.
 *
 * The caller's prepared in-memory callDetails retains its runtime validation
 * brand; this module does not deserialize a free-text adjunct or create another
 * truth store. The renderer validates every input before a filesystem mutation.
 *
 * An exclusive durable intent fences duplicate generation. A crash after intent
 * but before a complete document is an ambiguous write, not permission to retry.
 * Only exact document readback can complete a missing receipt. No overwrite,
 * automatic cleanup, approval, delivery, provider request or credential read is
 * offered. The explicit directory must already have the approved private access
 * and retention policy; POSIX mode 0600 does not establish Windows ACL privacy.
 * An untrusted process able to modify that directory is outside this boundary.
 */
function prepareFreeTestDocument(input, options = {}) {
  try {
    if (!options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some((key) => !INPUT_KEYS.has(key))) fail();
    const { now = Date.now(), synthetic = false, packetRole = null } = options;
    const packet = telnyxPacketContext(input, options.callDetails, options.opportunityReview);
    if (!Number.isSafeInteger(now) || typeof synthetic !== 'boolean'
      || (packetRole !== null && !['summary','supporting'].includes(packetRole))
      || (packet ? !synthetic || !packetRole : !isClientCallDetails(options.callDetails))
      || typeof CLIENT_DRAFT_RENDERER_VERSION !== 'string'
      || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(CLIENT_DRAFT_RENDERER_VERSION)) fail();
    const renderOptions = { now, synthetic, audience: 'client', packetRole,
      // Fresh readback time controls admission; the immutable source version
      // controls the printed date so next-day reconciliation is idempotent.
      documentRevisionAt: packet?.revisionAt ?? Date.parse(input?.finalResult?.SOURCE_MODIFIED_AT) };
    for (const key of ['callDetails', 'opportunityReview']) {
      if (Object.hasOwn(options, key)) renderOptions[key] = options[key];
    }
    const sourceRendererVersion = packetRole ? `free-test-packet-v1.${packetRole}` : CLIENT_DRAFT_RENDERER_VERSION;
    const document = Buffer.from(renderFreeTestReport(input, renderOptions), 'utf8');
    if (document.length < 1 || document.length > MAX_DOCUMENT_BYTES) fail();
    if (packet) {
      packet.budget.assertActive();
      // Validate the actual native conversion payload, including inline
      // fonts and size limits, without creating a renderer or sending it.
      require('../functions/analytics_sync/lib/native-pdf-renderer').preparePdfPayload(document);
    }
    const documentSha256 = hash(document);
    const scope = input.evidence.scopes[0];
    const generationKey = hash(`free-test-client-draft-v1\0${canonicalJson({
      environment: input.deployment.ENVIRONMENT,
      clientKey: input.deployment.CLIENT_KEY,
      deploymentKey: input.deployment.DEPLOYMENT_KEY,
      configurationVersion: input.deployment.CONFIGURATION_VERSION,
      finalSourceModifiedAt: input.finalResult.SOURCE_MODIFIED_AT,
      sourceRevision: input.finalResult.SOURCE_REVISION,
      ...(packet ? { finalReadbackDigest: packet.finalReadbackDigest,
        opportunityReviewDigest: packet.opportunityReviewDigest } : {}),
      rowsets: Object.fromEntries(['deployment', 'call', 'final_test_result'].map((kind) =>
        [kind, scope.analytics_readback.record_types[kind].rowset_digest])),
      rendererVersion: sourceRendererVersion,
      documentSha256,
    })}`);
    const prepared = Object.freeze({ generationKey, documentSha256, document,
      periodStart: input.finalResult.TEST_STARTED_AT.slice(0, 10),
      periodEnd: input.finalResult.TEST_ENDED_AT.slice(0, 10),
      rendererVersion: sourceRendererVersion, scope: Object.freeze({
        environment: input.deployment.ENVIRONMENT, clientKey: input.deployment.CLIENT_KEY,
        deploymentKey: input.deployment.DEPLOYMENT_KEY,
        configurationVersion: input.deployment.CONFIGURATION_VERSION,
        sourceRevision: input.finalResult.SOURCE_REVISION,
      }) });
    if (packet) heldPacketDocuments.set(prepared, { budget: packet.budget, renderer: packet.pdfRenderer });
    else preparedDocuments.add(prepared);
    return prepared;
  } catch { fail(); }
}

/** A stable source/renderer identity owns ONE accepted PDF byte sequence.
 * Actual bytes have their own immutable checksum. Provider metadata variation
 * is never permission to generate another document for the same identity.
 */
function pdfDocumentIdentity(source, pdfRenderer) {
  const held = heldPacketDocuments.get(source);
  held?.budget.assertActive();
  if (held && held.renderer !== pdfRenderer) fail();
  if ((!held && !preparedDocuments.has(source)) || source.format === 'pdf'
    || hash(source.document) !== source.documentSha256
    || !pdfRenderer || typeof pdfRenderer.render !== 'function'
    || typeof pdfRenderer.version !== 'string'
    || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(pdfRenderer.version)
    || !/^[a-f0-9]{64}$/.test(pdfRenderer.qualificationDigest)
    || /^0+$/.test(pdfRenderer.qualificationDigest)) fail();
  const rendererVersion = `${source.rendererVersion}.pdf.${pdfRenderer.version}`;
  const generationKey = hash(`free-test-client-pdf-v2\0${canonicalJson({
    sourceGenerationKey: source.generationKey, rendererVersion,
    rendererQualificationDigest: pdfRenderer.qualificationDigest })}`);
  return Object.freeze({ generationKey, rendererVersion,
    sourceGenerationKey: source.generationKey,
    rendererQualificationDigest: pdfRenderer.qualificationDigest });
}

// A held packet stays outside the ordinary document set, including after
// archival. Only this active review attempt can use its original objects.
function isArchiveDocument(source, access) {
  const held = heldPacketDocuments.get(source);
  return Boolean(held && require('./create-durable-report-composition').isArchiveAccess(access)
    && held.budget === access.budget && held.renderer === access.pdfRenderer
    && held.publication === access.publication);
}

// Preserve precisely the reviewed HTML, including all figures and the
// synthetic disclosure. Only these two fixed draft labels may change.
function preparePublishedSummary(source, access) {
  const held = heldPacketDocuments.get(source);
  if (!held || held.publication || !access?.publication
    || !require('./create-durable-report-composition').isArchiveAccess(access)
    || source.rendererVersion !== 'free-test-packet-v1.summary' || held.budget !== access.budget
    || held.renderer !== access.pdfRenderer || hash(source.document) !== source.documentSha256
    || source.generationKey !== access.publication.summarySourceKey) fail();
  access.active();
  let html = source.document.toString('utf8');
  for (const [prior, next] of [
    ['@bottom-left {content:"Private draft | Rev. ', '@bottom-left {content:"Internal QA | Rev. '],
    ['Synthetic preview - no live calls. Private review draft.', 'Synthetic preview - no live calls. Internal QA summary.'],
  ]) {
    if (html.split(prior).length !== 2) fail();
    html = html.replace(prior, next);
  }
  const document = Buffer.from(html, 'utf8');
  const documentSha256 = hash(document);
  const rendererVersion = 'free-test-qa-summary-v1';
  const generationKey = hash(rendererVersion + '\0' + canonicalJson({ ...access.publication, documentSha256 }));
  const summary = Object.freeze({ ...source, document, documentSha256, rendererVersion, generationKey });
  heldPacketDocuments.set(summary, { ...held, publication: access.publication });
  return summary;
}

function preparePdfFromSource(source, pdfRenderer, rendered, access) {
  if (heldPacketDocuments.has(source)) {
    if (!isArchiveDocument(source, access)) fail();
    access.active();
  }
  return bindPdf(source, pdfRenderer, rendered);
}

function bindPdf(source, pdfRenderer, rendered) {
  const identity = pdfDocumentIdentity(source, pdfRenderer);
  if (!Buffer.isBuffer(rendered) || rendered.length < 16 || rendered.length > MAX_DOCUMENT_BYTES
    || !/^%PDF-1\.[0-7]/.test(rendered.subarray(0, 8).toString('ascii'))
    || !/%%EOF\s*$/.test(rendered.subarray(-1024).toString('ascii'))) fail();
  const document = Buffer.from(rendered);
  const prepared = Object.freeze({ ...source, ...identity, document,
    documentSha256: hash(document), format: 'pdf' });
  const held = heldPacketDocuments.get(source);
  if (held) heldPacketDocuments.set(prepared, held);
  else preparedDocuments.add(prepared);
  return prepared;
}

// Consume the same receipt as HTML release before any asynchronous work.
// One failed or ambiguous render withholds both roles and spends the pair.
async function prepareTelnyxPacketPdfs(receipt, ...extra) {
  try {
    const pair = takeTelnyxPacketSources(receipt);
    const { budget, renderer } = heldPacketDocuments.get(pair.summary);
    if (extra.length || !renderer || heldPacketDocuments.get(pair.supporting)?.budget !== budget) fail();
    async function render(source) {
      pdfDocumentIdentity(source, renderer);
      const bytes = await renderer.render({ html: Buffer.from(source.document),
        revisionAt: pair.revisionAt, signal: budget.signal });
      return bindPdf(source, renderer, bytes);
    }
    const summary = await render(pair.summary);
    const supporting = await render(pair.supporting);
    budget.assertActive();
    if (summary.documentSha256 === supporting.documentSha256) fail();
    return Object.freeze({ summary, supporting });
  } catch { fail(); }
}

/** Trusted renderer only. Envelope checks are not text/layout acceptance.
 * Abort stops local admission and handles late promises; it does NOT assert
 * that a remote conversion was cancelled. The durable dispatch claim remains.
 */
async function prepareFreeTestPdfDocument(input, options = {}, pdfRenderer, context = {}) {
  let cancel;
  try {
    const source = prepareFreeTestDocument(input, options);
    pdfDocumentIdentity(source, pdfRenderer);
    const active = () => { context.budget?.assertActive(); if (context.signal?.aborted) fail(); };
    active();
    const pending = Promise.resolve().then(() => {
      active();
      return pdfRenderer.render({ html: Buffer.from(source.document),
        revisionAt: Date.parse(input.finalResult.SOURCE_MODIFIED_AT), signal: context.signal });
    });
    const aborted = new Promise((resolve, reject) => {
      cancel = () => reject(Object.assign(new Error('DRAFT_RECONCILIATION_REQUIRED'),
        { code: 'DRAFT_RECONCILIATION_REQUIRED' }));
      context.signal?.addEventListener('abort', cancel, { once: true });
      if (context.signal?.aborted) cancel();
    });
    const rendered = await Promise.race([pending, aborted]);
    active();
    return preparePdfFromSource(source, pdfRenderer, rendered);
  } catch { fail(); }
  finally { context.signal?.removeEventListener('abort', cancel); }
}

async function prepareFreeTestDraft(input, options = {}) {
  return storePreparedDraft(prepareFreeTestDocument(input, options), options);
}

async function prepareFreeTestPdfDraft(input, options = {}, pdfRenderer, context = {}) {
  try {
    const prepared = await prepareFreeTestPdfDocument(input, options, pdfRenderer, context);
    context.budget?.assertActive();
    if (context.signal?.aborted) fail();
    return await storePreparedDraft(prepared, options);
  } catch { fail(); }
}

async function storePreparedDraft(prepared, options) {
  try {
    if (!isPreparedDocument(prepared)) fail();
    const { generationKey, documentSha256, document, rendererVersion } = prepared;
    const directory = privateDirectory(options.privateDirectory);
    const base = path.join(directory, `free-test-${generationKey}`);
    const files = { intent: `${base}.intent.json`, document: `${base}.${prepared.format === 'pdf' ? 'pdf' : 'html'}`, receipt: `${base}.receipt.json` };
    const identity = { schemaVersion: 1, generationKey, documentSha256,
      rendererVersion };
    const intent = Buffer.from(canonicalJson({ ...identity, status: 'generation_intent' }), 'utf8');
    const receipt = Buffer.from(canonicalJson({ ...identity, status: REVIEW_STATE }), 'utf8');
    const existingIntent = readOptional(files.intent, MAX_RECEIPT_BYTES);
    const existingDocument = readOptional(files.document, MAX_DOCUMENT_BYTES);
    const existingReceipt = readOptional(files.receipt, MAX_RECEIPT_BYTES);
    let created = false;
    if (!existingIntent) {
      // Output or a receipt without its immutable intent is not attributable to
      // this operation, even if its bytes happen to match.
      if (existingDocument || existingReceipt) fail();
      created = exclusiveWrite(files.intent, intent);
      if (created) {
        exactBytes(readOptional(files.intent, MAX_RECEIPT_BYTES), intent);
        if (!exclusiveWrite(files.document, document)) fail();
      }
    }
    exactBytes(readOptional(files.intent, MAX_RECEIPT_BYTES), intent);
    exactBytes(readOptional(files.document, MAX_DOCUMENT_BYTES), document);
    // A complete matching document may recover only its missing receipt. The
    // original document is never rewritten and an inconsistent receipt blocks.
    if (existingReceipt) exactBytes(existingReceipt, receipt);
    else exclusiveWrite(files.receipt, receipt);
    exactBytes(readOptional(files.receipt, MAX_RECEIPT_BYTES), receipt);
    exactBytes(readOptional(files.document, MAX_DOCUMENT_BYTES), document);
    return Object.freeze({
      status: created ? 'draft_created_not_for_delivery' : 'existing_draft_verified_not_for_delivery',
      generationKey, documentSha256, receiptSha256: hash(receipt),
    });
  } catch { fail(); }
}

/** Compose the existing Analytics checkpoint wakeup with the local draft path.
 * readReconciledInput is a trusted application adapter, not a JSON payload: it
 * independently reads all required scopes and returns null while incomplete.
 * The event itself supplies neither report values nor a readiness assertion.
 * This adapter is deliberately not installed or scheduled by the module.
 */
function createReconciledDraftTrigger({ readReconciledInput, privateDirectory: directory,
  synthetic = false, now = Date.now } = {}) {
  if (typeof readReconciledInput !== 'function' || typeof now !== 'function'
    || typeof synthetic !== 'boolean') fail();
  return async function onReconciledScope(event) {
    try {
      const scopeKeys = ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
        'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'SOURCE_REVISION'];
      const instant = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString() === value;
      if (!event || Object.keys(event).sort().join(',') !== 'reconciledAt,recordType,scope,sourceModifiedAt'
        || !event.scope || Object.keys(event.scope).sort().join(',') !== scopeKeys.slice().sort().join(',')
        || !/^[a-f0-9]{64}$/.test(event.scope.CLIENT_KEY) || !/^[a-f0-9]{64}$/.test(event.scope.DEPLOYMENT_KEY)
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.scope.CONFIGURATION_VERSION)
        || !/^[a-f0-9]{40}$/.test(event.scope.SOURCE_REVISION)
        || !['deployment', 'call', 'final_test_result'].includes(event.recordType)
        || event.scope.ENVIRONMENT !== 'development' || event.scope.ENGAGEMENT_TYPE !== 'free_test'
        || !instant(event.sourceModifiedAt) || !instant(event.reconciledAt)
        || Date.parse(event.sourceModifiedAt) > Date.parse(event.reconciledAt)
        || Date.parse(event.reconciledAt) > now()) fail();
      const prepared = await readReconciledInput(event);
      if (prepared === null) return Object.freeze({ status: 'awaiting_reconciled_evidence' });
      if (!prepared || Object.keys(prepared).some((key) =>
        !['input', 'callDetails', 'opportunityReview'].includes(key))
        || !scopeKeys.every((key) => prepared.input?.deployment?.[key] === event.scope[key])) fail();
      const readback = prepared.input.evidence?.scopes?.[0]?.analytics_readback?.record_types?.[event.recordType];
      if (!readback || !Number.isFinite(Date.parse(readback.latest_source_modified_at))
        || Date.parse(readback.latest_source_modified_at) < Date.parse(event.sourceModifiedAt)) fail();
      return await prepareFreeTestDraft(prepared.input, { privateDirectory: directory, now: now(), synthetic,
        callDetails: prepared.callDetails,
        ...(Object.hasOwn(prepared, 'opportunityReview') ? { opportunityReview: prepared.opportunityReview } : {}),
      });
    } catch { fail(); }
  };
}

/** Bind the existing completed-test scan to validated private draft preparation.
 *
 * Construction requires trusted application dependencies; no request, Job
 * parameter or environment switch can install this callback. The deployed
 * handler leaves its factory null. The provider's complete-scope reader and
 * approved durable storage remain separate live-integration requirements.
 *
 * The optional review reader belongs to the existing results-review step. A
 * missing review prepares an explicitly unvalued draft; it never invents job
 * groups. Re-read canonical evidence after that asynchronous lookup so a source
 * correction during review retrieval cannot produce a stale document.
 */
function createTerminalDraftReconciler({ runtimeStore, runtimeConfig, analyticsStore,
  readCompleteScope, readOpportunityReview = null, privateDirectory: directory,
  synthetic = false, now = Date.now } = {}) {
  if ((readOpportunityReview !== null && typeof readOpportunityReview !== 'function')
    || typeof synthetic !== 'boolean' || typeof now !== 'function') fail();
  const readReconciledInput = createReconciledFreeTestInputReader({
    runtimeStore, runtimeConfig, analyticsStore, readCompleteScope, now,
  });
  return async function onTerminalReportReconciled(scope, options = {}) {
    try {
      if (!scope || Object.keys(scope).sort().join(',') !== 'clientId,deploymentId'
        || !options || typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some((key) => key !== 'signal')
        || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) fail();
      const identity = Object.freeze({ clientId: scope.clientId, deploymentId: scope.deploymentId });
      const signal = options.signal;
      const assertActive = () => { if (signal?.aborted) fail(); };
      assertActive();
      let prepared = await readReconciledInput(identity, { signal });
      assertActive();
      if (prepared === null) return Object.freeze({ status: 'awaiting_reconciled_evidence' });
      let opportunityReview = null;
      if (readOpportunityReview) {
        opportunityReview = await readOpportunityReview(identity, Object.freeze({ signal }));
        assertActive();
        if (opportunityReview === undefined) fail();
        // Copy before another await: a mutable adapter view cannot change the
        // grouping or amounts while the current source is being reconciled.
        opportunityReview = structuredClone(opportunityReview);
        prepared = await readReconciledInput(identity, { signal });
        assertActive();
        if (prepared === null) return Object.freeze({ status: 'awaiting_reconciled_evidence' });
      }
      // The file writer below performs its validation and exclusive writes
      // synchronously. A timed-out scan cannot resume into a late file write.
      assertActive();
      return await prepareFreeTestDraft(prepared.input, { privateDirectory: directory,
        synthetic, now: now(), callDetails: prepared.callDetails, opportunityReview });
    } catch { fail(); }
  };
}

const isPreparedDocument = value => preparedDocuments.has(value);
module.exports = { prepareFreeTestDocument, prepareFreeTestDraft, prepareFreeTestPdfDocument,
  isArchiveDocument,
  prepareFreeTestPdfDraft, pdfDocumentIdentity, preparePdfFromSource, preparePublishedSummary, prepareTelnyxPacketPdfs, createReconciledDraftTrigger,
  createTerminalDraftReconciler, MAX_DOCUMENT_BYTES, REVIEW_STATE,
  isPreparedFreeTestDocument: (value) => preparedDocuments.has(value) };
