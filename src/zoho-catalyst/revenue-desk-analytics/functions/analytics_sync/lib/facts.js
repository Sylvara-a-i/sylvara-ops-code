'use strict';

const crypto = require('node:crypto');
const { invariant } = require('./errors');
const { RECORD_TYPES, REVISION_PATTERN } = require('./config');

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const FULL_FACT_VERIFIED = 'FullFactVerifiedV1';
const OUTBOX_SYNC_STATUSES = new Set([
  'Pending', 'Claimed', 'Submitted', 'RetryRequired', 'ReconciliationRequired',
  'CheckpointPending', 'Succeeded', 'TerminalFailure',
]);
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_ENUM = /^[a-z][a-z0-9_]{0,63}$/;
const ISO_UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{3})?Z$/;
const DATE_UTC = /^\d{4}-\d{2}-\d{2}$/;
const FORBIDDEN_KEY = /(phone|email|name|address|transcript|recording|audio|secret|token|prompt|summary|payload|url)/i;
const LEASE_PROOF_COLUMN = 'LEASE_' + 'TOKEN';
const COMMON = Object.freeze({
  SCHEMA_VERSION: 'one', METRIC_VERSION: 'identifier', RECORD_KEY: 'hash', CLIENT_KEY: 'hash',
  DEPLOYMENT_KEY: 'hash', CONFIGURATION_VERSION: 'identifier', ENGAGEMENT_TYPE: 'engagement',
  ENVIRONMENT: 'environment', SOURCE_MODIFIED_AT: 'time', SOURCE_REVISION: 'revision',
});
const PRETEST_FIELDS = Object.freeze({
  PRETEST_BASELINE_PRESENT: 'optional_boolean', PRETEST_CAPTURED_AT: 'optional_time',
  PRETEST_SOURCE_MODIFIED_AT: 'optional_time', PRETEST_PERIOD_START_AT: 'optional_time',
  PRETEST_PERIOD_END_AT: 'optional_time', PRETEST_EVIDENCE_CLASS: 'optional_baseline_evidence',
  PRETEST_CURRENCY: 'optional_currency', PRETEST_CURRENT_CALL_HANDLING: 'optional_baseline_handling',
  PRETEST_MONTHLY_INBOUND_CALLS: 'optional_nonnegative',
  PRETEST_MONTHLY_INBOUND_CALL_BAND: 'optional_baseline_monthly_band',
  PRETEST_AFTER_HOURS_CALL_BAND: 'optional_baseline_after_hours_band',
  PRETEST_AFTER_HOURS_CALL_SHARE_HUNDREDTHS: 'optional_nonnegative',
  PRETEST_ESTIMATED_UNANSWERED_RATE_HUNDREDTHS: 'optional_nonnegative',
  PRETEST_AVERAGE_JOB_VALUE_MINOR_UNITS: 'optional_nonnegative',
  PRETEST_AVERAGE_JOB_VALUE_BAND: 'optional_baseline_job_band',
  PRETEST_MONTHLY_ANSWERING_COST_MINOR_UNITS: 'optional_nonnegative',
});
const BASELINE_CHOICES = Object.freeze({
  baseline_evidence: new Set(['customer_supplied_estimate', 'verified_business_records']),
  baseline_handling: new Set(['Office Staff / Dispatcher', 'Owner / Technician Cell', 'Voicemail',
    'Phone Menu / IVR', 'Human Answering Service', 'Existing AI Receptionist', 'Mixed', 'Unknown']),
  baseline_monthly_band: new Set(['Under 20', '20-49', '50-99', '100-249', '250+', 'Unknown']),
  baseline_after_hours_band: new Set(['None', '1-9', '10-24', '25-49', '50+', 'Unknown']),
  baseline_job_band: new Set(['Under $250', '$250-$499', '$500-$999', '$1,000-$2,499', '$2,500+', 'Unknown']),
});
const TYPE_FIELDS = Object.freeze({
  deployment: Object.freeze({
    CAPABILITY_PROFILE: 'enum', PLAN_TIER: 'enum', DEPLOYMENT_STATUS: 'enum',
    GO_LIVE_APPROVAL_STATUS: 'enum', LIMIT_POLICY: 'enum', BILLING_MODE: 'enum',
    COVERAGE_MODE: 'optional_enum', HANDLED_COUNT: 'nonnegative', CALL_LIMIT: 'positive',
    ACTUAL_START_AT: 'time', EXPIRES_AT: 'time', STOPPED_AT: 'optional_time',
    STOP_REASON: 'optional_enum', ...PRETEST_FIELDS,
  }),
  call: Object.freeze({
    CALL_KEY: 'hash', STARTED_AT: 'time', ENDED_AT: 'optional_time',
    DURATION_SECONDS: 'optional_nonnegative', DURATION_MILLISECONDS: 'optional_nonnegative',
    CALL_STATUS: 'enum', OUTCOME: 'enum',
    URGENCY_CLASS: 'optional_enum', COVERAGE_MODE: 'optional_enum', HANDLED_RECORDED: 'boolean',
    BOOKABLE_OPPORTUNITY: 'optional_boolean', OFFICE_FOLLOW_UP_REQUIRED: 'optional_boolean',
    WORKFLOW_FAILURE_CODE: 'optional_enum', NOTIFICATION_STATE: 'optional_enum',
    VALUE_EVIDENCE_CLASS: 'optional_enum', VALUE_MINOR_UNITS: 'optional_nonnegative',
    VALUE_CURRENCY: 'optional_currency',
  }),
  daily_metric: Object.freeze({
    REPORTING_DATE_UTC: 'date', TOTAL_CALLS_HANDLED: 'nonnegative',
    QUALIFIED_OPPORTUNITIES: 'nonnegative', URGENT_REQUESTS: 'nonnegative',
    EXISTING_CUSTOMER_CALLS: 'nonnegative', WRONG_FIT_CALLS: 'nonnegative',
    SPAM_CALLS: 'nonnegative', UNRESOLVED_CALLS: 'nonnegative',
    GENERAL_INQUIRY_CALLS: 'optional_nonnegative', PRIVACY_STOP_CALLS: 'optional_nonnegative',
    BOOKABLE_OPPORTUNITIES: 'optional_nonnegative', OFFICE_FOLLOW_UP_CALLS: 'optional_nonnegative',
  }),
  final_test_result: Object.freeze({
    TEST_STARTED_AT: 'time', TEST_ENDED_AT: 'time', TEST_END_REASON: 'enum',
    CALLS_CAPTURED: 'nonnegative', CALL_LIMIT: 'positive', QUALIFIED_OPPORTUNITIES: 'nonnegative',
    URGENT_REQUESTS: 'nonnegative', EXISTING_CUSTOMER_CALLS: 'nonnegative',
    WRONG_FIT_CALLS: 'nonnegative', BOOKABLE_OPPORTUNITIES: 'optional_nonnegative',
    OFFICE_FOLLOW_UP_CALLS: 'optional_nonnegative', DURATION_EVIDENCE_COMPLETE: 'boolean',
    ANALYSIS_EVIDENCE_COMPLETE: 'boolean',
    ACTUAL_AVERAGE_CALL_DURATION_MILLISECONDS: 'optional_nonnegative',
    EXPECTED_MONTHLY_CONNECTED_MINUTES_MIN_HUNDREDTHS: 'optional_nonnegative',
    EXPECTED_MONTHLY_CONNECTED_MINUTES_MAX_HUNDREDTHS: 'optional_nonnegative',
    MONTHLY_MINUTES_METHODOLOGY_ID: 'optional_identifier',
    OBSERVED_WORKFLOW_FAILURES: 'optional_nonnegative',
    WORKFLOW_FAILURE_EVIDENCE_COMPLETE: 'optional_boolean',
    DURATION_WITHHELD_CALLS: 'optional_nonnegative',
    LEGACY_SCHEMA_CALLS_WITHHELD: 'optional_nonnegative',
    RECOMMENDED_COVERAGE_MODE: 'optional_enum', IN_FLIGHT_OVERSHOOT: 'optional_nonnegative',
  }),
  conversion_status: Object.freeze({
    CRM_CONVERSION_STATUS: 'enum', BILLING_CONVERSION_STATUS: 'enum',
    RESULTS_REVIEW_STATUS: 'enum', PAID_ACCEPTANCE_STATUS: 'enum',
    TARGET_ENGAGEMENT_TYPE: 'engagement',
  }),
});

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalJson(value) {
  invariant(value && typeof value === 'object' && !Array.isArray(value),
    'FACT_INVALID', 'Analytics fact must be a flat object.');
  const ordered = {};
  for (const key of Object.keys(value).sort()) ordered[key] = value[key];
  return JSON.stringify(ordered);
}

function present(value) {
  return value !== null && value !== undefined;
}

function validateValue(kind, value, field) {
  const optional = kind.startsWith('optional_');
  const base = optional ? kind.slice('optional_'.length) : kind;
  if (!present(value)) {
    invariant(optional, 'FACT_INVALID', `Analytics fact field ${field} is required.`);
    return null;
  }
  if (base === 'one') invariant(value === 1, 'FACT_INVALID', `${field} must equal 1.`);
  else if (base === 'hash') invariant(typeof value === 'string' && HASH_PATTERN.test(value),
    'FACT_INVALID', `${field} must be an opaque SHA-256 key.`);
  else if (base === 'identifier') invariant(typeof value === 'string' && SAFE_IDENTIFIER.test(value),
    'FACT_INVALID', `${field} is not a safe identifier.`);
  else if (base === 'enum') invariant(typeof value === 'string' && SAFE_ENUM.test(value),
    'FACT_INVALID', `${field} is not a safe enum.`);
  else if (base === 'engagement') invariant(value === 'free_test' || value === 'paid_service',
    'FACT_INVALID', 'Engagement type is invalid.');
  else if (base === 'environment') invariant(value === 'development' || value === 'production',
    'FACT_INVALID', 'Fact environment is invalid.');
  else if (base === 'revision') invariant(typeof value === 'string' && REVISION_PATTERN.test(value),
    'FACT_INVALID', 'Fact source revision is invalid.');
  else if (base === 'time') {
    const match = typeof value === 'string' ? ISO_UTC.exec(value) : null;
    const parsed = match ? new Date(value) : null;
    const expected = match ? `${match[1]}${match[2] || '.000'}Z` : null;
    invariant(parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString() === expected,
      'FACT_INVALID', `${field} is not a UTC timestamp.`);
    return expected;
  }
  else if (base === 'date') invariant(typeof value === 'string' && DATE_UTC.test(value),
    'FACT_INVALID', `${field} is not a UTC date.`);
  else if (base === 'boolean') invariant(typeof value === 'boolean',
    'FACT_INVALID', `${field} must be Boolean.`);
  else if (base === 'nonnegative') invariant(Number.isSafeInteger(value) && value >= 0,
    'FACT_INVALID', `${field} must be a nonnegative integer.`);
  else if (base === 'positive') invariant(Number.isSafeInteger(value) && value > 0,
    'FACT_INVALID', `${field} must be a positive integer.`);
  else if (base === 'currency') invariant(typeof value === 'string' && /^[A-Z]{3}$/.test(value),
    'FACT_INVALID', `${field} must be an ISO currency code.`);
  else if (Object.hasOwn(BASELINE_CHOICES, base)) invariant(BASELINE_CHOICES[base].has(value),
    'FACT_INVALID', `${field} is not an approved baseline choice.`);
  else invariant(false, 'FACT_INVALID', `Unknown fact validator for ${field}.`);
  return value;
}

function minimizeFact(recordType, candidate) {
  invariant(RECORD_TYPES.includes(recordType), 'FACT_INVALID', 'Analytics record type is invalid.');
  invariant(candidate && typeof candidate === 'object' && !Array.isArray(candidate),
    'FACT_INVALID', 'Analytics fact must be an object.');
  const contract = { ...COMMON, ...TYPE_FIELDS[recordType] };
  const keys = Object.keys(candidate);
  invariant(keys.every((key) => Object.hasOwn(contract, key) && !FORBIDDEN_KEY.test(key)),
    'FACT_PRIVACY_VIOLATION', 'Analytics fact contains an unapproved or sensitive field.');
  const result = {};
  for (const [field, kind] of Object.entries(contract)) {
    const value = validateValue(kind, candidate[field], field);
    if (value !== null) result[field] = value;
  }
  if (recordType === 'deployment' && Object.keys(PRETEST_FIELDS).some((field) => present(result[field]))) {
    invariant(result.PRETEST_BASELINE_PRESENT === true
      && ['PRETEST_CAPTURED_AT', 'PRETEST_SOURCE_MODIFIED_AT', 'PRETEST_PERIOD_START_AT',
        'PRETEST_PERIOD_END_AT', 'PRETEST_EVIDENCE_CLASS'].every((field) => present(result[field]))
      && result.ENGAGEMENT_TYPE === 'free_test' && result.ENVIRONMENT === 'development'
      && ['after_hours_only', 'no_answer_overflow_only', 'after_hours_and_overflow'].includes(result.COVERAGE_MODE),
    'FACT_INVALID', 'Deployment baseline metadata is incomplete.');
    invariant(result.PRETEST_SOURCE_MODIFIED_AT <= result.PRETEST_CAPTURED_AT
      && result.PRETEST_PERIOD_START_AT < result.PRETEST_PERIOD_END_AT
      && result.PRETEST_PERIOD_END_AT <= result.PRETEST_CAPTURED_AT
      && result.PRETEST_CAPTURED_AT <= result.ACTUAL_START_AT,
    'FACT_INVALID', 'Deployment baseline timing is invalid.');
    for (const [field, maximum] of [
      ['PRETEST_MONTHLY_INBOUND_CALLS', 999999999],
      ['PRETEST_AFTER_HOURS_CALL_SHARE_HUNDREDTHS', 10000],
      ['PRETEST_ESTIMATED_UNANSWERED_RATE_HUNDREDTHS', 10000],
      ['PRETEST_AVERAGE_JOB_VALUE_MINOR_UNITS', 99999999999],
      ['PRETEST_MONTHLY_ANSWERING_COST_MINOR_UNITS', 99999999999],
    ]) invariant(!present(result[field]) || result[field] <= maximum,
      'FACT_INVALID', 'Deployment baseline numeric value is invalid.');
    const hasAmount = present(result.PRETEST_AVERAGE_JOB_VALUE_MINOR_UNITS)
      || present(result.PRETEST_MONTHLY_ANSWERING_COST_MINOR_UNITS);
    invariant(hasAmount ? result.PRETEST_CURRENCY === 'USD' : !present(result.PRETEST_CURRENCY),
      'FACT_INVALID', 'Deployment baseline currency evidence is invalid.');
  }
  if (recordType === 'call') invariant(result.CALL_KEY === result.RECORD_KEY,
    'FACT_INVALID', 'Call record key must equal the opaque call key.');
  if (recordType === 'call' && present(result.DURATION_SECONDS)
    && present(result.DURATION_MILLISECONDS)) {
    invariant(result.DURATION_SECONDS * 1000 === result.DURATION_MILLISECONDS,
      'FACT_INVALID', 'Call duration units conflict.');
  }
  if (recordType === 'final_test_result') {
    // These fields are additive: old immutable rows stay valid and are never
    // enriched on read. New evidence may not manufacture availability.
    invariant(!present(result.ACTUAL_AVERAGE_CALL_DURATION_MILLISECONDS)
      || result.DURATION_EVIDENCE_COMPLETE === true,
    'FACT_INVALID', 'Final duration evidence is incomplete.');
    invariant(!present(result.OBSERVED_WORKFLOW_FAILURES)
      || result.WORKFLOW_FAILURE_EVIDENCE_COMPLETE === true,
    'FACT_INVALID', 'Final workflow-failure evidence is incomplete.');
    const hasMinimum = present(result.EXPECTED_MONTHLY_CONNECTED_MINUTES_MIN_HUNDREDTHS);
    const hasMaximum = present(result.EXPECTED_MONTHLY_CONNECTED_MINUTES_MAX_HUNDREDTHS);
    const hasMethod = present(result.MONTHLY_MINUTES_METHODOLOGY_ID);
    invariant(hasMinimum === hasMaximum && hasMaximum === hasMethod,
      'FACT_INVALID', 'Final minute projection is incomplete.');
    if (hasMinimum) invariant(result.DURATION_EVIDENCE_COMPLETE === true
      && result.EXPECTED_MONTHLY_CONNECTED_MINUTES_MIN_HUNDREDTHS <= result.EXPECTED_MONTHLY_CONNECTED_MINUTES_MAX_HUNDREDTHS
      && result.MONTHLY_MINUTES_METHODOLOGY_ID === 'retell_duration_elapsed_calendar_run_rate_v1',
    'FACT_INVALID', 'Final minute projection evidence is invalid.');
    if (present(result.RECOMMENDED_COVERAGE_MODE)) invariant(
      ['after_hours_only', 'no_answer_overflow_only', 'after_hours_and_overflow'].includes(result.RECOMMENDED_COVERAGE_MODE),
      'FACT_INVALID', 'Final coverage recommendation is not a supported route.');
  }
  if (recordType === 'conversion_status') invariant(
    result.ENGAGEMENT_TYPE === 'free_test' && result.TARGET_ENGAGEMENT_TYPE === 'paid_service',
    'FACT_INVALID',
    'Conversion status must preserve the free-test origin and identify paid service as the target.',
  );
  invariant(result.SOURCE_MODIFIED_AT >= (result.STARTED_AT || result.ACTUAL_START_AT
    || result.TEST_STARTED_AT || `${result.REPORTING_DATE_UTC || '0000-00-00'}T00:00:00.000Z`),
  'FACT_INVALID', 'Fact source watermark precedes its source record.');
  const encoded = canonicalJson(result);
  invariant(Buffer.byteLength(encoded, 'utf8') <= 9000,
    'FACT_INVALID', 'Analytics fact exceeds the approved size.');
  return Object.freeze(result);
}

function outboxKeyFromMinimized(recordType, fact) {
  return sha256([
    'analytics-provider-version-v1', recordType, fact.ENVIRONMENT,
    fact.CLIENT_KEY, fact.DEPLOYMENT_KEY, fact.RECORD_KEY, fact.SOURCE_MODIFIED_AT,
  ].join('\0'));
}

function outboxKey(recordType, fact) {
  return outboxKeyFromMinimized(recordType, minimizeFact(recordType, fact));
}

function sourceDateUtc(recordType, fact) {
  if (recordType === 'call') return fact.STARTED_AT.slice(0, 10);
  if (recordType === 'daily_metric') return fact.REPORTING_DATE_UTC;
  return fact.SOURCE_MODIFIED_AT.slice(0, 10);
}

function createOutboxRow(recordType, fact, createdAt) {
  const minimized = minimizeFact(recordType, fact);
  const normalizedCreatedAt = validateValue('time', createdAt, 'CREATED_AT');
  const payloadJson = canonicalJson(minimized);
  return Object.freeze({
    OUTBOX_KEY: outboxKeyFromMinimized(recordType, minimized),
    ROW_SCHEMA_VERSION: 2,
    RECORD_TYPE: recordType,
    RECORD_KEY: minimized.RECORD_KEY,
    CLIENT_KEY: minimized.CLIENT_KEY,
    DEPLOYMENT_KEY: minimized.DEPLOYMENT_KEY,
    CONFIGURATION_VERSION: minimized.CONFIGURATION_VERSION,
    ENGAGEMENT_TYPE: minimized.ENGAGEMENT_TYPE,
    ENVIRONMENT: minimized.ENVIRONMENT,
    PAYLOAD_JSON: payloadJson,
    PAYLOAD_HASH: sha256(payloadJson),
    METRIC_VERSION: minimized.METRIC_VERSION,
    SOURCE_MODIFIED_AT: minimized.SOURCE_MODIFIED_AT,
    SOURCE_DATE_UTC: sourceDateUtc(recordType, minimized),
    SYNC_STATUS: 'Pending',
    BATCH_KEY: null,
    ATTEMPT_COUNT: 0,
    CLAIM_COUNT: 0,
    POLL_COUNT: 0,
    NEXT_ATTEMPT_AT: normalizedCreatedAt,
    LEASE_OWNER: null,
    [LEASE_PROOF_COLUMN]: null,
    LEASE_EXPIRES_AT: null,
    FENCE_VERSION: 0,
    PROVIDER_JOB_ID: null,
    PROVIDER_STATE: null,
    EXPECTED_ROW_COUNT: null,
    ACCEPTED_ROW_COUNT: null,
    REJECTED_ROW_COUNT: null,
    READBACK_JOB_ID: null,
    READBACK_ROW_COUNT: null,
    READBACK_WATERMARK: null,
    LAST_ERROR_CODE: null,
    LAST_ATTEMPT_AT: null,
    SUBMITTED_AT: null,
    RECONCILED_AT: null,
    CREATED_AT: normalizedCreatedAt,
    UPDATED_AT: normalizedCreatedAt,
    SOURCE_REVISION: minimized.SOURCE_REVISION,
  });
}

function integer(value, field) {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  invariant(Number.isSafeInteger(parsed) && parsed >= 0, 'OUTBOX_INVALID', `${field} is invalid.`);
  return parsed;
}

function isOutboxSyncStatus(status) {
  return OUTBOX_SYNC_STATUSES.has(status);
}

function parseOutboxRow(row, environment) {
  invariant(row && typeof row === 'object' && !Array.isArray(row),
    'OUTBOX_INVALID', 'Analytics outbox row is invalid.');
  invariant(row.ENVIRONMENT === environment, 'ENVIRONMENT_CONFLICT',
    'Analytics outbox row crosses environment isolation.');
  let candidate;
  try {
    candidate = JSON.parse(row.PAYLOAD_JSON);
  } catch {
    invariant(false, 'OUTBOX_INVALID', 'Analytics outbox payload is invalid JSON.');
  }
  const fact = minimizeFact(row.RECORD_TYPE, candidate);
  const payloadJson = canonicalJson(fact);
  invariant(row.PAYLOAD_JSON === payloadJson && row.PAYLOAD_HASH === sha256(payloadJson)
    && row.OUTBOX_KEY === outboxKeyFromMinimized(row.RECORD_TYPE, fact),
  'DURABLE_IDEMPOTENCY_CONFLICT', 'Analytics outbox payload binding conflicts.');
  for (const [column, field] of [
    ['RECORD_KEY', 'RECORD_KEY'], ['CLIENT_KEY', 'CLIENT_KEY'],
    ['DEPLOYMENT_KEY', 'DEPLOYMENT_KEY'], ['CONFIGURATION_VERSION', 'CONFIGURATION_VERSION'],
    ['ENGAGEMENT_TYPE', 'ENGAGEMENT_TYPE'], ['ENVIRONMENT', 'ENVIRONMENT'],
    ['METRIC_VERSION', 'METRIC_VERSION'], ['SOURCE_MODIFIED_AT', 'SOURCE_MODIFIED_AT'],
    ['SOURCE_REVISION', 'SOURCE_REVISION'],
  ]) invariant(row[column] === fact[field], 'DURABLE_IDEMPOTENCY_CONFLICT',
    'Analytics outbox ownership binding conflicts.');
  invariant(row.SOURCE_DATE_UTC === sourceDateUtc(row.RECORD_TYPE, fact),
    'DURABLE_IDEMPOTENCY_CONFLICT', 'Analytics outbox source-date binding conflicts.');
  invariant(Number(row.ROW_SCHEMA_VERSION) === 2, 'LEGACY_ROW_BLOCKED',
    'Analytics sync may claim only additive v2 outbox rows.');
  for (const field of ['NEXT_ATTEMPT_AT', 'CREATED_AT', 'UPDATED_AT']) {
    validateValue('time', row[field], field);
  }
  invariant(isOutboxSyncStatus(row.SYNC_STATUS), 'OUTBOX_INVALID',
    'Analytics outbox sync status is invalid.');
  const optionalInteger = (column) => row[column] === null || row[column] === undefined
    ? null : integer(row[column], column);
  return Object.freeze({
    ...row,
    ATTEMPT_COUNT: integer(row.ATTEMPT_COUNT, 'ATTEMPT_COUNT'),
    CLAIM_COUNT: integer(row.CLAIM_COUNT, 'CLAIM_COUNT'),
    POLL_COUNT: integer(row.POLL_COUNT, 'POLL_COUNT'),
    FENCE_VERSION: integer(row.FENCE_VERSION, 'FENCE_VERSION'),
    EXPECTED_ROW_COUNT: optionalInteger('EXPECTED_ROW_COUNT'),
    ACCEPTED_ROW_COUNT: optionalInteger('ACCEPTED_ROW_COUNT'),
    REJECTED_ROW_COUNT: optionalInteger('REJECTED_ROW_COUNT'),
    READBACK_ROW_COUNT: optionalInteger('READBACK_ROW_COUNT'),
    fact,
  });
}

function targetRow(parsed) {
  return Object.freeze({ ...parsed.fact, PAYLOAD_HASH: parsed.PAYLOAD_HASH });
}

// Select the same minimized fields we write, including optional columns.
// Omitting those could hide stale values left behind by a correction.
function readbackColumns(recordType) {
  invariant(RECORD_TYPES.includes(recordType), 'ANALYTICS_TARGET_INVALID',
    'Analytics record type is invalid.');
  return [...Object.keys(COMMON), 'PAYLOAD_HASH', ...Object.keys(TYPE_FIELDS[recordType])];
}

// Zoho's table creation API calls temporal columns DATE. The Development
// metadata reader reports DATE_AS_DATE. A matching type cannot establish
// timestamp precision, which is verified independently on exported facts.
function matchesTargetColumns(recordType, columns) {
  const expected = new Set(readbackColumns(recordType));
  if (!Array.isArray(columns) || columns.length !== expected.size) return false;
  const fields = { ...COMMON, PAYLOAD_HASH: 'hash', ...TYPE_FIELDS[recordType] };
  for (const column of columns) {
    if (!expected.delete(column?.columnName) || column.isHidden !== false || column.isPIIColumn !== false
      || column.isNullable !== true || !['', null].includes(column.defaultValue)) return false;
    const kind = fields[column.columnName].replace(/^optional_/, '');
    const type = ['one', 'nonnegative', 'positive'].includes(kind) ? 'NUMBER'
      : ['date', 'time'].includes(kind) ? 'DATE_AS_DATE'
        : kind === 'boolean' ? 'BOOLEAN' : 'PLAIN';
    if (column.dataType !== type) return false;
  }
  return expected.size === 0;
}

function verifiedTargetRow(recordType, row) {
  const fields = { ...COMMON, ...TYPE_FIELDS[recordType] };
  const decoded = {};
  for (const [field, kind] of Object.entries(fields)) {
    const base = kind.replace(/^optional_/, '');
    let value = row[field];
    if (value !== null) {
      // Accept canonical scalar text as well as typed JSON. Do not infer a
      // missing timezone, millisecond precision, empty string, or locale.
      if (base === 'time') invariant(typeof value === 'string' && /\.\d{3}Z$/.test(value),
        'FACT_INVALID', 'Stored timestamp must preserve UTC milliseconds.');
      if (base === 'date') invariant(typeof value === 'string' && DATE_UTC.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value,
      'FACT_INVALID', 'Stored date is invalid.');
      if (base === 'boolean' && (value === 'true' || value === 'false')) value = value === 'true';
      if (['one', 'positive', 'nonnegative'].includes(base) && typeof value === 'string'
        && /^(?:0|[1-9]\d{0,15})$/.test(value)) value = Number(value);
    }
    decoded[field] = value;
  }
  const fact = minimizeFact(recordType, decoded);
  const hash = sha256(canonicalJson(fact));
  invariant(hash === row.PAYLOAD_HASH, 'FACT_INVALID', 'Stored Analytics values disagree with their digest.');
  return Object.freeze({ ...fact, PAYLOAD_HASH: hash });
}

/** Reconstruct only client-safe baseline context from an attested deployment fact.
 * Omitted optional metrics mean unknown; the presence/provenance group is what
 * distinguishes that state from an older deployment with no captured baseline.
 */
function deploymentReportBaseline(candidate) {
  const fact = minimizeFact('deployment', candidate);
  if (fact.PRETEST_BASELINE_PRESENT !== true) return null;
  return Object.freeze({
    capturedAt: fact.PRETEST_CAPTURED_AT, sourceModifiedAt: fact.PRETEST_SOURCE_MODIFIED_AT,
    sourcePeriod: Object.freeze({ start: fact.PRETEST_PERIOD_START_AT, end: fact.PRETEST_PERIOD_END_AT }),
    evidenceClass: fact.PRETEST_EVIDENCE_CLASS, currency: fact.PRETEST_CURRENCY ?? null,
    comparisonStatus: 'context_only_not_before_after_proof',
    values: Object.freeze({
      currentCallHandling: fact.PRETEST_CURRENT_CALL_HANDLING ?? null,
      monthlyInboundCalls: fact.PRETEST_MONTHLY_INBOUND_CALLS ?? null,
      monthlyInboundCallBand: fact.PRETEST_MONTHLY_INBOUND_CALL_BAND ?? null,
      afterHoursCallBand: fact.PRETEST_AFTER_HOURS_CALL_BAND ?? null,
      afterHoursCallShare: fact.PRETEST_AFTER_HOURS_CALL_SHARE_HUNDREDTHS === undefined
        ? null : fact.PRETEST_AFTER_HOURS_CALL_SHARE_HUNDREDTHS / 100,
      estimatedUnansweredCallRate: fact.PRETEST_ESTIMATED_UNANSWERED_RATE_HUNDREDTHS === undefined
        ? null : fact.PRETEST_ESTIMATED_UNANSWERED_RATE_HUNDREDTHS / 100,
      averageJobValueMinorUnits: fact.PRETEST_AVERAGE_JOB_VALUE_MINOR_UNITS ?? null,
      averageJobValueBand: fact.PRETEST_AVERAGE_JOB_VALUE_BAND ?? null,
      currentMonthlyAnsweringCostMinorUnits: fact.PRETEST_MONTHLY_ANSWERING_COST_MINOR_UNITS ?? null,
    }),
  });
}

function sameLegacyDailyMetricVersion(actual, expected) {
  if (actual?.RECORD_TYPE !== 'daily_metric' || expected?.RECORD_TYPE !== 'daily_metric') return false;
  try {
    const oldFact = parseOutboxRow(actual, 'development').fact;
    const nextFact = { ...parseOutboxRow(expected, 'development').fact };
    const missing = ['GENERAL_INQUIRY_CALLS', 'PRIVACY_STOP_CALLS']
      .filter((field) => !Object.hasOwn(oldFact, field) && Object.hasOwn(nextFact, field));
    if (missing.length === 0) return false;
    for (const field of missing) delete nextFact[field];
    // A crash may resume after a previous release already inserted this day.
    // Preserve its exact historical shape; additions are not a correction to
    // an existing immutable source watermark and must not trigger another import.
    return canonicalJson(nextFact) === actual.PAYLOAD_JSON;
  } catch {
    return false;
  }
}

function makeBatchKey(rows) {
  invariant(Array.isArray(rows) && rows.length > 0, 'OUTBOX_INVALID', 'Analytics batch is empty.');
  const first = rows[0];
  const keys = rows.map((row) => row.OUTBOX_KEY).sort();
  const ordinal = Math.max(...rows.map((row) => Number(row.ATTEMPT_COUNT))) + 1;
  return sha256(`analytics-batch-v1\0${first.ENVIRONMENT}\0${first.RECORD_TYPE}\0${ordinal}\0${keys.join(',')}`);
}

function checkpointKey(row) {
  return sha256(['analytics-checkpoint-v2', row.ENVIRONMENT, row.RECORD_TYPE,
    row.CLIENT_KEY, row.DEPLOYMENT_KEY].join('\0'));
}

function checkpointRow(last, targetTableAlias, nowIso, staleAfterIso) {
  return Object.freeze({
    CHECKPOINT_KEY: checkpointKey(last),
    ROW_SCHEMA_VERSION: 2,
    RECORD_TYPE: last.RECORD_TYPE,
    TARGET_TABLE_ALIAS: targetTableAlias,
    CLIENT_KEY: last.CLIENT_KEY,
    DEPLOYMENT_KEY: last.DEPLOYMENT_KEY,
    ENVIRONMENT: last.ENVIRONMENT,
    LAST_SOURCE_MODIFIED_AT: last.SOURCE_MODIFIED_AT,
    LAST_RECORD_KEY: last.RECORD_KEY,
    PROVIDER_WATERMARK: last.SOURCE_MODIFIED_AT,
    LAST_PROVIDER_JOB_ID: last.PROVIDER_JOB_ID,
    LAST_ACCEPTED_ROW_COUNT: last.ACCEPTED_ROW_COUNT,
    LAST_REJECTED_ROW_COUNT: last.REJECTED_ROW_COUNT,
    STATUS: 'Healthy',
    STALE_AFTER_AT: staleAfterIso,
    LAST_ERROR_CODE: null,
    LAST_SYNC_AT: nowIso,
    LAST_RECONCILED_AT: nowIso,
    CREATED_AT: nowIso,
    UPDATED_AT: nowIso,
    SOURCE_REVISION: last.SOURCE_REVISION,
    METRIC_VERSION: last.METRIC_VERSION,
  });
}

function compareWatermark(left, right) {
  return left.SOURCE_MODIFIED_AT.localeCompare(right.SOURCE_MODIFIED_AT)
    || left.RECORD_KEY.localeCompare(right.RECORD_KEY);
}

module.exports = {
  FULL_FACT_VERIFIED,
  canonicalJson, checkpointKey, checkpointRow, compareWatermark, createOutboxRow,
  isOutboxSyncStatus, makeBatchKey, minimizeFact, outboxKey, parseOutboxRow,
  sha256, sourceDateUtc, targetRow, readbackColumns, verifiedTargetRow, matchesTargetColumns,
  sameLegacyDailyMetricVersion,
  PRETEST_FIELDS, deploymentReportBaseline,
};
