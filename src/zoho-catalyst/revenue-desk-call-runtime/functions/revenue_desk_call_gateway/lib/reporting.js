'use strict';

const { isDeepStrictEqual } = require('node:util');
const { invariant } = require('./errors');
const {
  CONTRACT, COVERAGE_MODE_TO_LABEL, STOP_REASON_TO_CRM, ROLLBACK_CONTROL_REASON_TO_CRM,
  OUTCOMES, COVERAGE_TRIGGERS,
  MVP_REPORT_VALUE_EVIDENCE_CLASSES, MVP_REPORT_VALUE_EVIDENCE_SOURCES,
} = require('./contracts');
const { loadDeployment, assertCanonicalCallIntegrity, isTelnyxDeployment } = require('./runtime-service');
const { assertOutcomeUrgencyConsistency } = require('./analysis');
const { isPlainObject, E164_PATTERN, MAX_RETELL_CALL_DURATION_MS } = require('./validation');
const { validateSourceVersions } = require('./crm-report-outbox');
const { callFact, opaqueKeys, normalizeFactTimestamps, sha256 } = require('./analytics-outbox');

// Request descriptions belong only to an in-process private draft projection.
// Serialized input cannot acquire this brand and must never be treated as a
// trusted canonical read merely because it supplies matching Analytics keys.
// Keep known request intent with the original branded snapshot. Checkpoint
// hashes and rendered ledgers must retain the historical serialized shape.
const clientCallDetailSnapshots = new WeakMap();
const telnyxDraftSnapshots = new WeakMap();
const REQUEST_KINDS = new Set(CONTRACT.optional_handoff_analysis.request_kind.values);

// Inspection and the independently approved draft must attest the same
// ordered source rows. This projection alone issues no document authority.
function telnyxProjection(result, asOfMs) {
  const proof = require('./telnyx-terminal').takeTelnyxDraftCohort(result);
  const { callbackRequestsByKey, requestKindsByKey, officeByKey, ...cohort } = proof;
  const { partition, calls, started, finished } = cohort;
  invariant(Number.isSafeInteger(asOfMs)
    && asOfMs >= finished && asOfMs - started <= 300_000,
  'REPORT_RECONCILIATION_REQUIRED', 'Telnyx reporting requires a fresh readback.');
  invariant(Object.keys(callbackRequestsByKey).length === calls.length
    && calls.every(fact => typeof callbackRequestsByKey[fact.CALL_KEY] === 'boolean')
    && calls.filter(fact => callbackRequestsByKey[fact.CALL_KEY]).length === result.callbackRequests,
  'REPORT_RECONCILIATION_REQUIRED', 'Callback choices must match the verified call set.');
  invariant(requestKindsByKey === null || (Object.keys(requestKindsByKey).length === calls.length
    && calls.every(fact => REQUEST_KINDS.has(requestKindsByKey[fact.CALL_KEY]))),
  'REPORT_RECONCILIATION_REQUIRED', 'Signed request kinds must match the verified call set.');
  const receipts = Object.values(officeByKey);
  invariant(receipts.length === (result.office?.received ?? 0)
    && receipts.filter(r => r.providerAccepted).length === (result.office?.providerAccepted ?? 0)
    && receipts.filter(r => r.acknowledged).length === (result.office?.acknowledged ?? 0)
    && calls.filter(fact => fact.OFFICE_FOLLOW_UP_REQUIRED === true
      && officeByKey[fact.CALL_KEY]?.received === true).length === receipts.length,
  'REPORT_RECONCILIATION_REQUIRED', 'Office receipts must match the verified call set.');
  const rows = calls.map(fact => Object.freeze({
    // Final reconciliation requires version 3 signed intake on every call.
    fact, sourceVersion: 3, callerIntent: null, issueSummary: null, coverageTrigger: null, contentWithheld: true,
  })).sort((a, b) => a.fact.STARTED_AT.localeCompare(b.fact.STARTED_AT)
    || a.fact.CALL_KEY.localeCompare(b.fact.CALL_KEY));
  const details = Object.freeze({ schemaVersion: 1, capturedAt: new Date(finished).toISOString(),
    clientKey: partition.CLIENT_KEY, deploymentKey: partition.DEPLOYMENT_KEY,
    configurationVersionId: partition.CONFIGURATION_VERSION, sourceRevision: partition.SOURCE_REVISION,
    callbackRequests: result.callbackRequests, rows: Object.freeze(rows) });
  return { cohort: Object.freeze(cohort), details, proof };
}

function telnyxCheckpointProjection(result, asOfMs) {
  const { cohort, details } = telnyxProjection(result, asOfMs);
  return Object.freeze({ cohort, canonicalDigest: sha256(JSON.stringify({ ...details, capturedAt: null })) });
}

// Only a separate approved readback can issue private draft details.
function telnyxDraftSnapshot(result, approvedReadbackDigest, asOfMs) {
  const { cohort, details, proof } = telnyxProjection(result, asOfMs);
  invariant(result.finalReadbackDigest === approvedReadbackDigest,
    'REPORT_RECONCILIATION_REQUIRED', 'Telnyx draft requires a fresh approved readback.');
  telnyxDraftSnapshots.set(details, proof);
  return Object.freeze({ cohort, details });
}

// Keep choices in the original in-memory proof. Serialized detail rows and
// the existing checkpoint verification digest retain their historical shape.
function draftProof(snapshot, deployment, finalResult) {
  const proof = telnyxDraftSnapshots.get(snapshot);
  return proof && isDeepStrictEqual(proof.deployment, deployment)
    && isDeepStrictEqual(proof.finalResult, finalResult) ? proof : null;
}

function telnyxDraftCallbackRequests(snapshot, deployment, finalResult) {
  return draftProof(snapshot, deployment, finalResult)?.callbackRequestsByKey ?? null;
}

function telnyxDraftRequestKinds(snapshot, deployment, finalResult) {
  return draftProof(snapshot, deployment, finalResult)?.requestKindsByKey ?? null;
}

function telnyxDraftOfficeReceipts(snapshot, deployment, finalResult) {
  return draftProof(snapshot, deployment, finalResult)?.officeByKey ?? null;
}

function isTelnyxDraftDetails(snapshot, deployment, finalResult) {
  return telnyxDraftCallbackRequests(snapshot, deployment, finalResult) !== null;
}

const DAY_MS = 86_400_000;
const QUALIFIED_OUTCOMES = new Set(['potential_job', 'urgent_potential_job']);
const WRONG_FIT_OUTCOMES = new Set(['unsupported_service', 'out_of_area']);
const URGENT_LEVELS = new Set(['urgent', 'immediate_danger']);

const METRIC_BY_OUTCOME = Object.freeze({
  potential_job: 'potentialJobs', urgent_potential_job: 'urgentPotentialJobs',
  existing_customer: 'existingCustomers', spam: 'spam',
  unsupported_service: 'unsupportedCalls', out_of_area: 'outOfAreaCalls',
  other_general_inquiry: 'otherCalls', unresolved: 'unresolvedCalls',
  configuration_failure: 'unresolvedCalls', caller_abandoned: 'unresolvedCalls',
  sensitive_data_ended: 'otherCalls',
});

function parseCanonical(row) {
  try {
    const value = JSON.parse(row.CANONICAL_CALL_JSON);
    invariant(value && typeof value === 'object' && !Array.isArray(value),
      'REPORT_DATA_INVALID', 'Canonical call report row is invalid.');
    return value;
  } catch (error) {
    if (error.code) throw error;
    invariant(false, 'REPORT_DATA_INVALID', 'Canonical call report row is invalid.');
  }
}

function roundTwo(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function callDurationSeconds(call) {
  const startedAt = typeof call.startedAt === 'string' ? Date.parse(call.startedAt) : Number.NaN;
  invariant(Number.isFinite(startedAt) && new Date(startedAt).toISOString() === call.startedAt,
    'REPORT_DATA_INVALID', 'Canonical call start timestamp is invalid.');
  if (call.endedAt !== null) {
    const endedAt = typeof call.endedAt === 'string' ? Date.parse(call.endedAt) : Number.NaN;
    invariant(Number.isFinite(endedAt) && new Date(endedAt).toISOString() === call.endedAt
      && endedAt >= startedAt,
    'REPORT_DATA_INVALID', 'Canonical call end timestamp is invalid.');
  }
  if (call.schemaVersion === 1) return null;
  invariant(call.schemaVersion === CONTRACT.canonical_call_schema_version,
    'REPORT_DATA_INVALID', 'Canonical call schema version is unsupported.');
  invariant(Number.isSafeInteger(call.durationMs) && call.durationMs >= 0
    && call.durationMs <= MAX_RETELL_CALL_DURATION_MS,
  'REPORT_DATA_INVALID', 'Canonical Retell call duration is invalid.');
  return call.durationMs / 1000;
}

function nullableCanonicalText(value, name, maximum) {
  invariant(value === null || (typeof value === 'string' && value.length >= 1
    && value.length <= maximum && value === value.trim()),
  'REPORT_DATA_INVALID', `Canonical ${name} is invalid.`);
  return value;
}

function persistedValueEvidence(value) {
  invariant(isPlainObject(value), 'REPORT_DATA_INVALID',
    'Canonical value evidence is invalid.');
  const required = ['evidenceClass', 'valueMinorUnits', 'currency', 'methodId', 'methodVersion'];
  const allowed = new Set([...required, 'source']);
  invariant(required.every((field) => Object.hasOwn(value, field))
    && Object.keys(value).every((field) => allowed.has(field)),
  'REPORT_DATA_INVALID', 'Canonical value evidence shape is invalid.');
  const source = Object.hasOwn(value, 'source') ? value.source : null;
  invariant(source === null || MVP_REPORT_VALUE_EVIDENCE_SOURCES.has(source),
    'REPORT_DATA_INVALID', 'Canonical value evidence source is invalid.');
  invariant(MVP_REPORT_VALUE_EVIDENCE_CLASSES.has(value.evidenceClass),
  'REPORT_DATA_INVALID', 'Canonical value evidence is unauthorized for its source.');
  const supplied = value.valueMinorUnits !== null;
  invariant(!supplied || (Number.isSafeInteger(value.valueMinorUnits)
    && value.valueMinorUnits >= 0 && value.valueMinorUnits <= 1_000_000_000),
  'REPORT_DATA_INVALID', 'Canonical value amount is invalid.');
  invariant(value.currency === null || (typeof value.currency === 'string'
    && /^[A-Z]{3}$/.test(value.currency)),
  'REPORT_DATA_INVALID', 'Canonical value currency is invalid.');
  nullableCanonicalText(value.methodId, 'value method ID', 100);
  nullableCanonicalText(value.methodVersion, 'value method version', 100);
  if (value.evidenceClass === 'unknown') {
    invariant(!supplied && value.currency === null && value.methodId === null
      && value.methodVersion === null,
    'REPORT_DATA_INVALID', 'Unknown canonical value evidence carries unsupported detail.');
  } else {
    invariant(supplied && value.currency !== null,
      'REPORT_DATA_INVALID', 'Canonical value evidence lacks amount or currency.');
    invariant(value.methodId === null && value.methodVersion === null,
      'REPORT_DATA_INVALID', 'Canonical value evidence carries an unauthorized method.');
  }
  return Object.freeze({ ...value, source });
}

function structuredReportFields(call) {
  invariant(OUTCOMES.has(call.outcome) && COVERAGE_TRIGGERS.has(call.coverageTrigger),
    'REPORT_DATA_INVALID', 'Canonical outcome or coverage trigger is invalid.');
  for (const [field, maximum] of [
    ['callerName', 120], ['callerIntent', 160], ['issueSummary', 500],
    ['cityOrZip', 120], ['specificPersonRequested', 120],
  ]) nullableCanonicalText(call[field], field, maximum);
  invariant(call.callbackNumber === null || (typeof call.callbackNumber === 'string'
    && E164_PATTERN.test(call.callbackNumber)),
  'REPORT_DATA_INVALID', 'Canonical callback number is invalid.');
  invariant(new Set(['new', 'existing', 'unknown']).has(call.customerType)
    && new Set(['routine', 'urgent', 'immediate_danger', 'unknown']).has(call.urgency),
  'REPORT_DATA_INVALID', 'Canonical customer or urgency classification is invalid.');
  assertOutcomeUrgencyConsistency(call.outcome, call.urgency, 'REPORT_DATA_INVALID');
  const requestKind = call.requestKind ?? 'unknown';
  invariant(REQUEST_KINDS.has(requestKind),
    'REPORT_DATA_INVALID', 'Canonical request kind is invalid.');
  invariant(call.bookableOpportunity !== true || requestKind !== 'existing_job_follow_up',
    'REPORT_DATA_INVALID', 'Existing-job follow-up conflicts with opportunity evidence.');
  const bookableOpportunity = call.bookableOpportunity === true && requestKind === 'unknown'
    ? null : call.bookableOpportunity ?? null;
  const officeFollowUpRequired = call.officeFollowUpRequired ?? null;
  const workflowFailureCode = call.workflowFailureCode ?? null;
  const workflowFailureText = call.workflowFailureText ?? null;
  invariant((bookableOpportunity === null || typeof bookableOpportunity === 'boolean')
    && (officeFollowUpRequired === null || typeof officeFollowUpRequired === 'boolean'),
    'REPORT_DATA_INVALID', 'Canonical report flags are invalid.');
  invariant(workflowFailureCode === null
    || (typeof workflowFailureCode === 'string'
      && /^[a-z][a-z0-9_]{0,63}$/.test(workflowFailureCode)),
  'REPORT_DATA_INVALID', 'Canonical workflow failure code is invalid.');
  invariant(workflowFailureText === null
    || (typeof workflowFailureText === 'string' && workflowFailureText.length <= 240
      && workflowFailureCode !== null),
  'REPORT_DATA_INVALID', 'Canonical workflow failure text is invalid.');
  invariant(bookableOpportunity !== true || QUALIFIED_OUTCOMES.has(call.outcome),
  'REPORT_DATA_INVALID', 'Canonical bookable opportunity conflicts with its outcome.');
  invariant(typeof call.sensitiveDataMinimized === 'boolean',
    'REPORT_DATA_INVALID', 'Canonical sensitive-data state is invalid.');
  invariant(call.sensitiveDataMinimized === (call.outcome === 'sensitive_data_ended'
    || call.outcome === 'configuration_failure'),
    'REPORT_DATA_INVALID', 'Canonical sensitive-data outcome and minimization state conflict.');
  const configuredAnalysisComplete = call.configuredAnalysisComplete === true;
  const workflowFailureEvidenceComplete = call.workflowFailureEvidenceComplete === true;
  invariant((call.configuredAnalysisComplete === undefined
      || typeof call.configuredAnalysisComplete === 'boolean')
    && (call.workflowFailureEvidenceComplete === undefined
      || typeof call.workflowFailureEvidenceComplete === 'boolean'),
  'REPORT_DATA_INVALID', 'Canonical analysis completeness evidence is invalid.');
  const valueEvidence = persistedValueEvidence(call.value);
  if (call.sensitiveDataMinimized) invariant(
    (call.outcome === 'sensitive_data_ended' || call.outcome === 'configuration_failure')
    && call.callerName === null && call.callbackNumber === null && call.callerIntent === null
    && call.issueSummary === null && call.cityOrZip === null
    && call.specificPersonRequested === null && call.customerType === 'unknown'
    && (call.urgency === 'unknown' || call.urgency === 'immediate_danger')
    && bookableOpportunity !== true
    && officeFollowUpRequired !== true && workflowFailureCode === null
    && workflowFailureText === null && valueEvidence.evidenceClass === 'unknown',
  'REPORT_DATA_INVALID', 'Canonical minimized call retains unsupported analysis detail.');
  return Object.freeze({
    bookableOpportunity, officeFollowUpRequired, workflowFailureCode, workflowFailureText,
    analysisEvidenceComplete: !call.sensitiveDataMinimized
      && configuredAnalysisComplete
      && typeof bookableOpportunity === 'boolean'
      && typeof officeFollowUpRequired === 'boolean'
      && workflowFailureEvidenceComplete,
    configuredAnalysisComplete,
    workflowFailureEvidenceComplete,
    valueEvidence,
  });
}

async function queryClientReportSnapshot(store, config, clientId, deploymentId, asOfMs,
  includePrivateCallDetails = false, includePortalCallCandidates = false, conversationKey = null) {
  invariant(Number.isSafeInteger(asOfMs) && asOfMs >= 0,
    'REPORT_DATA_INVALID', 'Report as-of timestamp is invalid.');
  const deploymentRow = await store.unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', deploymentId);
  const deployment = await loadDeployment(store, deploymentRow, config);
  invariant(typeof clientId === 'string' && clientId.length > 0
    && deployment.clientId === clientId,
  'REPORT_OWNERSHIP_CONFLICT', 'Report client does not own the deployment.');
  // Copy each returned snapshot before another await. The source version vector
  // must describe these exact rows, not later re-reads or mutable adapter views.
  const callRows = structuredClone(await store.query(
    config.tables.CANONICAL_CALL_TABLE, 'DEPLOYMENT_ID', deploymentId,
  ));
  // No empty or legacy-only projection, even if a reservation row was lost.
  invariant(!isTelnyxDeployment(deployment.deploymentId), callRows.length
    ? 'REPORT_OWNERSHIP_CONFLICT' : 'REPORT_RECONCILIATION_REQUIRED', 'Call admission awaits reconciliation.');
  if (includePortalCallCandidates) invariant(Array.isArray(callRows) && callRows.length <= 1000,
    'REPORT_DATA_INVALID', 'Portal call candidate population exceeds its bound.');
  const notificationRows = structuredClone(await store.query(
    config.tables.NOTIFICATION_TABLE, 'DEPLOYMENT_ID', deploymentId,
  ));
  for (const row of [...callRows, ...notificationRows]) invariant(row.CLIENT_ID === deployment.clientId
    && row.CONFIGURATION_VERSION_ID === deployment.configurationVersionId
    && row.CONFIGURATION_VERSION === deployment.configurationVersion
    && row.ENGAGEMENT_TYPE === deployment.engagementType
    && row.CAPABILITY_PROFILE === deployment.capabilityProfile
    && row.SOURCE_ENVIRONMENT === config.environment,
  'REPORT_OWNERSHIP_CONFLICT', 'Report row crosses deployment ownership.');
  const versionEntry = (row) => {
    invariant(typeof row.CALL_KEY === 'string' && /^call_[a-f0-9]{64}$/.test(row.CALL_KEY),
    'REPORT_DATA_INVALID', 'Report source identity is invalid.');
    // Catalyst BigInt fields can read back as canonical decimal strings.
    // Normalize only that documented scalar shape, never general coercions.
    const rawVersion = row.CALL_VERSION;
    const version = typeof rawVersion === 'number' ? rawVersion
      : typeof rawVersion === 'string' && /^[1-9][0-9]*$/.test(rawVersion)
        ? Number(rawVersion) : Number.NaN;
    return [`c:${row.CALL_KEY.slice('call_'.length)}`, version];
  };
  // Only handled calls contribute to the CRM summary and its confidence notes.
  // Keep every attempt/notification in the full report below without letting
  // unrelated attempts exhaust the bounded CRM revision-evidence vector.
  const sourceVersions = validateSourceVersions(callRows
    .filter((row) => row.HANDLED_RECORDED === true).map(versionEntry)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  const metrics = {
    totalCallsHandled: callRows.filter((row) => row.HANDLED_RECORDED === true).length,
    potentialJobs: 0, urgentPotentialJobs: 0, existingCustomers: 0, spam: 0,
    unsupportedCalls: 0, outOfAreaCalls: 0, otherCalls: 0, unresolvedCalls: 0,
  };
  const callsByKey = new Map();
  const handledCallKeys = new Set();
  const reportCounts = {
    qualifiedOpportunities: 0,
    existingCustomerCalls: 0,
    outOfAreaOrWrongFitCalls: 0,
    urgentRequests: 0,
    bookableOpportunities: 0,
    officeFollowUpCalls: 0,
    observedWorkflowFailures: 0,
  };
  let handledDurationSeconds = 0;
  let handledDurationCallCount = 0;
  let legacySchemaCallsWithheld = 0;
  let bookableEvidenceComplete = true;
  let officeFollowUpEvidenceComplete = true;
  let structuredAnalysisEvidenceComplete = true;
  let workflowFailureEvidenceComplete = true;
  const detailRows = [];
  const requestKinds = Object.create(null);
  const portalRows = [];
  let detail = null;
  const calls = callRows.map((row) => {
    invariant(!callsByKey.has(row.CALL_KEY), 'REPORT_RECONCILIATION_REQUIRED',
      'Report contains duplicate call ownership.');
    callsByKey.set(row.CALL_KEY, row);
    const call = assertCanonicalCallIntegrity(row, parseCanonical(row), deployment,
      'REPORT_OWNERSHIP_CONFLICT');
    invariant(row.OUTCOME === call.outcome, 'REPORT_RECONCILIATION_REQUIRED',
      'Durable outcome conflicts with canonical analysis.');
    const { valueEvidence, ...structured } = structuredReportFields(call);
    const durationSeconds = callDurationSeconds(call);
    const legacySchema = call.schemaVersion === 1;
    if (row.HANDLED_RECORDED === true) {
      handledCallKeys.add(row.CALL_KEY);
      if (legacySchema) legacySchemaCallsWithheld += 1;
      const metric = METRIC_BY_OUTCOME[call.outcome] || 'unresolvedCalls';
      metrics[metric] += 1;
      if (durationSeconds !== null) {
        handledDurationSeconds += durationSeconds;
        handledDurationCallCount += 1;
      }
      if (QUALIFIED_OUTCOMES.has(call.outcome)) reportCounts.qualifiedOpportunities += 1;
      if (call.outcome === 'existing_customer') reportCounts.existingCustomerCalls += 1;
      if (WRONG_FIT_OUTCOMES.has(call.outcome)) reportCounts.outOfAreaOrWrongFitCalls += 1;
      if (URGENT_LEVELS.has(call.urgency)) reportCounts.urgentRequests += 1;
      if (structured.bookableOpportunity === null) bookableEvidenceComplete = false;
      else if (structured.bookableOpportunity) reportCounts.bookableOpportunities += 1;
      if (structured.officeFollowUpRequired === null) officeFollowUpEvidenceComplete = false;
      else if (structured.officeFollowUpRequired) reportCounts.officeFollowUpCalls += 1;
      if (!structured.analysisEvidenceComplete) structuredAnalysisEvidenceComplete = false;
      // The persisted provider-field-presence bit distinguishes an explicit
      // null (no observed failure) from a legacy call that lacks the fields.
      if (!structured.workflowFailureEvidenceComplete) {
        workflowFailureEvidenceComplete = false;
      }
      if (structured.workflowFailureCode) reportCounts.observedWorkflowFailures += 1;
    }
    if (includePortalCallCandidates) {
      invariant(typeof config.sourceRevision === 'string'
        && /^[a-f0-9]{40}$/.test(config.sourceRevision)
        && row.SOURCE_REVISION === config.sourceRevision,
      'REPORT_OWNERSHIP_CONFLICT', 'Portal call candidates cross the reviewed source revision.');
      const [[, sourceVersion]] = validateSourceVersions([versionEntry(row)]);
      const fact = callFact(config, row, call);
      // A handled call can end before sensitivity analysis arrives. Preserve
      // that attempt in the list but withhold its conversation until completion.
      if (fact.CALL_KEY === conversationKey && call.schemaVersion === 2 && row.PROCESSING_STATE === 'Completed') {
        detail = Object.freeze({
          callKey: fact.CALL_KEY, clientId: deployment.clientId, deploymentId: deployment.deploymentId,
          configurationVersion: deployment.configurationVersionId, sourceRevision: config.sourceRevision,
          sourceVersion, handled: row.HANDLED_RECORDED === true, analysisComplete: true,
          contentWithheld: call.sensitiveDataMinimized,
        });
      }
      portalRows.push(Object.freeze({
        callKey: fact.CALL_KEY,
        clientId: deployment.clientId,
        deploymentId: deployment.deploymentId,
        // The portal partition uses the immutable version ID, not its display label.
        configurationVersion: deployment.configurationVersionId,
        startedAt: call.startedAt,
        endedAt: call.endedAt,
        outcome: call.outcome,
      }));
    }
    if (includePrivateCallDetails) {
      invariant(typeof config.sourceRevision === 'string'
        && /^[a-f0-9]{40}$/.test(config.sourceRevision)
        && row.SOURCE_REVISION === config.sourceRevision,
      'REPORT_OWNERSHIP_CONFLICT', 'Private call details cross the reviewed source revision.');
      const sourceVersion = validateSourceVersions([versionEntry(row)])[0][1];
      const fact = normalizeFactTimestamps('call', callFact(config, row, call));
      requestKinds[fact.CALL_KEY] = call.requestKind ?? 'unknown';
      detailRows.push(Object.freeze({
        // Reuse the exact minimized producer projection for downstream rowset
        // reconciliation. The descriptions are deliberately outside this fact.
        fact,
        sourceVersion,
        callerIntent: call.callerIntent,
        issueSummary: call.issueSummary,
        coverageTrigger: call.coverageTrigger,
        contentWithheld: call.sensitiveDataMinimized,
      }));
    }
    return Object.freeze({
      correlationId: row.CORRELATION_ID,
      callStartedAt: call.startedAt,
      callEndedAt: call.endedAt,
      callDurationSeconds: durationSeconds,
      coverageTrigger: call.coverageTrigger,
      customerType: call.customerType,
      requestKind: call.requestKind ?? 'unknown',
      urgency: call.urgency,
      safetyFlag: call.urgency === 'immediate_danger',
      outcome: call.outcome,
      bookableOpportunity: structured.bookableOpportunity,
      officeFollowUpRequired: structured.officeFollowUpRequired,
      workflowFailureCode: structured.workflowFailureCode,
      analysisEvidenceComplete: structured.analysisEvidenceComplete,
      workflowFailureEvidenceComplete: structured.workflowFailureEvidenceComplete,
      evidenceWithheldReason: legacySchema ? 'legacy_schema_v1'
        : structured.analysisEvidenceComplete ? null : 'structured_analysis_incomplete',
      notificationState: row.NOTIFICATION_STATE,
      valueEvidenceClass: valueEvidence.evidenceClass,
      valueMinorUnits: valueEvidence.valueMinorUnits,
      valueCurrency: valueEvidence.currency,
    });
  }).sort((left, right) => left.callStartedAt.localeCompare(right.callStartedAt));
  invariant(metrics.totalCallsHandled === deployment.handledCount
    && handledCallKeys.size === deployment.countedCallKeys.length
    && deployment.countedCallKeys.every((callKey) => handledCallKeys.has(callKey)),
    'REPORT_RECONCILIATION_REQUIRED', 'Handled-call identities require reconciliation.');
  const notificationStates = {};
  const notificationsByCallKey = new Map();
  for (const row of notificationRows) {
    invariant(!notificationsByCallKey.has(row.CALL_KEY)
      && callsByKey.has(row.CALL_KEY)
      && callsByKey.get(row.CALL_KEY).NOTIFICATION_STATE === row.STATUS,
    'REPORT_RECONCILIATION_REQUIRED', 'Notification state requires reconciliation.');
    notificationsByCallKey.set(row.CALL_KEY, row);
    notificationStates[row.STATUS] = (notificationStates[row.STATUS] || 0) + 1;
  }
  for (const row of callRows) invariant(
    (row.NOTIFICATION_STATE === null || row.NOTIFICATION_STATE === undefined)
      ? !notificationsByCallKey.has(row.CALL_KEY)
      : notificationsByCallKey.has(row.CALL_KEY),
    'REPORT_RECONCILIATION_REQUIRED', 'Call notification state requires reconciliation.',
  );
  const start = Date.parse(deployment.actualStartAt);
  const scheduledEnd = Date.parse(deployment.expiresAt);
  const stoppedAt = deployment.stoppedAt ? Date.parse(deployment.stoppedAt) : null;
  const observationBoundary = stoppedAt === null ? scheduledEnd : Math.min(stoppedAt, scheduledEnd);
  const observationEnd = Math.max(start, Math.min(asOfMs, observationBoundary));
  const observedCalendarDays = (observationEnd - start) / DAY_MS;
  const durationEvidenceComplete = metrics.totalCallsHandled > 0
    && handledDurationCallCount === metrics.totalCallsHandled;
  workflowFailureEvidenceComplete = metrics.totalCallsHandled > 0
    && workflowFailureEvidenceComplete;
  const structuredAnalysisComplete = metrics.totalCallsHandled > 0
    && structuredAnalysisEvidenceComplete;
  const durationWithheldCalls = metrics.totalCallsHandled - handledDurationCallCount;
  const bookableOpportunities = bookableEvidenceComplete
    ? reportCounts.bookableOpportunities : null;
  const officeFollowUpCalls = officeFollowUpEvidenceComplete
    ? reportCounts.officeFollowUpCalls : null;
  const observedWorkflowFailures = workflowFailureEvidenceComplete
    ? reportCounts.observedWorkflowFailures : null;
  const observedConnectedMinutes = handledDurationSeconds / 60;
  const projectionAvailable = durationEvidenceComplete && observedCalendarDays > 0;
  const expectedMonthlyConnectedMinutesMin = projectionAvailable
    ? roundTwo((observedConnectedMinutes / observedCalendarDays)
      * CONTRACT.reporting.monthly_min_calendar_days) : null;
  const expectedMonthlyConnectedMinutesMax = projectionAvailable
    ? roundTwo((observedConnectedMinutes / observedCalendarDays)
      * CONTRACT.reporting.monthly_max_calendar_days) : null;
  const actualAverageCallDurationSeconds = durationEvidenceComplete
    ? roundTwo(handledDurationSeconds / handledDurationCallCount) : null;
  const recommendationEvidence = reportCounts.qualifiedOpportunities
    + reportCounts.existingCustomerCalls
    + (officeFollowUpEvidenceComplete ? reportCounts.officeFollowUpCalls : 0);
  const recommendedPaidCoverage = recommendationEvidence > 0
    ? COVERAGE_MODE_TO_LABEL.get(deployment.coverageMode) : null;
  invariant(recommendedPaidCoverage !== undefined,
    'REPORT_DATA_INVALID', 'Recommended coverage mapping is unavailable.');
  const expiredAtAsOf = asOfMs >= scheduledEnd;
  const testEndReasonInternal = deployment.stopReason
    || (expiredAtAsOf ? 'seven_day_limit_reached' : null);
  // The control service preserves its exact rollback reason in durable state.
  // Both accepted reason sets map to the existing CRM/report labels.
  const testEndReason = testEndReasonInternal === null
    ? null : STOP_REASON_TO_CRM.get(testEndReasonInternal)
      || ROLLBACK_CONTROL_REASON_TO_CRM.get(testEndReasonInternal);
  invariant(testEndReasonInternal === null || testEndReason,
    'REPORT_DATA_INVALID', 'Test end reason mapping is unavailable.');
  const testEnd = deployment.stoppedAt || (expiredAtAsOf ? deployment.expiresAt : null);
  const sourceModifiedAt = new Date(Math.max(...[
    deployment.stoppedAt || deployment.actualStartAt,
    ...callRows.map((row) => row.UPDATED_AT),
    ...notificationRows.map((row) => row.UPDATED_AT),
  ].map((value) => {
    const parsed = Date.parse(value);
    invariant(Number.isFinite(parsed), 'REPORT_DATA_INVALID',
      'Report source watermark is invalid.');
    return parsed;
  }))).toISOString();
  const callsRemaining = Math.max(0, deployment.callLimit - deployment.handledCount);
  const limitReached = deployment.handledCount >= deployment.callLimit;
  const inFlightOvershoot = Math.max(0, deployment.handledCount - deployment.callLimit);
  const testProgress = Math.max(0, Math.min(1, (observationEnd - start) / (scheduledEnd - start)));
  const dataConfidenceNotes = [
    'Counts include only handled calls whose exact call-key set reconciles to the deployment.',
    durationEvidenceComplete
      ? `Duration evidence covers all ${metrics.totalCallsHandled} handled calls and uses Retell's authoritative duration_ms persisted in each canonical call.`
      : `Duration-based results are withheld because ${durationWithheldCalls} of ${metrics.totalCallsHandled} handled calls lack schema-v2 authoritative Retell duration evidence; no legacy duration is inferred.`,
    projectionAvailable
      ? `The connected-minute run-rate uses ${roundTwo(observedConnectedMinutes)} observed minutes across ${roundTwo(observedCalendarDays)} elapsed approved test days.`
      : 'Expected monthly connected minutes are unavailable until duration and elapsed-test evidence are complete.',
    recommendedPaidCoverage
      ? 'Recommended coverage reflects the approved coverage mode tested and requires observed qualified, existing-customer, or office-follow-up evidence.'
      : 'Recommended coverage is withheld because the report has insufficient opportunity or follow-up evidence.',
    `${structuredAnalysisComplete
      ? 'The expanded structured-analysis cohort is complete for every handled call.'
      : 'At least one handled call lacks the complete expanded structured-analysis cohort.'} ${workflowFailureEvidenceComplete
      ? 'Workflow-failure field-presence evidence is complete for every handled call.'
      : 'The workflow-failure total is withheld because at least one handled call lacks explicit workflow-failure field-presence evidence.'}`,
    legacySchemaCallsWithheld > 0
      ? `${legacySchemaCallsWithheld} handled legacy schema-v1 calls are preserved but marked withheld for unsupported duration or new structured evidence.`
      : 'All handled calls use the current canonical schema.',
    inFlightOvershoot > 0
      ? `${inFlightOvershoot} call(s) are reported as in-flight overshoot admitted before the stored limit became visible; this is not an exact concurrent-admission claim.`
      : 'No in-flight call-limit overshoot is present.',
    'Opportunity value remains source-qualified per call and is not converted into a generic revenue claim.',
  ];
  const report = Object.freeze({
    schemaVersion: 2,
    clientId: deployment.clientId,
    deploymentId: deployment.deploymentId,
    configurationVersion: deployment.configurationVersion,
    configurationVersionId: deployment.configurationVersionId,
    engagementType: deployment.engagementType,
    capabilityProfile: deployment.capabilityProfile,
    coverageMode: deployment.coverageMode,
    metrics: Object.freeze(metrics),
    notificationStates: Object.freeze(notificationStates),
    handledCallCount: deployment.handledCount,
    callLimit: deployment.callLimit,
    callLimitProgress: deployment.handledCount / deployment.callLimit,
    testStartedAt: deployment.actualStartAt,
    testExpiresAt: deployment.expiresAt,
    testPeriodProgress: testProgress,
    callsCaptured: metrics.totalCallsHandled,
    actualAverageCallDurationSeconds,
    ...reportCounts,
    bookableOpportunities,
    officeFollowUpCalls,
    observedWorkflowFailures,
    durationEvidenceComplete,
    structuredAnalysisComplete,
    workflowFailureEvidenceComplete,
    legacySchemaCallsWithheld,
    durationWithheldCalls,
    recommendedPaidCoverage,
    expectedMonthlyConnectedMinutesMin,
    expectedMonthlyConnectedMinutesMax,
    expectedMonthlyConnectedMinutesMethodology:
      CONTRACT.reporting.monthly_connected_minutes_methodology,
    testStart: deployment.actualStartAt,
    testEnd,
    testEndReason,
    sourceModifiedAt,
    sourceVersions,
    callsRemaining,
    limitReached,
    inFlightOvershoot,
    dataConfidenceNotes: Object.freeze(dataConfidenceNotes),
    calls: Object.freeze(calls),
  });
  let callDetails = null;
  if (includePrivateCallDetails) {
    invariant(typeof config.sourceRevision === 'string'
      && /^[a-f0-9]{40}$/.test(config.sourceRevision),
    'REPORT_DATA_INVALID', 'Private call detail source revision is invalid.');
    const keys = opaqueKeys(config, deployment.clientId, deployment.deploymentId);
    callDetails = Object.freeze({
      schemaVersion: 1,
      capturedAt: new Date(asOfMs).toISOString(),
      clientKey: keys.CLIENT_KEY,
      deploymentKey: keys.DEPLOYMENT_KEY,
      configurationVersionId: deployment.configurationVersionId,
      sourceRevision: config.sourceRevision,
      rows: Object.freeze(detailRows.sort((left, right) =>
        left.fact.STARTED_AT.localeCompare(right.fact.STARTED_AT)
          || left.fact.CALL_KEY.localeCompare(right.fact.CALL_KEY))),
    });
    // Brand only after every ownership, count, notification and period check
    // has completed against the same copied canonical row snapshot.
    clientCallDetailSnapshots.set(callDetails, Object.freeze(requestKinds));
  }
  let portalCallCandidates = null;
  if (includePortalCallCandidates) {
    invariant(['development', 'production'].includes(config.environment)
      && typeof config.sourceRevision === 'string' && /^[a-f0-9]{40}$/.test(config.sourceRevision)
      && Date.parse(sourceModifiedAt) <= asOfMs,
    'REPORT_DATA_INVALID', 'Portal call candidate source metadata is invalid.');
    portalCallCandidates = Object.freeze({
      schemaVersion: 1,
      environment: config.environment,
      observedAt: new Date(asOfMs).toISOString(),
      watermark: sourceModifiedAt,
      sourceRevision: config.sourceRevision,
      clientId: deployment.clientId,
      deploymentId: deployment.deploymentId,
      configurationVersion: deployment.configurationVersionId,
      items: Object.freeze(portalRows.sort((left, right) =>
        left.startedAt < right.startedAt ? 1 : left.startedAt > right.startedAt ? -1
          : left.callKey < right.callKey ? -1 : left.callKey > right.callKey ? 1 : 0)),
    });
  }
  return Object.freeze({ report, callDetails, portalCallCandidates, detail });
}

async function queryClientReport(store, config, clientId, deploymentId, asOfMs = Date.now()) {
  return (await queryClientReportSnapshot(store, config, clientId, deploymentId, asOfMs)).report;
}

/** Read private call descriptions for an owner-review draft, never Analytics.
 * The trusted store adapter is the authority; this function is not an input
 * validator for arbitrary caller-provided rows or a public reporting endpoint.
 */
async function queryClientCallDetails(store, config, clientId, deploymentId, asOfMs = Date.now()) {
  return (await queryClientReportSnapshot(
    store, config, clientId, deploymentId, asOfMs, true,
  )).callDetails;
}

/** Server-only minimized candidates, NOT a complete portal evidence receipt.
 * The existing trusted store can return truncated or changing reads. This path
 * cannot certify terminal pages, snapshot consistency, identity or authorization.
 * Never add complete=true to this result merely because this read succeeded.
 */
async function queryClientPortalCallCandidates(store, config, clientId, deploymentId, asOfMs) {
  return (await queryClientReportSnapshot(
    store, config, clientId, deploymentId, asOfMs, false, true,
  )).portalCallCandidates;
}

/** Server-only candidate for a single reviewed conversation. It carries no
 * text or authority. A protected adapter must still establish completeness. */
async function queryClientPortalConversationCandidate(store, config, clientId, deploymentId, asOfMs, callKey) {
  invariant(typeof callKey === 'string' && /^[a-f0-9]{64}$/.test(callKey),
    'REPORT_DATA_INVALID', 'A canonical call selector is required.');
  const { portalCallCandidates, detail } = await queryClientReportSnapshot(
    store, config, clientId, deploymentId, asOfMs, false, true, callKey,
  );
  return Object.freeze({ ...portalCallCandidates, detail });
}

function isClientCallDetails(snapshot) {
  return clientCallDetailSnapshots.has(snapshot);
}

function clientCallRequestKinds(snapshot) {
  return clientCallDetailSnapshots.get(snapshot) ?? null;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value).replaceAll('\r', ' ').replaceAll('\n', ' ')
    .replace(/[\u0000-\u0009\u000B\u000C\u000E-\u001F]/g, ' ');
  // Caller-supplied values are untrusted. Quoting alone does not stop spreadsheet
  // applications from executing cells beginning with a formula sigil.
  if (/^\s*[=+\-@]/.test(text)) text = `'${text}`;
  return /[",]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function reportToCsv(report) {
  invariant(report && Array.isArray(report.calls), 'REPORT_DATA_INVALID', 'Report is unavailable.');
  const columns = [
    'recordType', 'clientId', 'deploymentId', 'configurationVersionId',
    'configurationVersion', 'engagementType', 'capabilityProfile', 'coverageMode',
    'totalCallsHandled', 'potentialJobs', 'urgentPotentialJobs', 'existingCustomers', 'spam',
    'unsupportedCalls', 'outOfAreaCalls', 'otherCalls', 'unresolvedCalls',
    'notificationStates', 'handledCallCount', 'callLimit', 'callLimitProgress',
    'testStartedAt', 'testExpiresAt', 'testPeriodProgress',
    'callsCaptured', 'actualAverageCallDurationSeconds', 'qualifiedOpportunities',
    'existingCustomerCalls', 'outOfAreaOrWrongFitCalls', 'urgentRequests',
    'bookableOpportunities', 'officeFollowUpCalls', 'observedWorkflowFailures',
    'durationEvidenceComplete', 'structuredAnalysisComplete', 'workflowFailureEvidenceComplete',
    'legacySchemaCallsWithheld',
    'durationWithheldCalls',
    'recommendedPaidCoverage', 'expectedMonthlyConnectedMinutesMin',
    'expectedMonthlyConnectedMinutesMax', 'expectedMonthlyConnectedMinutesMethodology',
    'testStart', 'testEnd', 'testEndReason', 'callsRemaining', 'limitReached',
    'inFlightOvershoot',
    'dataConfidenceNotes',
    'correlationId', 'callStartedAt', 'callEndedAt', 'callDurationSeconds',
    'coverageTrigger', 'customerType', 'urgency', 'safetyFlag', 'outcome',
    'bookableOpportunity', 'officeFollowUpRequired', 'analysisEvidenceComplete',
    'evidenceWithheldReason', 'workflowFailureCode', 'notificationState', 'valueEvidenceClass',
    'valueMinorUnits', 'valueCurrency',
  ];
  const summary = {
    recordType: 'summary', clientId: report.clientId, deploymentId: report.deploymentId,
    configurationVersionId: report.configurationVersionId,
    configurationVersion: report.configurationVersion,
    engagementType: report.engagementType, capabilityProfile: report.capabilityProfile,
    coverageMode: report.coverageMode,
    ...report.metrics,
    notificationStates: JSON.stringify(Object.fromEntries(
      Object.entries(report.notificationStates || {}).sort(([left], [right]) => left.localeCompare(right)),
    )),
    handledCallCount: report.handledCallCount, callLimit: report.callLimit,
    callLimitProgress: report.callLimitProgress, testStartedAt: report.testStartedAt,
    testExpiresAt: report.testExpiresAt, testPeriodProgress: report.testPeriodProgress,
    callsCaptured: report.callsCaptured,
    actualAverageCallDurationSeconds: report.actualAverageCallDurationSeconds,
    qualifiedOpportunities: report.qualifiedOpportunities,
    existingCustomerCalls: report.existingCustomerCalls,
    outOfAreaOrWrongFitCalls: report.outOfAreaOrWrongFitCalls,
    urgentRequests: report.urgentRequests,
    bookableOpportunities: report.bookableOpportunities,
    officeFollowUpCalls: report.officeFollowUpCalls,
    observedWorkflowFailures: report.observedWorkflowFailures,
    durationEvidenceComplete: report.durationEvidenceComplete,
    structuredAnalysisComplete: report.structuredAnalysisComplete,
    workflowFailureEvidenceComplete: report.workflowFailureEvidenceComplete,
    legacySchemaCallsWithheld: report.legacySchemaCallsWithheld,
    durationWithheldCalls: report.durationWithheldCalls,
    recommendedPaidCoverage: report.recommendedPaidCoverage,
    expectedMonthlyConnectedMinutesMin: report.expectedMonthlyConnectedMinutesMin,
    expectedMonthlyConnectedMinutesMax: report.expectedMonthlyConnectedMinutesMax,
    expectedMonthlyConnectedMinutesMethodology: report.expectedMonthlyConnectedMinutesMethodology,
    testStart: report.testStart, testEnd: report.testEnd, testEndReason: report.testEndReason,
    callsRemaining: report.callsRemaining, limitReached: report.limitReached,
    inFlightOvershoot: report.inFlightOvershoot,
    dataConfidenceNotes: JSON.stringify(report.dataConfidenceNotes || []),
  };
  const calls = report.calls.map((call) => ({
    recordType: 'call', clientId: report.clientId, deploymentId: report.deploymentId,
    configurationVersionId: report.configurationVersionId,
    configurationVersion: report.configurationVersion,
    engagementType: report.engagementType, capabilityProfile: report.capabilityProfile, ...call,
  }));
  return [columns.join(','), summary, ...calls]
    .map((row) => typeof row === 'string' ? row : columns.map((column) => csvCell(row[column])).join(','))
    .join('\r\n');
}

module.exports = { queryClientPortalCallCandidates, queryClientReport, queryClientCallDetails, isClientCallDetails,
  queryClientPortalConversationCandidate,
  clientCallRequestKinds, telnyxDraftRequestKinds,
  telnyxCheckpointProjection, telnyxDraftSnapshot, isTelnyxDraftDetails, telnyxDraftCallbackRequests,
  telnyxDraftOfficeReceipts, reportToCsv, csvCell };
