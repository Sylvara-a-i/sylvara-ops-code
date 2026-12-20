'use strict';

const crypto = require('node:crypto');
const { AnalyticsSyncError, classified, invariant } = require('./errors');
const {
  canonicalJson, checkpointRow, compareWatermark, createOutboxRow, FULL_FACT_VERIFIED, makeBatchKey,
  parseOutboxRow, sha256, targetRow,
} = require('./facts');
const { buildDailyMetricFact } = require('./daily-rollup');
const { SUCCESSOR_OUTBOX_TABLE } = require('./config');
const LEASE_PROOF_COLUMN = 'LEASE_' + 'TOKEN';

function iso(milliseconds) {
  invariant(Number.isSafeInteger(milliseconds) && milliseconds >= 0,
    'TIME_INVALID', 'Analytics sync clock is invalid.');
  return new Date(milliseconds).toISOString();
}

function safeErrorCode(error) {
  return typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : 'ANALYTICS_SYNC_UNKNOWN';
}

function samePartition(left, right) {
  return left.RECORD_TYPE === right.RECORD_TYPE
    && left.CLIENT_KEY === right.CLIENT_KEY
    && left.DEPLOYMENT_KEY === right.DEPLOYMENT_KEY
    && left.CONFIGURATION_VERSION === right.CONFIGURATION_VERSION
    && left.ENGAGEMENT_TYPE === right.ENGAGEMENT_TYPE
    && left.ENVIRONMENT === right.ENVIRONMENT
    && left.METRIC_VERSION === right.METRIC_VERSION
    && left.SOURCE_DATE_UTC === right.SOURCE_DATE_UTC;
}

function providerMatchIdentity(row) {
  return canonicalJson({
    CLIENT_KEY: row.CLIENT_KEY,
    DEPLOYMENT_KEY: row.DEPLOYMENT_KEY,
    ENVIRONMENT: row.ENVIRONMENT,
    RECORD_KEY: row.RECORD_KEY,
  });
}

function contiguousUniqueCandidates(rows, maximum) {
  const selected = [];
  const identities = new Set();
  for (const row of rows) {
    const identity = providerMatchIdentity(row);
    // Corrections deliberately share the provider upsert identity. Stop before
    // the first repeat so provider readback remains one-to-one with this batch.
    if (identities.has(identity)) break;
    identities.add(identity);
    selected.push(row);
    if (selected.length === maximum) break;
  }
  return selected;
}

function hasCheckpointEvidence(row) {
  return row.SYNC_STATUS === 'CheckpointPending' || row.PROVIDER_STATE === 'Reconciled'
    || row.PROVIDER_STATE === FULL_FACT_VERIFIED || row.RECONCILED_AT != null
    || row.READBACK_ROW_COUNT != null || row.READBACK_WATERMARK != null;
}

function hasReadbackAttempt(row) {
  return row.READBACK_JOB_ID != null || row.ACCEPTED_ROW_COUNT != null || row.REJECTED_ROW_COUNT != null
    || ['ReadbackStarting', 'ReadbackSubmitted', 'ReadbackPending'].includes(row.PROVIDER_STATE);
}

// An absent Job ID alone is not evidence that an import was never sent.
// Check the original state before Claim replaces it, then check the durable
// markers again after each write leading up to the provider operation.
function unsubmitted(row, submitting = false) {
  return row.PROVIDER_JOB_ID == null && (submitting ? row.PROVIDER_STATE === 'Submitting' : row.PROVIDER_STATE == null)
    && row.SUBMITTED_AT == null && row.EXPECTED_ROW_COUNT == null && row.POLL_COUNT === 0
    && !hasReadbackAttempt(row) && !hasCheckpointEvidence(row);
}

function eligibleImport(row, nowMs, maxAttempts) {
  if (!unsubmitted(row)) return false;
  if (row.SYNC_STATUS === 'RetryRequired') {
    return row.BATCH_KEY == null && row.ATTEMPT_COUNT > 0 && row.ATTEMPT_COUNT < maxAttempts;
  }
  if (row.ATTEMPT_COUNT !== 0 || row.LAST_ATTEMPT_AT != null) return false;
  if (row.SYNC_STATUS === 'Pending') return row.BATCH_KEY == null;
  return row.SYNC_STATUS === 'Claimed' && row.BATCH_KEY != null && row.CLAIM_COUNT > 0
    && Date.parse(row.LEASE_EXPIRES_AT) <= nowMs;
}

function validJobId(value) {
  return typeof value === 'string' && /^\d{3,30}$/.test(value);
}

function canPollReadback(rows, original) {
  const { PROVIDER_JOB_ID: imported, READBACK_JOB_ID: exported } = original;
  return validJobId(imported) && validJobId(exported) && rows.every((row) =>
    ['Submitted', 'Claimed'].includes(row.SYNC_STATUS)
    && ['ReadbackSubmitted', 'ReadbackPending'].includes(row.PROVIDER_STATE)
    && row.PROVIDER_JOB_ID === imported && row.READBACK_JOB_ID === exported
    && row.EXPECTED_ROW_COUNT === rows.length && row.ACCEPTED_ROW_COUNT === rows.length
    && row.REJECTED_ROW_COUNT === 0);
}

function verifiedCheckpointBatch(rows) {
  const first = rows[0];
  const watermark = [...rows].sort(compareWatermark).at(-1).SOURCE_MODIFIED_AT;
  return validJobId(first.PROVIDER_JOB_ID) && validJobId(first.READBACK_JOB_ID)
    && Number.isFinite(Date.parse(first.RECONCILED_AT))
    && new Date(first.RECONCILED_AT).toISOString() === first.RECONCILED_AT
    && rows.every((row) => row.PROVIDER_STATE === FULL_FACT_VERIFIED
      && row.PROVIDER_JOB_ID === first.PROVIDER_JOB_ID && row.READBACK_JOB_ID === first.READBACK_JOB_ID
      && row.EXPECTED_ROW_COUNT === rows.length && row.ACCEPTED_ROW_COUNT === rows.length
      && row.REJECTED_ROW_COUNT === 0 && row.READBACK_ROW_COUNT === rows.length
      && row.READBACK_WATERMARK === watermark && row.RECONCILED_AT === first.RECONCILED_AT);
}

function contiguousEligibleCandidates(rows, first, maximum, extraCheck) {
  const prefix = [];
  for (const row of rows) {
    const eligible = samePartition(row, first)
      && (row.SYNC_STATUS === 'Pending' || row.SYNC_STATUS === 'RetryRequired')
      && !row.PROVIDER_JOB_ID && !hasReadbackAttempt(row) && !hasCheckpointEvidence(row);
    // Watermark ordering is global within the checkpoint partition. Skipping a
    // different grain here would let later rows repeatedly wait behind it.
    if (!eligible || (extraCheck && !extraCheck(row))) break;
    prefix.push(row);
    if (prefix.length === maximum) break;
  }
  return contiguousUniqueCandidates(prefix, maximum);
}

function readbackIdentity(row) {
  // Compare the stored business values too. A copied PAYLOAD_HASH can
  // survive a partial provider update or a later change to one column.
  return sha256(canonicalJson(row));
}

function createAnalyticsSyncService(options) {
  const {
    store,
    adapter,
    config,
    now = Date.now,
    randomBytes = crypto.randomBytes,
    logger = { info() {}, warn() {}, error() {} },
    onReconciledScope = null,
  } = options;
  const successor = config?.tables?.outbox === SUCCESSOR_OUTBOX_TABLE;
  const currentRevision = row => row.SOURCE_REVISION === config.sourceRevision;
  invariant(store && adapter && config?.environment === 'development' && config.mode === 'active',
    'SERVICE_CONFIGURATION_INVALID', 'Active Analytics service dependencies are invalid.');
  invariant(onReconciledScope === null || typeof onReconciledScope === 'function',
    'SERVICE_CONFIGURATION_INVALID', 'Analytics reconciliation hook is invalid.');

  function result(state, counts = {}) {
    return Object.freeze({
      state,
      examined: counts.examined || 0,
      claimed: counts.claimed || 0,
      submitted: counts.submitted || 0,
      pending: counts.pending || 0,
      reconciled: counts.reconciled || 0,
      retryRequired: counts.retryRequired || 0,
      failed: counts.failed || 0,
      contention: counts.contention || 0,
      dailyMetricsEnsured: counts.dailyMetricsEnsured || 0,
      ...(counts.reportDraftStatus ? { reportDraftStatus: counts.reportDraftStatus } : {}),
    });
  }

  async function transitionAll(rows, patchFor, release = true) {
    const updated = [];
    for (const row of rows) {
      const next = await store.patchClaim(row, patchFor(row), release);
      invariant(next, 'OUTBOX_CONCURRENCY_CONFLICT',
        'Analytics outbox transition lost its fencing claim.', { retryable: true });
      updated.push(parseOutboxRow(next, config.environment));
    }
    return updated;
  }

  function retryDelay(attemptCount) {
    return config.retryDelaysMs[Math.min(Math.max(0, attemptCount - 1),
      config.retryDelaysMs.length - 1)];
  }

  async function quarantine(rows, code, nowMs, state = 'ReconciliationRequired') {
    const nowIso = iso(nowMs);
    return transitionAll(rows, () => ({
      SYNC_STATUS: state,
      PROVIDER_STATE: state,
      LAST_ERROR_CODE: code,
      NEXT_ATTEMPT_AT: nowIso,
      UPDATED_AT: nowIso,
    }));
  }

  async function submitFailure(rows, rawError, nowMs) {
    const error = classified(rawError);
    const code = safeErrorCode(error);
    const nowIso = iso(nowMs);
    if (error.ambiguous || code === 'ANALYTICS_DISPATCH_EXPIRED') {
      await quarantine(rows, code, nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    const attemptCount = Math.max(...rows.map((row) => row.ATTEMPT_COUNT));
    if (error.retryable && attemptCount < config.maxAttempts) {
      const nextAttemptAt = iso(nowMs + retryDelay(attemptCount));
      await transitionAll(rows, () => ({
        SYNC_STATUS: 'RetryRequired',
        BATCH_KEY: null,
        PROVIDER_JOB_ID: null,
        PROVIDER_STATE: null,
        READBACK_JOB_ID: null,
        POLL_COUNT: 0,
        LAST_ERROR_CODE: code,
        NEXT_ATTEMPT_AT: nextAttemptAt,
        UPDATED_AT: nowIso,
      }));
      return result('RetryRequired', { claimed: rows.length, retryRequired: rows.length });
    }
    await quarantine(rows, code, nowMs, 'TerminalFailure');
    return result('TerminalFailure', { claimed: rows.length, failed: rows.length });
  }

  async function deferPoll(rows, rawError, nowMs, resumeImport = false) {
    const error = classified(rawError);
    if (error.ambiguous || !error.retryable) {
      await quarantine(rows, safeErrorCode(error), nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    const nowIso = iso(nowMs);
    const nextPoll = Math.max(...rows.map((row) => row.POLL_COUNT)) + 1;
    if (nextPoll >= config.maxPollCount) {
      await quarantine(rows, 'ANALYTICS_POLL_EXHAUSTED', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    await transitionAll(rows, () => ({
      SYNC_STATUS: 'Submitted',
      ...(resumeImport ? { PROVIDER_STATE: 'ImportPending', ACCEPTED_ROW_COUNT: null, REJECTED_ROW_COUNT: null } : {}),
      POLL_COUNT: nextPoll,
      LAST_ERROR_CODE: safeErrorCode(error),
      NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
      UPDATED_AT: nowIso,
    }));
    return result('Submitted', { claimed: rows.length, pending: rows.length });
  }

  function dispatchGuard(rows, startedAt) {
    const deadline = Math.min(startedAt + config.leaseMs, ...rows.map(row => Date.parse(row.LEASE_EXPIRES_AT)));
    return () => {
      const at = now();
      return Number.isSafeInteger(at) && at >= startedAt && at < deadline;
    };
  }

  async function readCheckpointOwner(row) {
    try {
      const owner = await store.readImportCheckpointOwner(row);
      if (owner === null || (typeof owner === 'string' && /^[1-9][0-9]{0,29}$/.test(owner))) return owner;
    } catch {
      // Neither a failed observation nor a conflicting owner proves absence.
    }
    throw new AnalyticsSyncError('CHECKPOINT_OWNERSHIP_UNVERIFIED',
      'Analytics import checkpoint ownership requires reconciliation.', { ambiguous: true });
  }

  // OUTBOX_KEY identifies a provider version, not its source revision.
  // A credential or metadata lookup can outlive the last claim readback.
  async function verifyDispatch(rows, owner) {
    try {
      const observed = await store.listBatch(config.environment, rows[0].BATCH_KEY);
      const expected = new Map(rows.map(row => [row.OUTBOX_KEY, row]));
      for (const raw of observed) {
        const row = parseOutboxRow(raw, config.environment);
        const prior = expected.get(row.OUTBOX_KEY);
        if (!prior || !currentRevision(row) || !unsubmitted(row, true)
          || ['ROWID', 'PAYLOAD_HASH', 'SYNC_STATUS', 'BATCH_KEY', 'FENCE_VERSION', 'LEASE_OWNER', LEASE_PROOF_COLUMN,
            'LEASE_EXPIRES_AT', 'ATTEMPT_COUNT', 'LAST_ATTEMPT_AT'].some(key => row[key] !== prior[key])) return false;
        expected.delete(row.OUTBOX_KEY);
      }
      return !expected.size && (await readCheckpointOwner(rows[0])) === owner;
    } catch {
      // An incomplete final observation must not authorize a retry.
      return false;
    }
  }

  async function submit(rows, nowMs, owner) {
    const nowIso = iso(nowMs);
    const invoking = await transitionAll(rows, (row) => ({
      ATTEMPT_COUNT: row.ATTEMPT_COUNT + 1,
      LAST_ATTEMPT_AT: nowIso,
      PROVIDER_STATE: 'Submitting',
      LAST_ERROR_CODE: null,
      UPDATED_AT: nowIso,
    }), false);
    try {
      if (successor) invariant(invoking.every((row, i) => unsubmitted(row, true)
        && currentRevision(row) && row.PAYLOAD_HASH === rows[i].PAYLOAD_HASH
        && row.SYNC_STATUS === 'Claimed' && row.BATCH_KEY === rows[i].BATCH_KEY
        && row.OUTBOX_KEY === rows[i].OUTBOX_KEY && row.ATTEMPT_COUNT === rows[i].ATTEMPT_COUNT + 1
        && row.LAST_ATTEMPT_AT === nowIso),
      'ANALYTICS_BATCH_STATE_CONFLICT', 'Import evidence changed during dispatch preparation.', { ambiguous: true });
      const verifyOwner = owner === undefined ? undefined : () => verifyDispatch(invoking, owner);
      const response = await adapter.submitBatch(invoking[0].RECORD_TYPE,
        invoking.map(targetRow), dispatchGuard(invoking, nowMs), verifyOwner);
      invariant(validJobId(response?.jobId),
        'ANALYTICS_RESPONSE_INVALID', 'Analytics import submission lacks a Job ID.',
        { ambiguous: true });
      await transitionAll(invoking, () => ({
        SYNC_STATUS: 'Submitted',
        PROVIDER_JOB_ID: response.jobId,
        PROVIDER_STATE: 'Submitted',
        EXPECTED_ROW_COUNT: invoking.length,
        POLL_COUNT: 0,
        SUBMITTED_AT: nowIso,
        NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
        UPDATED_AT: nowIso,
      }));
      return result('Submitted', { claimed: invoking.length, submitted: invoking.length });
    } catch (error) {
      return submitFailure(invoking, error, nowMs);
    }
  }

  async function beginReadback(rows, summary, nowMs) {
    const nowIso = iso(nowMs);
    const prepared = await transitionAll(rows, () => ({
      PROVIDER_STATE: 'ReadbackStarting',
      ACCEPTED_ROW_COUNT: summary.acceptedRows,
      REJECTED_ROW_COUNT: summary.rejectedRows,
      UPDATED_AT: nowIso,
    }), false);
    let response;
    try {
      response = await adapter.startReadback(prepared[0].RECORD_TYPE,
        prepared.map(targetRow), dispatchGuard(prepared, nowMs));
      invariant(validJobId(response?.jobId),
        'ANALYTICS_RESPONSE_INVALID', 'Analytics readback submission lacks a Job ID.',
        { ambiguous: true });
    } catch (error) {
      // The export-creation GET allocates a job. Only a proven failure
      // before dispatch can resume the original bounded import poll.
      if (error instanceof AnalyticsSyncError && ['ANALYTICS_EXPORT_NOT_DISPATCHED',
        'ANALYTICS_EXPORT_TARGET_UNVERIFIED', 'ANALYTICS_DISPATCH_EXPIRED'].includes(error.code)) {
        return deferPoll(prepared, error, nowMs, true);
      }
      await quarantine(prepared, 'ANALYTICS_EXPORT_OUTCOME_UNKNOWN', nowMs);
      return result('ReconciliationRequired', { claimed: prepared.length, failed: prepared.length });
    }
    // A partial durable transition is reconciled on recovery. Never turn a
    // lost job ID write into another export or overwrite a released sibling.
    await transitionAll(prepared, () => ({
      SYNC_STATUS: 'Submitted',
      PROVIDER_STATE: 'ReadbackSubmitted',
      READBACK_JOB_ID: response.jobId,
      POLL_COUNT: 0,
      NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
      UPDATED_AT: nowIso,
    }));
    return result('ReadbackSubmitted', { claimed: prepared.length, pending: prepared.length });
  }

  async function pollImport(rows, nowMs) {
    const jobIds = new Set(rows.map((row) => row.PROVIDER_JOB_ID));
    invariant(jobIds.size === 1 && !jobIds.has(null), 'OUTBOX_BATCH_INVALID',
      'Analytics batch has conflicting import Job IDs.');
    if (Math.max(...rows.map((row) => row.POLL_COUNT)) >= config.maxPollCount) {
      await quarantine(rows, 'ANALYTICS_IMPORT_POLL_EXHAUSTED', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    let status;
    try {
      status = await adapter.pollImport([...jobIds][0]);
    } catch (error) {
      return deferPoll(rows, error, nowMs);
    }
    if (status.state === 'missing') {
      await quarantine(rows, 'ANALYTICS_IMPORT_JOB_MISSING', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    if (status.state === 'failed') {
      await quarantine(rows, 'ANALYTICS_IMPORT_FAILED', nowMs, 'TerminalFailure');
      return result('TerminalFailure', { claimed: rows.length, failed: rows.length });
    }
    if (status.state === 'pending') {
      const nowIso = iso(nowMs);
      await transitionAll(rows, (row) => ({
        SYNC_STATUS: 'Submitted',
        PROVIDER_STATE: 'ImportPending',
        POLL_COUNT: row.POLL_COUNT + 1,
        NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
        UPDATED_AT: nowIso,
      }));
      return result('Submitted', { claimed: rows.length, pending: rows.length });
    }
    invariant(status.state === 'complete', 'ANALYTICS_RESPONSE_INVALID',
      'Analytics import status is unknown.', { ambiguous: true });
    if (status.totalRows !== rows.length || status.acceptedRows !== rows.length
      || status.rejectedRows !== 0) {
      await quarantine(rows, 'ANALYTICS_IMPORT_COUNT_MISMATCH', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    return beginReadback(rows, status, nowMs);
  }

  async function pollReadback(rows, nowMs) {
    const jobIds = new Set(rows.map((row) => row.READBACK_JOB_ID));
    invariant(jobIds.size === 1 && !jobIds.has(null), 'OUTBOX_BATCH_INVALID',
      'Analytics batch has conflicting readback Job IDs.');
    if (Math.max(...rows.map((row) => row.POLL_COUNT)) >= config.maxPollCount) {
      await quarantine(rows, 'ANALYTICS_READBACK_POLL_EXHAUSTED', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    let status;
    try {
      status = await adapter.pollReadback([...jobIds][0], rows[0].RECORD_TYPE);
    } catch (error) {
      return deferPoll(rows, error, nowMs);
    }
    if (status.state === 'pending') {
      const nowIso = iso(nowMs);
      await transitionAll(rows, (row) => ({
        SYNC_STATUS: 'Submitted',
        PROVIDER_STATE: 'ReadbackPending',
        POLL_COUNT: row.POLL_COUNT + 1,
        NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
        UPDATED_AT: nowIso,
      }));
      return result('Submitted', { claimed: rows.length, pending: rows.length });
    }
    if (status.state === 'missing' || status.state === 'failed') {
      await quarantine(rows, status.state === 'missing'
        ? 'ANALYTICS_READBACK_JOB_MISSING' : 'ANALYTICS_READBACK_FAILED', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    invariant(status.state === 'complete' && Array.isArray(status.rows),
      'ANALYTICS_RESPONSE_INVALID', 'Analytics readback status is unknown.', { ambiguous: true });
    const expected = rows.map(targetRow).map(readbackIdentity).sort();
    const actual = status.rows.map(readbackIdentity).sort();
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      await quarantine(rows, 'ANALYTICS_READBACK_MISMATCH', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    const ordered = [...rows].sort(compareWatermark);
    const last = ordered.at(-1);
    if (await store.hasOlderUnresolved(last, last.BATCH_KEY)) {
      await quarantine(rows, 'ANALYTICS_CHECKPOINT_GAP', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    const watermark = last.SOURCE_MODIFIED_AT;
    const nowIso = iso(nowMs);
    await transitionAll(rows, () => ({
      SYNC_STATUS: 'CheckpointPending',
      PROVIDER_STATE: FULL_FACT_VERIFIED,
      READBACK_ROW_COUNT: actual.length,
      READBACK_WATERMARK: watermark,
      RECONCILED_AT: nowIso,
      LAST_ERROR_CODE: null,
      NEXT_ATTEMPT_AT: nowIso,
      UPDATED_AT: nowIso,
    }));
    return result('CheckpointPending', { claimed: rows.length, reconciled: rows.length });
  }

  async function commitCheckpoint(rows, nowMs) {
    const ordered = [...rows].sort(compareWatermark);
    const last = ordered.at(-1);
    if (await store.hasOlderUnresolved(last, last.BATCH_KEY)) {
      await quarantine(rows, 'ANALYTICS_CHECKPOINT_GAP', nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    const nowIso = iso(nowMs);
    // The daily metric's immutable version is the latest source timestamp.
    // Simultaneous calls split across batches must share one complete rollup.
    // Checkpoint each verified batch so the final sibling can advance.
    const deferRollup = last.RECORD_TYPE === 'call' && await store.hasUnresolvedRollupPeer(last);
    const advance = () => store.upsertCheckpoint(checkpointRow(last, last.RECORD_TYPE, nowIso,
      iso(nowMs + config.staleAfterMs)));
    // The retained queue checkpoints first. The successor must also prove
    // the latest version of each call before advancing its watermark.
    if (!successor) await advance();
    async function prepareMetric() {
      const callRows = (await store.listRollupCalls(
        last,
        last.BATCH_KEY,
        config.maxRollupCalls,
      ))
        .map((row) => parseOutboxRow(row, config.environment));
      invariant(callRows.some((row) => row.OUTBOX_KEY === last.OUTBOX_KEY),
        'ROLLUP_SOURCE_MISSING', 'Reconciled call is absent from its daily-rollup source.');
      return buildDailyMetricFact({
        calls: callRows.map((row) => row.fact),
        requireCurrentRevision: successor,
        reportingDateUtc: last.SOURCE_DATE_UTC,
        clientKey: last.CLIENT_KEY,
        deploymentKey: last.DEPLOYMENT_KEY,
        configurationVersion: last.CONFIGURATION_VERSION,
        engagementType: last.ENGAGEMENT_TYPE,
        environment: last.ENVIRONMENT,
        metricVersion: last.METRIC_VERSION,
        sourceRevision: config.sourceRevision,
      });
    }
    let metric;
    try {
      if (last.RECORD_TYPE === 'call' && !deferRollup) metric = await prepareMetric();
      if (successor) await advance();
    } catch (error) {
      if (!successor || !(error instanceof AnalyticsSyncError)
        || !['ANALYTICS_SOURCE_REVISION_MISMATCH', 'CHECKPOINT_OWNERSHIP_CONFLICT'].includes(error.code)) throw error;
      await quarantine(rows, error.code, nowMs);
      return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
    }
    let dailyMetricsEnsured = 0;
    if (metric) {
      const metricRow = createOutboxRow('daily_metric', metric, nowIso);
      let readback;
      try {
        readback = await store.ensureOutbox(metricRow);
      } catch (error) {
        // A lease expiring cannot settle an uncertain insert or supersede a
        // conflicting daily version. Preserve the completed call readback.
        if (!(error instanceof AnalyticsSyncError) || !['OUTBOX_WRITE_AMBIGUOUS',
          'DURABLE_IDEMPOTENCY_CONFLICT', 'DURABLE_OWNERSHIP_AMBIGUOUS'].includes(error.code)) throw error;
        await quarantine(rows, error.code, nowMs);
        return result('ReconciliationRequired', { claimed: rows.length, failed: rows.length });
      }
      parseOutboxRow(readback, config.environment);
      dailyMetricsEnsured = 1;
    }
    await transitionAll(rows, () => ({
      SYNC_STATUS: 'Succeeded',
      PROVIDER_STATE: 'Succeeded',
      LAST_ERROR_CODE: null,
      NEXT_ATTEMPT_AT: nowIso,
      UPDATED_AT: nowIso,
    }));
    // Optional source-composition hook, held by default: a completed partition
    // is only a wakeup, never proof that all report partitions are ready. The
    // injected owner must assemble fresh independent readbacks and canonical
    // call details. Neither raw facts nor credentials enter this event.
    let reportDraftStatus;
    if (!deferRollup && onReconciledScope && last.ENGAGEMENT_TYPE === 'free_test'
      && ['deployment', 'call', 'final_test_result'].includes(last.RECORD_TYPE)) {
      try {
        const completion = await onReconciledScope(Object.freeze({
          scope: Object.freeze(Object.fromEntries(['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
            'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'SOURCE_REVISION'].map((key) => [key, last[key]]))),
          recordType: last.RECORD_TYPE, sourceModifiedAt: last.SOURCE_MODIFIED_AT, reconciledAt: nowIso,
        }));
        invariant(completion && ['awaiting_reconciled_evidence', 'draft_created_not_for_delivery',
          'existing_draft_verified_not_for_delivery'].includes(completion.status),
        'REPORT_DRAFT_HOOK_INVALID', 'Report completion hook returned an unsupported result.');
        reportDraftStatus = completion.status;
      } catch {
        // Analytics has already reconciled: never replay its import to retry a
        // document. A hook failure is explicit and requires a separately owned
        // reconciliation wakeup; this callback does not claim durable recovery.
        return result('ReconciliationRequired', { claimed: rows.length, reconciled: rows.length,
          dailyMetricsEnsured, reportDraftStatus: 'draft_reconciliation_required' });
      }
    }
    return result('Succeeded', {
      claimed: rows.length, reconciled: rows.length, dailyMetricsEnsured, reportDraftStatus,
    });
  }

  async function run() {
    const nowMs = now();
    const due = await store.listDue(config.environment, iso(nowMs), config.maxBatchSize);
    if (due.length === 0) return result('Idle');
    return processDue(due, nowMs, false);
  }

  async function processDue(due, nowMs, recoveryOnly) {
    const nowIso = iso(nowMs);
    const parsedDue = due.map((row) => parseOutboxRow(row, config.environment));
    const first = parsedDue[0];
    const eligible = row => eligibleImport(row, nowMs, config.maxAttempts);
    if (recoveryOnly) {
      invariant(first.BATCH_KEY && (first.PROVIDER_JOB_ID || first.READBACK_JOB_ID
        || first.PROVIDER_STATE === 'Submitting'),
      'OUTBOX_SCHEMA_UNVERIFIED', 'No issued Analytics operation was found.');
    }
    let candidates;
    let batchKey = first.BATCH_KEY;
    let outboxOwnershipConflict = false;
    if (batchKey) {
      candidates = (await store.listBatch(config.environment, batchKey))
        .map((row) => parseOutboxRow(row, config.environment));
      // A newer view of an issued batch must never turn a poll into a
      // fresh submission, even when the physical table is compatible.
      const original = candidates.find(row => row.OUTBOX_KEY === first.OUTBOX_KEY);
      if (!original || original.PROVIDER_JOB_ID !== first.PROVIDER_JOB_ID
        || (successor && original.PAYLOAD_HASH !== first.PAYLOAD_HASH)
        || original.PROVIDER_STATE !== first.PROVIDER_STATE || original.READBACK_JOB_ID !== first.READBACK_JOB_ID
        || candidates.some((row) => row.SYNC_STATUS === 'ReconciliationRequired')) {
        return result('ReconciliationRequired', { examined: candidates.length, failed: candidates.length });
      }
    } else if (!successor && (hasCheckpointEvidence(first) || hasReadbackAttempt(first))) {
      return result('ReconciliationRequired', { examined: 1, failed: 1 });
    } else {
      // Isolate an ambiguous first row for reconciliation without taking
      // otherwise eligible neighbors with it or blocking a later issued Job.
      candidates = successor && !eligible(first)
        ? [first] : contiguousEligibleCandidates(parsedDue, first, config.maxBatchSize, successor && eligible);
      const conflicts = [];
      for (const row of candidates) {
        if (await store.hasOutboxOwnershipConflict(row)) conflicts.push(row);
      }
      if (conflicts.length > 0) {
        candidates = conflicts;
        outboxOwnershipConflict = true;
      }
      batchKey = makeBatchKey(candidates);
    }
    invariant(candidates.length >= 1 && candidates.length <= config.maxBatchSize
      && candidates.every((row) => samePartition(row, candidates[0]))
      && new Set(candidates.map(providerMatchIdentity)).size === candidates.length,
    'OUTBOX_BATCH_INVALID', 'Analytics batch crosses a client or deployment partition.');
    // A successful call import can still strand the daily metric. Check
    // before taking new work, without blocking readback or reconciliation
    // of an existing provider operation when the physical table changes.
    const newImport = successor
      ? eligible(first) && candidates.every(eligible) && makeBatchKey(candidates) === batchKey
      : candidates.every(row => !row.PROVIDER_JOB_ID
        && row.PROVIDER_STATE !== 'Submitting' && !hasReadbackAttempt(row) && !hasCheckpointEvidence(row));
    let checkpointOwner;
    if (!outboxOwnershipConflict && newImport) {
      invariant(!recoveryOnly, 'OUTBOX_SCHEMA_UNVERIFIED', 'Recovery cannot start a new import.');
      try {
        invariant(!successor || candidates.every(currentRevision), 'ANALYTICS_SOURCE_REVISION_MISMATCH',
          'Analytics import sources differ from the installed revision.');
        await store.requireOutboxSchema();
        if (successor) {
          checkpointOwner = await readCheckpointOwner(candidates[0]);
        }
      } catch (error) {
        if (!(error instanceof AnalyticsSyncError)
          || !['OUTBOX_SCHEMA_UNVERIFIED', 'CHECKPOINT_OWNERSHIP_UNVERIFIED',
            'ANALYTICS_SOURCE_REVISION_MISMATCH'].includes(error.code)) throw error;
        const recovery = await store.listDue(config.environment, nowIso, 1, true);
        if (!recovery.length) throw error;
        // Only one additional lookup, before any claim. Keep the normal
        // batch, ownership, lease and ordering checks for the issued Job.
        return processDue(recovery, nowMs, true);
      }
    }
    const leaseOwner = randomBytes(16).toString('hex');
    const leaseToken = randomBytes(32).toString('hex');
    const claimState = {
      batchKey,
      leaseOwner,
      leaseToken,
      nowIso,
      leaseExpiresIso: iso(nowMs + config.leaseMs),
    };
    const claimed = [];
    for (const row of candidates) {
      try {
        const next = await store.claim(row, claimState);
        if (next) claimed.push(parseOutboxRow(next, config.environment));
      } catch (error) {
        if (!(error instanceof AnalyticsSyncError) || error.code !== 'OUTBOX_CLAIM_BUSY') throw error;
      }
    }
    if (claimed.length !== candidates.length) {
      logger.warn({ event: 'analytics_sync_contention', state: 'Contention',
        examined: candidates.length, claimed: claimed.length, contention: 1,
        sourceRevision: config.sourceRevision });
      return result('Contention', {
        examined: candidates.length, claimed: claimed.length, contention: 1,
      });
    }
    invariant(claimed.every((row, index) => row.OUTBOX_KEY === candidates[index].OUTBOX_KEY),
      'OUTBOX_BATCH_INVALID', 'Claim readback returned a different outbox owner.');
    if ((successor && ((!first.BATCH_KEY && !newImport)
      || claimed.some((row, i) => row.PAYLOAD_HASH !== candidates[i].PAYLOAD_HASH)))
      || claimed.some((row, index) => row.PROVIDER_JOB_ID !== candidates[index].PROVIDER_JOB_ID)) {
      await quarantine(claimed, 'ANALYTICS_BATCH_STATE_CONFLICT', nowMs);
      return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
    }
    if (claimed.some((row) => row.PROVIDER_STATE === 'Submitting' && !row.PROVIDER_JOB_ID)) {
      await quarantine(claimed, 'ANALYTICS_SUBMISSION_OUTCOME_UNKNOWN', nowMs);
      return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
    }
    if (!outboxOwnershipConflict) {
      for (const row of claimed) {
        if (await store.hasOutboxOwnershipConflict(row)) {
          outboxOwnershipConflict = true;
          break;
        }
      }
    }
    if (outboxOwnershipConflict) {
      await quarantine(claimed, 'ANALYTICS_OUTBOX_OWNERSHIP_CONFLICT', nowMs);
      return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
    }
    let outcome;
    // Claiming replaces SYNC_STATUS. Check both snapshots so a legacy or
    // partially transitioned batch cannot fall through to polling or import.
    if (candidates.some(hasCheckpointEvidence) || claimed.some(hasCheckpointEvidence)) {
      if (successor && !claimed.every(currentRevision)) {
        await quarantine(claimed, 'ANALYTICS_SOURCE_REVISION_MISMATCH', nowMs);
        return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
      }
      if (!candidates.every((row) => ['CheckpointPending', 'Claimed'].includes(row.SYNC_STATUS))
        || !verifiedCheckpointBatch(candidates) || !verifiedCheckpointBatch(claimed)) {
        await quarantine(claimed, 'ANALYTICS_FULL_READBACK_REQUIRED', nowMs);
        return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
      }
      outcome = await commitCheckpoint(claimed, nowMs);
    } else if (candidates.some(hasReadbackAttempt) || claimed.some(hasReadbackAttempt)) {
      if (!canPollReadback(candidates, candidates[0]) || !canPollReadback(claimed, candidates[0])) {
        await quarantine(claimed, 'ANALYTICS_EXPORT_OUTCOME_UNKNOWN', nowMs);
        return result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
      }
      outcome = await pollReadback(claimed, nowMs);
    } else if (claimed.every((row) => row.PROVIDER_JOB_ID)) {
      outcome = await pollImport(claimed, nowMs);
    } else if (newImport && !recoveryOnly && claimed.every((row, i) => successor
      ? currentRevision(row) && unsubmitted(row) && row.SYNC_STATUS === 'Claimed' && row.BATCH_KEY === batchKey
        && row.ATTEMPT_COUNT === candidates[i].ATTEMPT_COUNT && row.LAST_ATTEMPT_AT === candidates[i].LAST_ATTEMPT_AT
      : !row.PROVIDER_JOB_ID && !row.READBACK_JOB_ID)) {
      const last = [...claimed].sort(compareWatermark).at(-1);
      if (await store.hasOlderUnresolved(last, batchKey)) {
        const priorByKey = new Map(candidates.map((row) => [row.OUTBOX_KEY, row]));
        await transitionAll(claimed, (row) => {
          const prior = priorByKey.get(row.OUTBOX_KEY);
          return {
            SYNC_STATUS: prior?.SYNC_STATUS === 'RetryRequired' ? 'RetryRequired' : 'Pending',
            BATCH_KEY: null,
            PROVIDER_STATE: null,
            LAST_ERROR_CODE: 'ANALYTICS_ORDERED_WAIT',
            NEXT_ATTEMPT_AT: iso(nowMs + config.pollDelayMs),
            UPDATED_AT: nowIso,
          };
        });
        outcome = result('OrderedWait', { claimed: claimed.length, pending: claimed.length });
      } else {
        outcome = await submit(claimed, nowMs, checkpointOwner);
      }
    } else {
      await quarantine(claimed, 'ANALYTICS_BATCH_STATE_CONFLICT', nowMs);
      outcome = result('ReconciliationRequired', { claimed: claimed.length, failed: claimed.length });
    }
    logger.info({ event: 'analytics_sync_run', state: outcome.state,
      examined: candidates.length, claimed: claimed.length,
      submitted: outcome.submitted, pending: outcome.pending, reconciled: outcome.reconciled,
      retryRequired: outcome.retryRequired, failed: outcome.failed,
      sourceRevision: config.sourceRevision });
    return outcome;
  }

  return Object.freeze({ run });
}

module.exports = {
  contiguousEligibleCandidates,
  contiguousUniqueCandidates,
  createAnalyticsSyncService,
  providerMatchIdentity,
  readbackIdentity,
  samePartition,
};
