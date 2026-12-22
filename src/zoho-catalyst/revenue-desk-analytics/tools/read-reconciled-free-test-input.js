'use strict';

const { isDeepStrictEqual } = require('node:util');
const { canonicalJson, checkpointKey, compareWatermark, makeBatchKey, minimizeFact,
  parseOutboxRow, sha256 } = require('../functions/analytics_sync/lib/facts');
const { REPORT_SOURCE_PAGE_SIZE } = require('../functions/analytics_sync/lib/catalyst-store');
const { isReportAttemptBudget } = require('../functions/analytics_sync/lib/report-attempt-budget');
const { checkpointState, checkpointVerificationPatch } = require('../functions/analytics_sync/lib/report-checkpoint-verification');
const { queryClientCallDetails, queryClientReport, telnyxCheckpointProjection, telnyxDraftSnapshot } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/reporting');
const { createRuntimeService, loadDeployment } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/runtime-service');
const { deploymentFact, finalTestResultFact } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { buildCrmReportSummary, reportSummaryIdentity, REPORT_SUMMARY_ACTION } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/crm-report-outbox');
const { buildFreeTestReport, factRowsetDigest, readbackRowsetDigest } = require('./build-free-test-report');
const { buildPrivateCallLedger } = require('./build-private-call-ledger');
const { reportVerificationDigest } = require('./reattest-report-checkpoints');
const { scopeInventoryDigest } = require('./evaluate-dashboard-pre-render-gate');

const TYPES = Object.freeze(['deployment', 'call', 'final_test_result']);
const SCOPE_KEYS = Object.freeze(['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
  'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'SOURCE_REVISION']);
const MAX_SOURCE_ROWS = TYPES.length * (REPORT_SOURCE_PAGE_SIZE - 1);
const terminalReconciled = (row) => row && ((row.TEST_STATUS === 'Completed'
  && row.REPORT_RECONCILIATION_STATUS === 'Completed') || (row.TEST_STATUS === 'Stopped'
  && row.REPORT_RECONCILIATION_STATUS === 'NotRequired'));

function fail() {
  const error = new Error('DRAFT_RECONCILIATION_REQUIRED');
  error.code = 'DRAFT_RECONCILIATION_REQUIRED';
  throw error;
}

const requireCondition = (condition) => { if (!condition) fail(); };
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const canonicalTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

function integer(value) {
  const parsed = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  requireCondition(Number.isSafeInteger(parsed) && parsed >= 0);
  return parsed;
}

function sourceSnapshot(rows, scope) {
  requireCondition(Array.isArray(rows) && rows.length <= MAX_SOURCE_ROWS);
  const parsed = rows.map((row) => parseOutboxRow(structuredClone(row), scope.ENVIRONMENT));
  const latest = new Map();
  const identities = new Set();
  for (const row of parsed) {
    requireCondition(TYPES.includes(row.RECORD_TYPE)
      && integer(row.ROW_SCHEMA_VERSION) === 2
      && ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION', 'ENGAGEMENT_TYPE', 'ENVIRONMENT']
        .every((key) => row[key] === scope[key]));
    const versionKey = `${row.RECORD_TYPE}:${row.RECORD_KEY}:${row.SOURCE_MODIFIED_AT}`;
    requireCondition(!identities.has(versionKey));
    identities.add(versionKey);
    const key = `${row.RECORD_TYPE}:${row.RECORD_KEY}`;
    if (!latest.has(key) || latest.get(key).SOURCE_MODIFIED_AT < row.SOURCE_MODIFIED_AT) latest.set(key, row);
  }
  const current = [...latest.values()].sort((a, b) => a.OUTBOX_KEY.localeCompare(b.OUTBOX_KEY));
  requireCondition(TYPES.every((type) => parsed.filter((row) => row.RECORD_TYPE === type).length < REPORT_SOURCE_PAGE_SIZE));
  requireCondition(current.every((row) => row.SOURCE_REVISION === scope.SOURCE_REVISION));
  // Include older pending versions: the latest-looking facts cannot waive an
  // unresolved source write or import in this test's report partition.
  return { rows: current, settled: parsed.every((row) => row.SYNC_STATUS === 'Succeeded'),
    fingerprint: parsed.map((row) => canonicalJson(row)).sort().join('\n') };
}

// Pre-final Telnyx reconciliation reads the same complete outbox history as
// the draft gate. No provider response, supplied row list or current-looking
// revision can waive a failed or uncertain earlier import.
function createTelnyxSettledSourceReader(options) {
  return telnyxSourceReader(options, false);
}

function createTelnyxFinalSourceReader(options) {
  return telnyxSourceReader(options, true);
}

function verifySettledBatches(rows, observedAt) {
  // The sync service never combines deployments, record types or metric days
  // in a batch. The complete report partition must contain every member.
  const batches = new Map();
  for (const row of rows) {
    requireCondition(typeof row.BATCH_KEY === 'string' && /^[a-f0-9]{64}$/.test(row.BATCH_KEY)
      && integer(row.ATTEMPT_COUNT) > 0);
    if (!batches.has(row.BATCH_KEY)) batches.set(row.BATCH_KEY, []);
    batches.get(row.BATCH_KEY).push(row);
  }
  for (const [key, batch] of batches) {
    const first = batch[0];
    const watermark = [...batch].sort(compareWatermark).at(-1).SOURCE_MODIFIED_AT;
    // The submitting transition increments ATTEMPT_COUNT after key creation.
    const original = batch.map(row => ({ ...row, ATTEMPT_COUNT: integer(row.ATTEMPT_COUNT) - 1 }));
    requireCondition(key === makeBatchKey(original)
      && new Set(batch.map(row => row.RECORD_KEY)).size === batch.length
      && [first.PROVIDER_JOB_ID, first.READBACK_JOB_ID].every(id => typeof id === 'string' && /^\d{3,30}$/.test(id))
      && canonicalTime(first.SUBMITTED_AT) && canonicalTime(first.RECONCILED_AT)
      && watermark <= first.SUBMITTED_AT && first.SUBMITTED_AT <= first.RECONCILED_AT);
    for (const row of batch) {
      requireCondition(row.RECORD_TYPE === first.RECORD_TYPE && row.METRIC_VERSION === first.METRIC_VERSION
        && row.SOURCE_DATE_UTC === first.SOURCE_DATE_UTC
        && row.PROVIDER_JOB_ID === first.PROVIDER_JOB_ID && row.READBACK_JOB_ID === first.READBACK_JOB_ID
        && integer(row.EXPECTED_ROW_COUNT) === batch.length && integer(row.ACCEPTED_ROW_COUNT) === batch.length
        && integer(row.READBACK_ROW_COUNT) === batch.length && integer(row.REJECTED_ROW_COUNT) === 0
        && row.READBACK_WATERMARK === watermark && row.RECONCILED_AT === first.RECONCILED_AT
        && row.LAST_ATTEMPT_AT === first.SUBMITTED_AT && row.SUBMITTED_AT === first.SUBMITTED_AT
        && canonicalTime(row.CREATED_AT) && canonicalTime(row.UPDATED_AT)
        && row.CREATED_AT <= row.SUBMITTED_AT && row.RECONCILED_AT <= row.UPDATED_AT
        && row.NEXT_ATTEMPT_AT === row.UPDATED_AT
        && Date.parse(row.UPDATED_AT) <= observedAt);
    }
  }
}

function telnyxSourceReader({ analyticsStore, now = Date.now } = {}, withFinal) {
  requireCondition(typeof analyticsStore?.listReportRows === 'function' && typeof now === 'function');
  return async function readSettledSources(scope, { signal } = {}) {
    requireCondition(exactKeys(scope, SCOPE_KEYS) && scope.ENVIRONMENT === 'development'
      && scope.ENGAGEMENT_TYPE === 'free_test' && signal instanceof AbortSignal && !signal.aborted);
    const rows = structuredClone(await analyticsStore.listReportRows(scope, { signal }));
    const snapshot = sourceSnapshot(rows, scope);
    const finals = rows.filter(row => row.RECORD_TYPE === 'final_test_result');
    const observedAt = now();
    requireCondition(!signal.aborted && Number.isSafeInteger(observedAt) && snapshot.settled
      && snapshot.rows.filter(row => row.RECORD_TYPE === 'deployment').length === 1
      && finals.length === (withFinal ? 1 : 0)
      && rows.every(row => row.SOURCE_REVISION === scope.SOURCE_REVISION
        && row.PROVIDER_STATE === 'Succeeded' && row.LAST_ERROR_CODE === null));
    verifySettledBatches(rows, observedAt);
    // Reproduce the pre-import approval over every original version. Track
    // the one additional final separately so a superseded final cannot hide.
    const baseRows = rows.filter(row => row.RECORD_TYPE !== 'final_test_result');
    const base = withFinal ? sourceSnapshot(baseRows, scope) : snapshot;
    // RECONCILED_AT marks readback while the checkpoint can still be pending.
    // The Succeeded update is the first time final and CRM work can follow.
    const baseSettledAt = Math.max(...baseRows.map(row => Date.parse(row.UPDATED_AT)));
    if (withFinal) requireCondition(Date.parse(finals[0].CREATED_AT) >= baseSettledAt
      && finals[0].CREATED_AT >= finals[0].SOURCE_MODIFIED_AT);
    return Object.freeze({ scope, observedAt, historyDigest: sha256(base.fingerprint),
      latest: Object.freeze(base.rows.map(row => Object.freeze([row.OUTBOX_KEY, row.PAYLOAD_HASH]))),
      ...(withFinal ? { fullHistoryDigest: sha256(snapshot.fingerprint), baseSettledAt,
        final: Object.freeze([finals[0].OUTBOX_KEY, finals[0].PAYLOAD_HASH]) } : {}) });
  };
}

// Private host adapter. Only the fixed Deal identity and the pinned binding
// reach the independent readers. Never pass expected report values to CRM.
function createTelnyxCrmProjectionReader({ readDeal, readReportGuard, accountId, reportMutableStageValue,
  testCompletedStatusValue, now = Date.now } = {}) {
  const { PROTECTED_FIELDS, reportSummaryPatch, reportCrmPatchMatches, parseReportSummary } =
    require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/report-summary');
  requireCondition(typeof readDeal === 'function' && typeof readReportGuard === 'function' && readDeal !== readReportGuard
    && typeof accountId === 'string' && /^[1-9][0-9]{7,29}$/.test(accountId)
    && [reportMutableStageValue, testCompletedStatusValue].every(value => typeof value === 'string' && value.trim())
    && typeof now === 'function');
  return async function readCrmProjection(candidate, { signal } = {}) {
    const summary = parseReportSummary(candidate);
    requireCondition(signal instanceof AbortSignal && !signal.aborted && summary.schemaVersion === 3);
    const { dealId, deploymentId, configurationVersion } = summary;
    const binding = Object.freeze({ dealId, accountId, deploymentId, configurationVersion });
    const requested = now();
    const result = structuredClone(await readDeal(dealId, { signal }));
    const patch = reportSummaryPatch({ testCompletedStatusValue }, summary);
    const rolledBack = summary.testStatus === 'Rolled Back';
    const deal = result?.deal;
    requireCondition(!signal.aborted && exactKeys(result, ['deal', 'bindingVerified', 'observedAt'])
      && result.bindingVerified === true && Number.isSafeInteger(result.observedAt)
      && result.observedAt >= requested && result.observedAt <= now()
      && exactKeys(deal, ['id', 'Account_Name', 'Deployment_Record_ID', 'Configuration_Version', 'Stage',
        ...PROTECTED_FIELDS, ...Object.keys(patch), ...(rolledBack ? ['Rollback_Completed_At'] : [])])
      && deal.id === dealId && exactKeys(deal.Account_Name, ['id']) && deal.Account_Name.id === accountId
      && deal.Deployment_Record_ID === deploymentId && deal.Configuration_Version === configurationVersion
      && deal.Stage === (rolledBack ? 'Closed Lost' : reportMutableStageValue)
      && (!rolledBack || (typeof deal.Rollback_Completed_At === 'string'
        && Date.parse(deal.Rollback_Completed_At) === Date.parse(summary.testEndAt)))
      && PROTECTED_FIELDS.every(field => deal[field] === null) && reportCrmPatchMatches(deal, patch));
    const guard = await readReportGuard(binding, { signal });
    requireCondition(!signal.aborted && exactKeys(guard, ['schemaVersion', ...Object.keys(binding),
      'confirmedOperationKey', 'inflightOperationKey']) && guard.schemaVersion === 1 && guard.inflightOperationKey === null
      && typeof guard.confirmedOperationKey === 'string' && /^[a-f0-9]{64}$/.test(guard.confirmedOperationKey)
      && Object.keys(binding).every(key => guard[key] === binding[key]));
    return Object.freeze({ observedAt: result.observedAt, operationKey: guard.confirmedOperationKey,
      summaryDigest: sha256(canonicalJson(summary)), projectionDigest: sha256(canonicalJson(deal)) });
  };
}

function checkpointProjection(row, scope, type) {
  if (row === null) return null;
  requireCondition(row && integer(row.ROW_SCHEMA_VERSION) === 2 && row.RECORD_TYPE === type
    && row.CHECKPOINT_KEY === checkpointKey({ ...scope, RECORD_TYPE: type })
    && ['ENVIRONMENT', 'CLIENT_KEY', 'DEPLOYMENT_KEY', 'SOURCE_REVISION'].every((key) => row[key] === scope[key]));
  return { status: row.STATUS, last_error_code: row.LAST_ERROR_CODE,
    last_rejected_row_count: integer(row.LAST_REJECTED_ROW_COUNT),
    last_source_modified_at: row.LAST_SOURCE_MODIFIED_AT, provider_watermark: row.PROVIDER_WATERMARK,
    last_reconciled_at: row.LAST_RECONCILED_AT, stale_after_at: row.STALE_AFTER_AT,
    source_revision: row.SOURCE_REVISION };
}

function summarizeRows(scope, type, rows, facts) {
  return { row_count: rows.length,
    duplicate_record_key_count: rows.length - new Set(rows.map((row) => row.RECORD_KEY)).size,
    payload_hash_mismatch_count: 0, source_revision: scope.SOURCE_REVISION,
    rowset_digest: readbackRowsetDigest(type, rows),
    ...(rows.length ? { latest_source_modified_at: rows.map((row) => row.SOURCE_MODIFIED_AT).sort().at(-1) }
      : { empty_source_verified: facts[type].length === 0 }) };
}

function summarizeTypes(facts, readbacks, observations) {
  return Object.fromEntries(TYPES.map((type) => {
    const last = [...facts[type]].sort((left, right) => left.SOURCE_MODIFIED_AT.localeCompare(right.SOURCE_MODIFIED_AT)
      || left.RECORD_KEY.localeCompare(right.RECORD_KEY)).at(-1);
    return [type, { factDigest: factRowsetDigest(type, facts[type]),
      readbackDigest: readbacks[type].rowset_digest, rowCount: facts[type].length,
      lastSourceModifiedAt: last?.SOURCE_MODIFIED_AT ?? null, lastRecordKey: last?.RECORD_KEY ?? null,
      observedAt: observations[type] }];
  }));
}

function reportInput(scope, facts, checkpoints, readbacks, finishedAt) {
  const evaluatedAt = new Date(finishedAt).toISOString();
  if (!facts.call.length) readbacks.call.verified_at = evaluatedAt;
  const evidenceScope = { ENVIRONMENT: scope.ENVIRONMENT, ENGAGEMENT_TYPE: scope.ENGAGEMENT_TYPE,
    CLIENT_KEY: scope.CLIENT_KEY, DEPLOYMENT_KEY: scope.DEPLOYMENT_KEY, unresolved_v2_outbox_rows: 0,
    source_call_count: facts.call.length, checkpoints,
    analytics_readback: { binding_verified: true, partition_isolation_verified: true, record_types: readbacks } };
  const digest = scopeInventoryDigest([evidenceScope]);
  return { deployment: facts.deployment[0], calls: facts.call, finalResult: facts.final_test_result[0],
    evidence: { schema_version: 1, evaluated_at: evaluatedAt, approved_source_revision: scope.SOURCE_REVISION,
      scope_inventory: { expected_scope_count: 1, catalyst_scope_digest: digest, analytics_scope_digest: digest },
      scopes: [evidenceScope] },
    approval: { schema_version: 1, approved_source_revision: scope.SOURCE_REVISION,
      approved_scope_inventory_digest: digest } };
}

// Rebuild the exact operation from counted calls and their source versions.
// The deployment status can survive a lost or superseded CRM confirmation.
// Never queue a replacement or ask the dispatcher to retry from a report read.
async function completedCrmConfirmation(store, config, deployment, report, at) {
  const summary = buildCrmReportSummary(config, deployment, report);
  const identity = reportSummaryIdentity(config, summary);
  const op = await store.unique(config.tables.OPERATION_TABLE, 'OPERATION_KEY', identity.operationKey);
  requireCondition(op?.OPERATION_KEY === identity.operationKey
    && op.OPERATION_FINGERPRINT === identity.operationFingerprint
    && op.ACTION === REPORT_SUMMARY_ACTION && op.CRM_DEAL_ID === summary.dealId
    && op.SOURCE_ENVIRONMENT === config.environment && op.SOURCE_REVISION === config.sourceRevision
    && op.OPERATION_PAYLOAD_JSON === JSON.stringify(summary)
    && op.STATUS === 'completed' && op.LAST_OUTCOME === 'report_summary_readback_confirmed'
    && /^[1-9][0-9]*$/.test(String(op.ROWID)) && integer(op.OPERATION_VERSION) >= 3
    && canonicalTime(op.CREATED_AT) && canonicalTime(op.UPDATED_AT)
    && op.CREATED_AT <= op.UPDATED_AT && Date.parse(op.UPDATED_AT) <= at);
  return sha256(canonicalJson({ key: op.OPERATION_KEY, row: op.ROWID, version: op.OPERATION_VERSION,
    createdAt: op.CREATED_AT, updatedAt: op.UPDATED_AT }));
}

/** Assemble the existing report gate from canonical and independently read-back
 * records. This trusted application boundary accepts no caller-supplied report
 * facts, completeness assertion, approval packet, or serialized private ledger.
 *
 * readCompleteScope is the sole provider-contract boundary. It must independently
 * verify the fixed Analytics target and a complete partition (including zero
 * calls and unexpected rows), not export only the requested source record keys.
 * The current provider client's IN-key batch readback is not that contract.
 * No live complete-scope reader or storage destination is installed here.
 */
function createReconciledFreeTestInputReader({ runtimeStore, runtimeConfig, analyticsStore,
  readCompleteScope, reattestCheckpoints = null, now = Date.now } = {}) {
  requireCondition(runtimeStore && typeof runtimeStore.query === 'function' && typeof runtimeStore.unique === 'function'
    && typeof runtimeStore.queryBounded === 'function'
    && runtimeConfig?.environment === 'development' && /^[a-f0-9]{40}$/.test(runtimeConfig.sourceRevision)
    && typeof analyticsStore?.listReportRows === 'function'
    && typeof analyticsStore?.getReportCheckpoint === 'function'
    && typeof readCompleteScope === 'function' && typeof now === 'function'
    && (reattestCheckpoints === null || typeof reattestCheckpoints === 'function'));
  return async function readReconciledFreeTestInput({ clientId, deploymentId } = {}, options = {}) {
    try {
      requireCondition(options && typeof options === 'object' && !Array.isArray(options)
        && Object.keys(options).every((key) => key === 'signal' || key === 'budget')
        && (options.signal === undefined || options.signal instanceof AbortSignal)
        && (options.budget === undefined || (isReportAttemptBudget(options.budget)
          && (options.signal === undefined || options.signal === options.budget.signal))));
      const budget = options.budget;
      const signal = budget?.signal || options.signal;
      const assertActive = () => { budget?.assertActive(); requireCondition(!signal?.aborted); };
      // Canonical helpers perform several sequential reads. Guard each of their
      // three read primitives so a pending read cannot resume into fresh SDK
      // requests after the worker deadline. Retain the real store as receiver.
      async function canonicalRead(method, args) {
        assertActive();
        budget?.consume('source_read');
        const result = await runtimeStore[method](...args);
        assertActive();
        return result;
      }
      const canonicalStore = Object.freeze({
        unique: (...args) => canonicalRead('unique', args),
        query: (...args) => canonicalRead('query', args),
        queryBounded: (...args) => canonicalRead('queryBounded', args),
        uniqueOutboxProviderIdentity: (...args) => canonicalRead('uniqueOutboxProviderIdentity', args),
      });
      const readOptions = Object.freeze({ signal, ...(budget ? { budget } : {}) });
      assertActive();
      requireCondition([clientId, deploymentId].every((value) => typeof value === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value)));
      const at = now();
      requireCondition(Number.isSafeInteger(at));
      const terminal = structuredClone(await canonicalStore.unique(runtimeConfig.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', deploymentId));
      assertActive();
      requireCondition(terminal?.CLIENT_ID === clientId && terminalReconciled(terminal));
      const details = await queryClientCallDetails(canonicalStore, runtimeConfig, clientId, deploymentId, at);
      assertActive();
      const scope = Object.freeze({ CLIENT_KEY: details.clientKey, DEPLOYMENT_KEY: details.deploymentKey,
        CONFIGURATION_VERSION: details.configurationVersionId, ENGAGEMENT_TYPE: 'free_test',
        ENVIRONMENT: 'development', SOURCE_REVISION: runtimeConfig.sourceRevision });
      const before = sourceSnapshot(await analyticsStore.listReportRows(scope, readOptions), scope);
      assertActive();
      if (!before.settled) return null;
      const facts = Object.fromEntries(TYPES.map((type) => [type,
        before.rows.filter((row) => row.RECORD_TYPE === type).map((row) => row.fact)]));
      if (!facts.deployment.length || !facts.final_test_result.length) return null;
      requireCondition(facts.deployment.length === 1 && facts.final_test_result.length === 1);
      let confirmation;
      async function assertCanonicalFacts(row, atMs) {
        assertActive();
        // Stopped rows intentionally keep NotRequired. Their manual closeout
        // must independently prove the signed rollback, complete settlement and
        // exact CRM/final-outbox readback on every fresh source pass.
        const deployment = row.TEST_STATUS === 'Stopped'
          ? await createRuntimeService({ store: canonicalStore, config: runtimeConfig, mailAdapter: {}, now })
            .assertStoppedReportReady(deploymentId)
          : await loadDeployment(canonicalStore, row, runtimeConfig);
        assertActive();
        const report = await queryClientReport(canonicalStore, runtimeConfig, clientId, deploymentId, atMs);
        assertActive();
        requireCondition(deployment.configurationVersionId === scope.CONFIGURATION_VERSION
          && deployment.engagementType === scope.ENGAGEMENT_TYPE && deployment.environment === scope.ENVIRONMENT
          && row.SOURCE_REVISION === scope.SOURCE_REVISION
          && canonicalTime(row.UPDATED_AT)
          && facts.deployment[0].SOURCE_MODIFIED_AT <= row.UPDATED_AT);
        // UPDATED_AT also advances for the existing reconciliation scan cursor.
        // Preserve the attested deployment-fact watermark, but compare every
        // actual deployment/configuration field against today's canonical row.
        const canonicalDeployment = deploymentFact(runtimeConfig, deployment,
          { ...row, UPDATED_AT: facts.deployment[0].SOURCE_MODIFIED_AT });
        const canonicalFinal = finalTestResultFact(runtimeConfig, deployment, row, report);
        requireCondition(canonicalJson(minimizeFact('deployment', canonicalDeployment)) === canonicalJson(facts.deployment[0])
          && canonicalJson(minimizeFact('final_test_result', canonicalFinal)) === canonicalJson(facts.final_test_result[0]));
        if (row.TEST_STATUS === 'Completed') {
          const current = await completedCrmConfirmation(canonicalStore, runtimeConfig, deployment, report, at);
          requireCondition(confirmation === undefined || confirmation === current);
          confirmation = current;
        }
      }
      await assertCanonicalFacts(terminal, at);
      const checkpoints = {};
      const checkpointRows = {};
      const readbacks = {};
      const observations = {};
      for (const type of TYPES) {
        assertActive();
        const checkpoint = structuredClone(await analyticsStore.getReportCheckpoint(scope, type, readOptions));
        assertActive();
        if (checkpoint === null && facts[type].length) return null;
        checkpoints[type] = checkpointProjection(checkpoint, scope, type);
        checkpointRows[type] = checkpoint;
        // Propagate the worker deadline to provider reads, not just the eventual
        // document write. Cancellation must stop later partition requests too.
        const readback = structuredClone(await readCompleteScope(scope, type, readOptions));
        assertActive();
        if (readback === null) return null;
        requireCondition(exactKeys(readback, ['scope', 'recordType', 'rows', 'complete', 'bindingVerified', 'observedAt'])
          && exactKeys(readback.scope, SCOPE_KEYS) && SCOPE_KEYS.every((key) => readback.scope[key] === scope[key])
          && readback.recordType === type && readback.complete === true && readback.bindingVerified === true
          && canonicalTime(readback.observedAt) && Date.parse(readback.observedAt) >= at
          && Date.parse(readback.observedAt) <= now()
          && Array.isArray(readback.rows) && readback.rows.length <= MAX_SOURCE_ROWS);
        const rows = readback.rows;
        observations[type] = readback.observedAt;
        // Recheck the full minimized values against Catalyst before reducing
        // them to the existing private rowset receipt. Never trust an adapter
        // that returns only writer-supplied labels or a self-consistent edit.
        const expected = new Map(facts[type].map((fact) => [fact.RECORD_KEY,
          canonicalJson({ ...fact, PAYLOAD_HASH: sha256(canonicalJson(fact)) })]));
        requireCondition(rows.length === expected.size && rows.every((row) =>
          canonicalJson(row) === expected.get(row.RECORD_KEY)));
        readbacks[type] = summarizeRows(scope, type, rows, facts);
      }
      // Provider reads may span several awaits. Reject a moving source cohort,
      // including canonical text edits that leave aggregate counts unchanged.
      const after = sourceSnapshot(await analyticsStore.listReportRows(scope, readOptions), scope);
      assertActive();
      requireCondition(after.settled && before.fingerprint === after.fingerprint);
      for (const type of TYPES) {
        assertActive();
        const observed = await analyticsStore.getReportCheckpoint(scope, type, readOptions);
        requireCondition(checkpointRows[type] === null ? observed === null
          : observed && checkpointState(observed) === checkpointState(checkpointRows[type]));
        assertActive();
      }
      let finishedAt = now();
      requireCondition(Number.isSafeInteger(finishedAt) && finishedAt >= at && finishedAt - at <= 300_000);
      let freshDetails = await queryClientCallDetails(canonicalStore, runtimeConfig, clientId, deploymentId, finishedAt);
      assertActive();
      requireCondition(JSON.stringify({ ...details, capturedAt: null })
        === JSON.stringify({ ...freshDetails, capturedAt: null }));
      const terminalAfter = structuredClone(await canonicalStore.unique(runtimeConfig.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', deploymentId));
      assertActive();
      requireCondition(terminalReconciled(terminalAfter)
        && terminalAfter.REPORT_RECONCILIATION_STATUS === terminal.REPORT_RECONCILIATION_STATUS
        && terminalAfter.TEST_STATUS === terminal.TEST_STATUS && terminalAfter.CLIENT_ID === terminal.CLIENT_ID
        && terminalAfter.REPORT_RECONCILIATION_VERSION === terminal.REPORT_RECONCILIATION_VERSION);
      await assertCanonicalFacts(terminalAfter, finishedAt);
      // Validate actual equality before any possible checkpoint write. No date
      // substitution or relaxed rendering gate is used to authorize verification.
      buildPrivateCallLedger(freshDetails, facts.call, facts.deployment[0], finishedAt);
      const recordTypes = summarizeTypes(facts, readbacks, observations);
      finishedAt = now();
      requireCondition(Number.isSafeInteger(finishedAt) && finishedAt >= at && finishedAt - at <= 300_000);
      const proof = { scope, sourceDigest: sha256(before.fingerprint),
        canonicalDigest: sha256(JSON.stringify({ ...freshDetails, capturedAt: null })),
        recordTypes, checkpoints: structuredClone(checkpointRows), verifiedAt: new Date(finishedAt).toISOString() };
      const verificationDigest = reportVerificationDigest(proof, finishedAt);
      if (TYPES.some((type) => checkpointRows[type] && Date.parse(checkpointRows[type].STALE_AFTER_AT) <= finishedAt)) {
        requireCondition(reattestCheckpoints !== null);
        const result = await reattestCheckpoints(proof, readOptions);
        assertActive();
        requireCondition(exactKeys(result, ['verificationDigest', 'verifiedAt'])
          && result.verificationDigest === verificationDigest && result.verifiedAt === proof.verifiedAt);
        for (const type of TYPES) {
          const observed = structuredClone(await analyticsStore.getReportCheckpoint(scope, type, readOptions));
          assertActive();
          if (checkpointRows[type] === null) requireCondition(observed === null);
          else {
            const patch = checkpointVerificationPatch(scope, type, checkpointRows[type], {
              digest: verificationDigest, verifiedAt: proof.verifiedAt, staleAfterAt: observed?.STALE_AFTER_AT });
            requireCondition(observed && checkpointState(observed) === checkpointState({ ...checkpointRows[type], ...patch }));
          }
          checkpointRows[type] = observed;
          checkpoints[type] = checkpointProjection(observed, scope, type);
        }
        finishedAt = now();
        requireCondition(Number.isSafeInteger(finishedAt) && finishedAt >= at && finishedAt - at <= 300_000);
        const verifiedDetails = await queryClientCallDetails(canonicalStore, runtimeConfig, clientId, deploymentId, finishedAt);
        requireCondition(JSON.stringify({ ...freshDetails, capturedAt: null })
          === JSON.stringify({ ...verifiedDetails, capturedAt: null }));
        freshDetails = verifiedDetails;
        const verifiedTerminal = await canonicalStore.unique(runtimeConfig.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', deploymentId);
        requireCondition(verifiedTerminal?.TEST_STATUS === terminal.TEST_STATUS
          && terminalReconciled(verifiedTerminal)
          && verifiedTerminal.REPORT_RECONCILIATION_STATUS === terminal.REPORT_RECONCILIATION_STATUS
          && verifiedTerminal.CLIENT_ID === terminal.CLIENT_ID
          && verifiedTerminal.REPORT_RECONCILIATION_VERSION === terminal.REPORT_RECONCILIATION_VERSION);
        await assertCanonicalFacts(verifiedTerminal, finishedAt);
        const verifiedSource = sourceSnapshot(await analyticsStore.listReportRows(scope, readOptions), scope);
        assertActive();
        requireCondition(verifiedSource.settled && verifiedSource.fingerprint === before.fingerprint);
        for (const type of TYPES) {
          const observed = await analyticsStore.getReportCheckpoint(scope, type, readOptions);
          assertActive();
          requireCondition(checkpointRows[type] === null ? observed === null
            : observed && checkpointState(observed) === checkpointState(checkpointRows[type]));
        }
      }
      const input = reportInput(scope, facts, checkpoints, readbacks, finishedAt);
      buildFreeTestReport(input, finishedAt, freshDetails);
      return { input, callDetails: freshDetails };
    } catch { fail(); }
  };
}

// The private reader verifies the fixed review source independently. Its
// approved digest pins the exact review JSON (including nested field order)
// to the final CRM, Analytics and signed inventory readback. Never give the
// reader the expected digest, membership list or values to echo back.
function createTelnyxOpportunityReviewReader({ readOpportunityReview, finalReadbackDigest,
  opportunityReviewDigest, now = Date.now } = {}) {
  requireCondition(typeof readOpportunityReview === 'function' && typeof now === 'function'
    && [finalReadbackDigest, opportunityReviewDigest].every(value =>
      typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
  return async function readReview(budget) {
    let abort;
    try {
      requireCondition(isReportAttemptBudget(budget));
      budget.consume('source_read');
      const requested = now();
      requireCondition(Number.isSafeInteger(requested));
      budget.assertActive();
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(new Error('DRAFT_RECONCILIATION_REQUIRED'));
        budget.signal.addEventListener('abort', abort, { once: true });
      });
      const result = structuredClone(await Promise.race([
        Promise.resolve().then(() => {
          budget.assertActive();
          return readOpportunityReview(Object.freeze({ signal: budget.signal }));
        }), cancelled,
      ]));
      budget.assertActive();
      const evidence = result?.review;
      requireCondition(exactKeys(result, ['bindingVerified', 'observedAt', 'finalReadbackDigest', 'review'])
        && result.bindingVerified === true && result.finalReadbackDigest === finalReadbackDigest
        && Number.isSafeInteger(result.observedAt) && result.observedAt >= requested && result.observedAt <= now()
        && canonicalTime(evidence?.review?.reviewedAt)
        && Date.parse(evidence.review.reviewedAt) <= result.observedAt
        && sha256(canonicalJson({ purpose: 'telnyx-opportunity-review-v1', finalReadbackDigest,
          review: evidence })) === opportunityReviewDigest);
      return evidence;
    } catch { fail(); }
    finally { if (abort) budget.signal.removeEventListener('abort', abort); }
  };
}

// A private review is usable only during this synchronous render of this
// exact gateway snapshot. A copied review or a caller-supplied object cannot
// be joined to a genuine Telnyx ledger by calling the renderer directly.
const draftReviews = new WeakMap();
function isTelnyxDraftReview(details, review) {
  return draftReviews.has(details) && draftReviews.get(details) === review;
}

// Only the synchronous rendering window can join this exact verified input
// and review. Neither a copied draft nor HTML can manufacture a packet.
const packetInputs = new WeakMap();
const heldPackets = new WeakMap();
function telnyxPacketContext(input, details, review) {
  const context = packetInputs.get(input);
  return context && context.details === details && context.review === review ? context : null;
}

function takeTelnyxPacketSources(receipt) {
  const packet = heldPackets.get(receipt);
  requireCondition(packet);
  heldPackets.delete(receipt);
  packet.budget.assertActive();
  return packet.sources;
}

function createTelnyxPrivateDraftReader(options) {
  return telnyxReader(options, 'draft');
}

// The first read establishes what an independent owner may review. It must
// never supply its own digest to the document reader or release a cohort.
function createTelnyxFinalInspectionReader(options) {
  requireCondition(exactKeys(options, ['runtimeStore', 'runtimeConfig', 'analyticsStore', 'inventory',
    'crm', 'readCompleteScope', 'finalSourceDigest', 'now']));
  return telnyxReader(options, 'inspect');
}

// Reuse the restored, reconciled pilot cohort. The private review can
// return aggregate outcomes only. It never issues a packet or a document.
function createTelnyxOutcomeReader({ readOutcomes, reviewDigest, readFinancialPermission, ...options } = {}) {
  requireCondition(exactKeys(options, ['runtimeStore', 'runtimeConfig', 'analyticsStore', 'inventory',
    'crm', 'readCompleteScope', 'finalSourceDigest', 'finalReadbackDigest', 'now'])
    && typeof reviewDigest === 'string' && /^[a-f0-9]{64}$/.test(reviewDigest)
    && typeof readOutcomes === 'function'
    && (readFinancialPermission === undefined || typeof readFinancialPermission === 'function'));
  return telnyxReader(options, 'outcomes', null, { readOutcomes, reviewDigest, readFinancialPermission, now: options.now });
}

// Separate, private Development composition. A pair needs signed restoration
// for either kind of closure, even when the older preview did not require it.
function createTelnyxPrivatePacketReader(options) {
  const { pdfRenderer = null, runtimeConfig } = options ?? {};
  if (pdfRenderer !== null) {
    const { isNativePdfRendererForProject } = require('../functions/analytics_sync/lib/native-pdf-renderer');
    requireCondition(Object.isFrozen(runtimeConfig) &&
      isNativePdfRendererForProject(pdfRenderer, runtimeConfig?.projectId));
  }
  return telnyxReader(options, 'packet', pdfRenderer);
}

function telnyxReader({ runtimeStore, runtimeConfig, analyticsStore, inventory, crm,
  readCompleteScope, finalSourceDigest, finalReadbackDigest, readOpportunityReview = null,
  opportunityReviewDigest = null, now = Date.now } = {}, mode, pdfRenderer = null, outcomes = null) {
  const manual = Object.hasOwn(inventory ?? {}, 'manualRestoration');
  const automatic = mode !== 'draft' && !manual;
  const digests = mode === 'inspect' ? [finalSourceDigest] : [finalSourceDigest, finalReadbackDigest];
  requireCondition(exactKeys(inventory, ['binding', 'admissionKey', 'terminalKey',
    'readAdmissionInventory', 'readTerminalInventory', ...(manual ? ['manualRestoration'] : []),
    ...(automatic ? ['automaticRestoration'] : [])])
    && digests.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
    && runtimeConfig?.environment === 'development' && runtimeConfig.mailMode === 'dry_run'
    && typeof analyticsStore?.getReportCheckpoint === 'function' && typeof analyticsStore.listReportRows === 'function'
    && typeof now === 'function');
  const readers = [inventory.readAdmissionInventory, inventory.readTerminalInventory, readCompleteScope,
    crm?.readDeal, crm?.readReportGuard];
  // A manual Stop must survive the last independent observation, including
  // a cold render. A previous observation cannot authorize this attempt.
  let restoration;
  if (manual || automatic) {
    const original = manual ? inventory.manualRestoration : inventory.automaticRestoration;
    requireCondition(exactKeys(original, ['operatorKey', 'observerKey', 'originalRoute', 'readRestoration']));
    restoration = Object.freeze({ ...original });
    requireCondition(![analyticsStore.listReportRows, analyticsStore.getReportCheckpoint,
      runtimeStore?.unique, runtimeStore?.queryBounded].includes(restoration.readRestoration));
    readers.push(restoration.readRestoration);
  }
  const readReview = readOpportunityReview === null && opportunityReviewDigest === null ? null
    : createTelnyxOpportunityReviewReader({ readOpportunityReview, finalReadbackDigest, opportunityReviewDigest, now });
  if (readReview) {
    requireCondition(![analyticsStore.listReportRows, analyticsStore.getReportCheckpoint,
      runtimeStore?.unique, runtimeStore?.queryBounded].includes(readOpportunityReview));
    readers.push(readOpportunityReview);
  }
  if (outcomes) {
    for (const source of [outcomes.readOutcomes, outcomes.readFinancialPermission]) {
      if (!source) continue;
      requireCondition(![analyticsStore.listReportRows, analyticsStore.getReportCheckpoint,
        runtimeStore?.unique, runtimeStore?.queryBounded, runtimeStore?.queryTelnyxReportGroup,
        runtimeStore?.queryTelnyxReportAuthorizationPair].includes(source));
      readers.push(source);
    }
  }
  requireCondition(readers.every(reader => typeof reader === 'function') && new Set(readers).size === readers.length);
  const [admission, terminal, , readDeal, readReportGuard] = readers;
  const pinned = { binding: Object.freeze({ ...inventory.binding }), admissionKey: inventory.admissionKey,
    terminalKey: inventory.terminalKey };
  if (outcomes) requireCondition(pinned.binding.requestKindRequired === true);
  const pair = mode !== 'draft' && manual && pinned.binding.requestKindRequired === true
    && typeof runtimeStore?.queryTelnyxReportAuthorizationPair === 'function'
    ? runtimeStore.queryTelnyxReportAuthorizationPair : null;
  const crmConfig = { ...crm };
  return async function readTelnyxPrivateDraft(options) {
    try {
      requireCondition(exactKeys(options, ['budget']) && isReportAttemptBudget(options.budget));
      const { budget } = options;
      const readOptions = Object.freeze({ budget, signal: budget.signal });
      budget.assertActive();
      const at = now();
      // Pin the review before the complete fresh reconciliation. Nothing
      // asynchronous may amend its membership or values after that fence.
      const opportunityReview = readReview ? await readReview(budget) : null;
      budget.assertActive();
      const checkpoints = {}, originals = {}, readbacks = {}, observations = {};
      // Retain the same attempt budget through the gateway's shorter per-read
      // timeout. A timed-out reader must not continue into more provider reads.
      async function guarded(signal, read) {
        budget.assertActive();
        signal.throwIfAborted();
        signal.addEventListener('abort', budget.close, { once: true });
        try {
          const value = await read();
          budget.assertActive();
          return value;
        } finally { signal.removeEventListener('abort', budget.close); }
      }
      async function source(read) {
        budget.consume('source_read');
        const result = await read();
        budget.assertActive();
        return result;
      }
      // A manual report rechecks the activation on each side of the
      // independent key lookup. Keep the first image for comparison only.
      let firstActivation;
      function observeActivation(row) {
        requireCondition(row?.EVENT_KEY === pinned.binding.activationEventKey && row.EVENT_TYPE === 'activate');
        if (firstActivation === undefined) firstActivation = structuredClone(row);
        else requireCondition(isDeepStrictEqual(firstActivation, row));
      }
      const store = Object.freeze({
        async unique(...args) {
          const row = await source(() => runtimeStore.unique(...args));
          if (pair && args[0] === runtimeConfig.tables.EVENT_RECEIPT_TABLE && args[1] === 'EVENT_KEY'
            && args[2] === pinned.binding.activationEventKey) observeActivation(row);
          return row;
        },
        ...(pair ? {
          async readManualReportAuthorizationPair(deploymentId, decisionKey, activationKey) {
            requireCondition(runtimeStore.queryTelnyxReportAuthorizationPair === pair
              && deploymentId === pinned.binding.deploymentId && activationKey === pinned.binding.activationEventKey);
            const rows = await source(() => pair.call(runtimeStore, deploymentId, decisionKey, activationKey));
            requireCondition(Array.isArray(rows) && rows.length === 2 && rows[0]?.EVENT_KEY === decisionKey
              && rows.every(row => row?.DEPLOYMENT_ID === deploymentId
                && row.CONFIGURATION_VERSION_ID === pinned.binding.configurationVersionId
                && /^[1-9][0-9]{0,29}$/.test(row.ROWID))
              && String(rows[0].ROWID) !== String(rows[1].ROWID));
            observeActivation(rows[1]);
            return rows;
          },
        } : {}),
        queryBounded: (...args) => source(() => runtimeStore.queryBounded(...args)),
        ...(mode !== 'draft' && typeof runtimeStore.queryTelnyxReportGroup === 'function' ? {
          queryTelnyxReportGroup: (...args) => source(() => runtimeStore.queryTelnyxReportGroup(...args)),
        } : {}),
      });
      const signed = reader => (ref, signal) => guarded(signal, () => source(() => reader(ref, budget.signal)));
      const crmRead = reader => (key, { signal }) => guarded(signal, () => source(() =>
        reader(key, { signal: budget.signal })));
      const readCrmProjection = createTelnyxCrmProjectionReader({ ...crmConfig, now,
        readDeal: crmRead(readDeal), readReportGuard: crmRead(readReportGuard) });
      let pass = 0;
      const readSettledSources = createTelnyxFinalSourceReader({ now, analyticsStore: {
        listReportRows: (scope, { signal }) => guarded(signal, async () => {
          const rows = structuredClone(await analyticsStore.listReportRows(scope, readOptions));
          for (const type of TYPES) {
            budget.assertActive();
            const row = structuredClone(await analyticsStore.getReportCheckpoint(scope, type, readOptions));
            const last = rows.filter(item => item.RECORD_TYPE === type).sort(compareWatermark).at(-1);
            requireCondition(last ? row?.LAST_PROVIDER_JOB_ID === last.PROVIDER_JOB_ID
              && integer(row.LAST_ACCEPTED_ROW_COUNT) === integer(last.ACCEPTED_ROW_COUNT)
              && row.LAST_SYNC_AT === last.UPDATED_AT && row.METRIC_VERSION === last.METRIC_VERSION
              : type === 'call' && row === null);
            if (pass === 0) {
              originals[type] = row;
              checkpoints[type] = checkpointProjection(row, scope, type);
            } else requireCondition(originals[type] === null ? row === null
              : row && checkpointState(originals[type]) === checkpointState(row));
          }
          pass++;
          return rows;
        }),
      } });
      const service = createRuntimeService({ config: runtimeConfig, store, now, telnyxTerminal: {
        ...pinned, readAdmissionInventory: signed(admission), readTerminalInventory: signed(terminal),
        ...(manual ? { manualRestoration: { ...restoration, readRestoration: signed(restoration.readRestoration) } } : {}),
        ...(automatic ? { automaticRestoration: { ...restoration, readRestoration: signed(restoration.readRestoration) } } : {}),
        readSettledSources, readCrmProjection, reconcileForFinalSourceDigest: finalSourceDigest,
        readCompleteScope: (scope, type, { signal }) => guarded(signal, async () => {
          const observed = structuredClone(await readCompleteScope(scope, type, readOptions));
          requireCondition(pass === 1 && !Object.hasOwn(observations, type));
          observations[type] = observed;
          return observed;
        }),
      } });
      // The gateway binds restoration to this exact inventory before reading
      // the imported facts, then rechecks the entire closed partition.
      const verified = await service.reconcileFinalSources();
      budget.assertActive();
      const finishedAt = now();
      const { cohort, details, canonicalDigest } = mode === 'inspect'
        ? telnyxCheckpointProjection(verified, finishedAt)
        : telnyxDraftSnapshot(verified, finalReadbackDigest, finishedAt);
      requireCondition(pass === 2 && Number.isSafeInteger(at) && at <= cohort.started && finishedAt - at <= 300_000);
      const facts = { deployment: [cohort.deployment], call: cohort.calls, final_test_result: [cohort.finalResult] };
      const scope = cohort.partition;
      for (const type of TYPES) {
        // The gateway verified this exact independent export against its
        // signed inventory. Reuse it for the renderer's own rowset checks.
        const observed = observations[type];
        readbacks[type] = summarizeRows(scope, type, observed.rows, facts);
        observations[type] = observed.observedAt;
      }
      const verificationDigest = reportVerificationDigest({ scope, sourceDigest: cohort.fullHistoryDigest,
        canonicalDigest: canonicalDigest ?? sha256(JSON.stringify({ ...details, capturedAt: null })),
        recordTypes: summarizeTypes(facts, readbacks, observations), checkpoints: originals,
        verifiedAt: new Date(finishedAt).toISOString() }, finishedAt);
      // An earlier re-attestation covers all populated partitions at once.
      // Never borrow a newer deadline from an unrelated or partial review.
      const populated = Object.values(originals).filter(row => row !== null);
      const reattested = populated.some(row => row.REPORT_VERIFICATION_DIGEST != null);
      for (const row of populated) {
        requireCondition(row.CREATED_AT <= row.LAST_SYNC_AT && row.LAST_SYNC_AT <= row.LAST_RECONCILED_AT
          && row.LAST_RECONCILED_AT === row.UPDATED_AT && Date.parse(row.UPDATED_AT) <= at
          && Date.parse(row.STALE_AFTER_AT) > finishedAt);
        if (reattested) {
          const interval = Date.parse(row.STALE_AFTER_AT) - Date.parse(row.LAST_RECONCILED_AT);
          requireCondition(row.REPORT_VERIFICATION_DIGEST === verificationDigest && integer(row.VERSION) > 0
            && row.LAST_RECONCILED_AT === populated[0].LAST_RECONCILED_AT
            && row.STALE_AFTER_AT === populated[0].STALE_AFTER_AT && interval >= 300_000 && interval <= 86_400_000);
        } else requireCondition(row.LAST_RECONCILED_AT === row.LAST_SYNC_AT);
      }
      if (mode === 'inspect') {
        const { status, connectedCalls, inFlightOvershoot, finalReadbackDigest } = verified;
        requireCondition(status === 'FinalSourcesReconciledReportHeld');
        return Object.freeze({ status, connectedCalls, inFlightOvershoot, finalSourceDigest, finalReadbackDigest });
      }
      const input = reportInput(scope, facts, checkpoints, readbacks, finishedAt);
      if (outcomes) {
        const { reviewCallOutcomes } = require('./opportunity-value');
        const totals = await reviewCallOutcomes({ input, details, budget }, outcomes);
        budget.assertActive();
        return Object.freeze({ status: 'PrivateOutcomesHeld', totals });
      }
      if (opportunityReview) {
        requireCondition(populated.every(row => row.LAST_SYNC_AT <= opportunityReview.review.reviewedAt));
        draftReviews.set(details, opportunityReview);
      }
      try {
        const options = {
          now: finishedAt, synthetic: true, audience: 'client', callDetails: details, opportunityReview,
          documentRevisionAt: Date.parse(opportunityReview?.review.reviewedAt ?? cohort.finalResult.SOURCE_MODIFIED_AT),
        };
        if (mode === 'packet') {
          packetInputs.set(input, Object.freeze({ details, review: opportunityReview, budget, pdfRenderer,
            revisionAt: options.documentRevisionAt, finalReadbackDigest, opportunityReviewDigest }));
          const { prepareFreeTestDocument } = require('./prepare-free-test-draft');
          const prepare = packetRole => prepareFreeTestDocument(input, { now: finishedAt, synthetic: true,
            callDetails: details, opportunityReview, packetRole });
          const summary = prepare('summary'), supporting = prepare('supporting');
          budget.assertActive();
          const sourceGenerationKey = sha256(canonicalJson({ purpose: 'telnyx-private-pair-v1',
            summary: summary.generationKey, supporting: supporting.generationKey }));
          const receipt = Object.freeze({ status: 'PrivatePacketSourcesHeld', sourceGenerationKey });
          heldPackets.set(receipt, { budget, sources: Object.freeze({ summary, supporting,
            revisionAt: options.documentRevisionAt }) });
          return receipt;
        }
        const html = require('./render-free-test-report').renderFreeTestReport(input, options);
        budget.assertActive();
        return Object.freeze({ status: 'PrivateDraftHeld', html });
      } finally { draftReviews.delete(details); packetInputs.delete(input); }
    } catch { fail(); }
  };
}

module.exports = { createReconciledFreeTestInputReader, createTelnyxSettledSourceReader, createTelnyxPrivateDraftReader,
  createTelnyxFinalInspectionReader, createTelnyxOutcomeReader, createTelnyxPrivatePacketReader,
  takeTelnyxPacketSources, telnyxPacketContext,
  createTelnyxFinalSourceReader, createTelnyxCrmProjectionReader, createTelnyxOpportunityReviewReader, isTelnyxDraftReview };
