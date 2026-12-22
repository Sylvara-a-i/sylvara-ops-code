'use strict';

const { Readable } = require('node:stream');
const { isDeepStrictEqual } = require('node:util');
const { RevenueDeskError, invariant } = require('./errors');

const TABLE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const COLUMN_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const ROW_ID_PATTERN = /^[0-9]{1,30}$/;
const MAX_STATEMENT_BYTES = 65_536;
const MAX_ROW_BYTES = 48_000;
// A closed cohort must fit one bounded request. Never split a rejected batch.
const MAX_OUTBOX_BATCH_BYTES = 512 * 1024;
// Catalyst permits at most five WHERE conditions. Conditional updates always
// spend one on ROWID, leaving four explicit compare-and-swap predicates.
const MAX_CONDITIONAL_UPDATE_PREDICATES = 4;
// Catalyst caps both Text and Encrypted Text columns at 10,000 characters.
// A UTF-8 byte bound is intentionally conservative and prevents an accepted
// runtime value from reaching the provider with an unsupported encoded size.
const MAX_CATALYST_TEXT_BYTES = 10_000;
const QUERY_COLUMNS = new Set([
  'DEPLOYMENT_KEY', 'DEPLOYMENT_ID', 'CLIENT_ID', 'CONFIGURATION_VERSION_ID',
  'NUMBER_LOOKUP_HASH', 'EVENT_KEY', 'CALL_KEY', 'RECORD_KEY', 'OUTBOX_KEY',
  'NOTIFICATION_KEY', 'OPERATION_KEY', 'RECEIPT_KIND', 'ACTION', 'STATUS', 'TEST_STATUS',
  'REPORT_RECONCILIATION_STATUS', 'SOURCE_REVISION', 'ROWID',
]);
const OUTBOX_PROVIDER_IDENTITY_COLUMNS = Object.freeze([
  'RECORD_TYPE', 'ENVIRONMENT', 'CLIENT_KEY', 'DEPLOYMENT_KEY',
  'RECORD_KEY', 'SOURCE_MODIFIED_AT',
]);
const OUTBOX_TABLE = 'AnalyticsSyncOutbox';
const CRM_TABLE = 'CRMBillingOperations';
// The gateway package must validate the CRM producer contract even when
// built independently of the consumer's datastore-schema.json.
const SUMMARY_COLUMNS = Object.freeze({
  OPERATION_KEY: 64, OPERATION_FINGERPRINT: 64, ACTION: 40, CRM_DEAL_ID: 30,
  STATUS: 32, SOURCE_REVISION: 40, SOURCE_ENVIRONMENT: 16, LAST_OUTCOME: 80,
  OPERATION_PAYLOAD_JSON: MAX_CATALYST_TEXT_BYTES, OPERATION_VERSION: 19, CREATED_AT: 32, UPDATED_AT: 32,
});
const SUMMARY_OPTIONAL = new Set(['OPERATION_PAYLOAD_JSON', 'OPERATION_VERSION', 'CREATED_AT', 'UPDATED_AT']);
const SUMMARY_PRIVATE = new Set(['OPERATION_KEY', 'OPERATION_FINGERPRINT', 'CRM_DEAL_ID', 'OPERATION_PAYLOAD_JSON']);

function matchesSummaryColumn(column) {
  const name = column.column_name;
  if (SYSTEM_COLUMNS.has(name)) return true;
  const type = name === 'OPERATION_PAYLOAD_JSON' ? 'encrypted text' : name === 'OPERATION_VERSION' ? 'bigint' : 'varchar';
  const length = SUMMARY_COLUMNS[name];
  // The SDK declares decimal strings while the REST metadata can use numbers.
  return Object.hasOwn(SUMMARY_COLUMNS, name) && column.data_type === type
    && (column.max_length === length || column.max_length === String(length))
    && column.audit_consent === SUMMARY_PRIVATE.has(name)
    && column.is_unique === (name === 'OPERATION_KEY') && column.is_mandatory === !SUMMARY_OPTIONAL.has(name);
}
const SYSTEM_COLUMNS = new Set(['ROWID', 'CREATEDTIME', 'MODIFIEDTIME', 'CREATORID']);
// Pin the physical contract independently of the proposed row. Matching a
// legacy payload to a legacy table must never authorize a second sync lane.
const OUTBOX_SCHEMA = Object.freeze({
  OUTBOX_KEY: ['varchar', 64], ROW_SCHEMA_VERSION: ['bigint', 19], RECORD_TYPE: ['varchar', 32],
  RECORD_KEY: ['varchar', 80], CLIENT_KEY: ['varchar', 80], DEPLOYMENT_KEY: ['varchar', 80],
  CONFIGURATION_VERSION: ['varchar', 128], ENGAGEMENT_TYPE: ['varchar', 32], ENVIRONMENT: ['varchar', 16],
  PAYLOAD_JSON: ['encrypted text', 10000], PAYLOAD_HASH: ['varchar', 64], METRIC_VERSION: ['varchar', 40],
  SOURCE_MODIFIED_AT: ['varchar', 32], SOURCE_DATE_UTC: ['varchar', 10], SYNC_STATUS: ['varchar', 32],
  BATCH_KEY: ['varchar', 64], ATTEMPT_COUNT: ['bigint', 19], CLAIM_COUNT: ['bigint', 19],
  POLL_COUNT: ['bigint', 19], NEXT_ATTEMPT_AT: ['varchar', 32], LEASE_OWNER: ['varchar', 64],
  LEASE_TOKEN: ['varchar', 64], LEASE_EXPIRES_AT: ['varchar', 32], FENCE_VERSION: ['bigint', 19],
  PROVIDER_JOB_ID: ['varchar', 128], PROVIDER_STATE: ['varchar', 32], EXPECTED_ROW_COUNT: ['bigint', 19],
  ACCEPTED_ROW_COUNT: ['bigint', 19], REJECTED_ROW_COUNT: ['bigint', 19], READBACK_JOB_ID: ['varchar', 128],
  READBACK_ROW_COUNT: ['bigint', 19], READBACK_WATERMARK: ['varchar', 32], LAST_ERROR_CODE: ['varchar', 64],
  LAST_ATTEMPT_AT: ['varchar', 32], SUBMITTED_AT: ['varchar', 32], RECONCILED_AT: ['varchar', 32],
  CREATED_AT: ['varchar', 32], UPDATED_AT: ['varchar', 32], SOURCE_REVISION: ['varchar', 40],
});
const OUTBOX_V2_COLUMNS = new Set(Object.keys(OUTBOX_SCHEMA));
const ORDER_COLUMNS = new Set([
  'CREATED_AT', 'UPDATED_AT', 'RECEIVED_AT', 'NEXT_ATTEMPT_AT',
  'LEASE_EXPIRES_AT', 'LAST_ATTEMPT_AT', 'EXPIRES_AT', 'STOPPED_AT',
]);
const READINESS_SOURCE_LIMIT = 100;

// One deployment predicate leaves at most four fixed kind predicates. No
// caller-selected SQL, kind, limit or pagination across a changing journal.
const TELNYX_REPORT_GROUPS = Object.freeze({
  owners: Object.freeze(['telnyx_session', 'telnyx_leg', 'telnyx_consent', 'provider_event']),
  calls: Object.freeze(['telnyx_admission', 'telnyx_conversation', 'telnyx_terminal', 'inbound_resolution']),
  office: Object.freeze(['telnyx_office', 'telnyx_office_claim', 'telnyx_office_accepted']),
  // At 25 calls four rows per call would fill a page and lose the
  // completeness proof. Read destination observations separately.
  delivery: Object.freeze(['telnyx_office_inbox', 'telnyx_office_ack']),
  // A closed pilot has one signed connection decision per admission.
  // The report reader sizes this group from all admissions, including drops.
  pilotDelivery: Object.freeze(['telnyx_office_inbox', 'telnyx_office_ack', 'telnyx_connection']),
  automatic: Object.freeze(['telnyx_intake', 'telnyx_request', 'telnyx_dispute']),
  manual: Object.freeze(['telnyx_intake', 'telnyx_request', 'telnyx_dispute', 'control_claim']),
});

function withTimeout(operation, timeoutMs, ambiguous = false) {
  let timer;
  return Promise.race([
    Promise.resolve().then(operation),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RevenueDeskError(
        'CATALYST_OPERATION_TIMEOUT', 'Catalyst operation timed out.',
        { httpStatus: 503, retryable: true, ambiguous },
      )), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function matchesOutboxSchema(columns, row) {
  if (row.ROW_SCHEMA_VERSION !== 2 || Object.keys(row).length !== OUTBOX_V2_COLUMNS.size
    || !Array.isArray(columns) || columns.length < OUTBOX_V2_COLUMNS.size
    || columns.length > OUTBOX_V2_COLUMNS.size + SYSTEM_COLUMNS.size) return false;
  const seen = new Set();
  for (const column of columns) {
    const name = column?.column_name;
    if (!plain(column) || typeof name !== 'string' || seen.has(name.toUpperCase())) return false;
    seen.add(name.toUpperCase());
    if (SYSTEM_COLUMNS.has(name)) continue;
    if (!OUTBOX_V2_COLUMNS.has(name) || !Object.hasOwn(row, name)
      || column.is_mandatory !== false || column.is_unique !== (name === 'OUTBOX_KEY')) return false;
    const [type, length] = OUTBOX_SCHEMA[name];
    if (column.data_type !== type || (column.max_length !== length && column.max_length !== String(length))
      || (column.default_value !== undefined && column.default_value !== null)
      || (name === 'PAYLOAD_JSON' && (column.audit_consent !== true || column.search_index_enabled !== false))) {
      return false;
    }
  }
  return [...OUTBOX_V2_COLUMNS].every(name => seen.has(name));
}

async function verifiedOutboxTarget(app, config, table, row) {
  // Never cache this result. An extra nullable column with a default can
  // enqueue the same event for a legacy worker even when the insert succeeds.
  try {
    if (table === OUTBOX_TABLE && config.tables?.ANALYTICS_OUTBOX_TABLE === OUTBOX_TABLE) {
      const target = app.datastore().table(table);
      if (target.identifier === table && typeof target.getAllColumns === 'function') {
        const columns = await withTimeout(() => target.getAllColumns(), config.platformTimeoutMs);
        if (target.identifier === table && matchesOutboxSchema(columns, row)) return target;
      }
    }
  } catch {
    // Unavailable metadata is a definite pre-dispatch failure. Keep provider details private.
  }
  throw new RevenueDeskError('OUTBOX_SCHEMA_UNVERIFIED',
    'Analytics outbox insertion requires verified V2 columns.', { httpStatus: 503 });
}

function validatePrimitive(value) {
  invariant(value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isSafeInteger(value)),
  'INVALID_DATASTORE_ROW', 'Catalyst rows may contain only bounded primitives.', { httpStatus: 503 });
  if (typeof value === 'string') invariant(Buffer.byteLength(value, 'utf8') <= MAX_CATALYST_TEXT_BYTES,
    'INVALID_DATASTORE_ROW', 'Catalyst row value is too large.', { httpStatus: 503 });
  return value;
}

function validateRow(row, allowRowId = false) {
  invariant(plain(row), 'INVALID_DATASTORE_ROW', 'Catalyst row must be an object.', { httpStatus: 503 });
  const result = {};
  for (const [column, value] of Object.entries(row)) {
    invariant(COLUMN_PATTERN.test(column) && (column !== 'ROWID' || allowRowId),
      'INVALID_DATASTORE_ROW', 'Catalyst row contains an invalid column.', { httpStatus: 503 });
    result[column] = validatePrimitive(value);
  }
  invariant(Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_ROW_BYTES,
    'INVALID_DATASTORE_ROW', 'Catalyst row exceeds the approved size.', { httpStatus: 503 });
  return result;
}

function samePrimitive(actual, expected) {
  if (typeof expected === 'number') return Number(actual) === expected;
  if (typeof expected === 'boolean') {
    return actual === expected || String(actual).toLowerCase() === String(expected);
  }
  return actual === expected;
}

function sqlValue(value) {
  validatePrimitive(value);
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function unwrapRows(result, table) {
  invariant(Array.isArray(result), 'CATALYST_RESPONSE_INVALID', 'Catalyst query response is invalid.', { httpStatus: 503, retryable: true });
  return result.map((entry) => {
    const row = plain(entry?.[table]) ? entry[table] : entry;
    invariant(plain(row), 'CATALYST_RESPONSE_INVALID', 'Catalyst query row is invalid.', { httpStatus: 503, retryable: true });
    return { ...row };
  });
}

function createCatalystStore(app, config) {
  const tables = new Set(Object.values(config.tables));
  invariant(tables.size === 7 && [...tables].every((name) => TABLE_PATTERN.test(name)),
    'INVALID_RUNTIME_CONFIGURATION', 'Catalyst table allowlist is invalid.', { httpStatus: 503 });
  return createStore(app, config, tables);
}

/** Launch QA uses the existing durable claim implementation with one table.
 * This boundary restricts this worker's SDK calls. Tenant roles and the actual
 * Development project still require independent verification before assignment.
 */
function createLaunchQaOperationStore(app, { environment, table, platformTimeoutMs }) {
  invariant(environment === 'development' && table === 'LaunchQaHandoffs'
    && Number.isSafeInteger(platformTimeoutMs) && platformTimeoutMs > 0 && platformTimeoutMs <= 60_000,
  'INVALID_RUNTIME_CONFIGURATION', 'Launch QA store binding is invalid.', { httpStatus: 503 });
  const { unique, insertUnique, mutate } = createStore(app, { environment, platformTimeoutMs }, new Set([table]));
  return Object.freeze({ unique, insertUnique, mutate });
}

// Only the private, reviewed post-settlement host can request this transport.
// Neither the ordinary gateway store nor the first staging batch accepts finals.
function createTelnyxFinalStore(app, config, withWriter = false) {
  const transport = createStore(app, config, new Set([OUTBOX_TABLE]), 'final');
  return Object.freeze({
    verifyFinal: transport.verifyTelnyxOutbox,
    ...(withWriter === true ? { insertFinalOnce: (row, reserve, verify) =>
      transport.insertTelnyxOutboxOnce([row], reserve, verify) } : {}),
  });
}

// Isolated from the gateway's batch writer. The report-only worker must
// remain paused until this Pending operation has independent readback.
function createTelnyxCrmStore(app, config, withWriter = false) {
  const transport = createStore(app, config, new Set([CRM_TABLE]), 'summary');
  return Object.freeze({
    verifySummary: transport.verifyTelnyxOutbox,
    ...(withWriter === true ? { insertSummaryOnce: (row, reserve, verify) =>
      transport.insertTelnyxOutboxOnce([row], reserve, verify) } : {}),
  });
}

function createStore(app, config, tables, handoff = 'batch') {
  const finalOnly = handoff === 'final';
  const summaryOnly = handoff === 'summary';
  const handoffTable = summaryOnly ? CRM_TABLE : OUTBOX_TABLE;
  invariant(config.environment === 'development' || config.environment === 'production',
    'INVALID_RUNTIME_CONFIGURATION', 'Catalyst store environment is invalid.', { httpStatus: 503 });
  const readOnly = config.environment === 'production';
  invariant(app && typeof app.datastore === 'function' && typeof app.zcql === 'function',
    'INVALID_RUNTIME_CONFIGURATION', 'Catalyst SDK Data Store interfaces are unavailable.', { httpStatus: 503 });

  function tableName(name) {
    invariant(tables.has(name), 'INVALID_DATASTORE_QUERY', 'Catalyst table is outside the allowlist.', { httpStatus: 503 });
    return name;
  }

  async function query(table, column, value) {
    tableName(table);
    invariant(QUERY_COLUMNS.has(column), 'INVALID_DATASTORE_QUERY', 'Catalyst query column is outside the allowlist.', { httpStatus: 503 });
    if (column === 'ROWID') invariant(ROW_ID_PATTERN.test(String(value)),
      'INVALID_DATASTORE_QUERY', 'Catalyst ROWID is invalid.', { httpStatus: 503 });
    // Catalyst ROWID is a BigInt. Keep its validated decimal text unquoted so
    // ZCQL V2 preserves the column type without coercing beyond JS safe integers.
    const renderedValue = column === 'ROWID' ? String(value) : sqlValue(value);
    const statement = `SELECT * FROM ${table} WHERE ${column} = ${renderedValue}`;
    invariant(Buffer.byteLength(statement, 'utf8') <= MAX_STATEMENT_BYTES,
      'INVALID_DATASTORE_QUERY', 'Catalyst query is too large.', { httpStatus: 503 });
    try {
      const result = await withTimeout(
        () => app.zcql().executeZCQLQuery(statement), config.platformTimeoutMs,
      );
      return unwrapRows(result, table);
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Catalyst query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  async function queryBounded(table, column, value, orderColumn, limit, additional = {}) {
    tableName(table);
    // A different deployment can reference the same version despite having
    // its own number and key. Only expose row IDs for this global check.
    // Never filter away a competing owner or allow unbounded reads.
    const reference = table === 'RevenueDeskDeployments' && table === config.tables?.DEPLOYMENT_TABLE
      && config.environment === 'development' && config.mailMode === 'dry_run'
      && (column === 'ACTIVE_CONFIGURATION_VERSION_ID' || column === 'APPROVED_CONFIGURATION_VERSION_ID')
      && typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value)
      && arguments.length === 5 && orderColumn === 'UPDATED_AT' && limit === 2;
    invariant((reference || QUERY_COLUMNS.has(column) || (table === CRM_TABLE && column === 'CRM_DEAL_ID'))
      && ORDER_COLUMNS.has(orderColumn)
      && Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
    'INVALID_DATASTORE_QUERY', 'Catalyst bounded query is outside the allowlist.', { httpStatus: 503 });
    invariant(plain(additional) && Object.keys(additional).length <= 2
      && Object.keys(additional).every((candidate) => QUERY_COLUMNS.has(candidate)),
    'INVALID_DATASTORE_QUERY', 'Catalyst bounded query predicates are outside the allowlist.',
    { httpStatus: 503 });
    const predicates = [[column, value], ...Object.entries(additional).sort()]
      .map(([candidate, expected]) => `${candidate} = ${sqlValue(expected)}`).join(' AND ');
    const projection = reference ? 'ROWID' : '*';
    const statement = `SELECT ${projection} FROM ${table} WHERE ${predicates} ORDER BY ${orderColumn} ASC, ROWID ASC LIMIT ${limit}`;
    invariant(Buffer.byteLength(statement, 'utf8') <= MAX_STATEMENT_BYTES,
      'INVALID_DATASTORE_QUERY', 'Catalyst query is too large.', { httpStatus: 503 });
    try {
      const result = await withTimeout(
        () => app.zcql().executeZCQLQuery(statement), config.platformTimeoutMs,
      );
      const rows = unwrapRows(result, table);
      invariant(rows.length <= limit, 'CATALYST_RESPONSE_INVALID',
        'Catalyst bounded query exceeded its requested limit.', { httpStatus: 503 });
      if (reference) invariant(rows.every(row => Object.keys(row).length === 1
        && typeof row.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)),
      'CATALYST_RESPONSE_INVALID', 'Unexpected configuration ownership readback.', { httpStatus: 503 });
      return rows;
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Catalyst query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  async function queryTelnyxReportGroup(deploymentId, group) {
    const table = tableName(config.tables.EVENT_RECEIPT_TABLE);
    invariant(!readOnly && config.mailMode === 'dry_run' && table === 'RevenueDeskEventReceipts'
      && typeof deploymentId === 'string' && /^telnyx_dev_v1_[A-Za-z0-9_-]+$/.test(deploymentId)
      && deploymentId.length <= 100
      && typeof group === 'string' && Object.hasOwn(TELNYX_REPORT_GROUPS, group),
    'INVALID_DATASTORE_QUERY', 'Telnyx report selector is invalid.', { httpStatus: 503 });
    const kinds = TELNYX_REPORT_GROUPS[group];
    const filter = kinds.map(kind => `RECEIPT_KIND = ${sqlValue(kind)}`).join(' OR ');
    const statement = `SELECT * FROM ${table} WHERE DEPLOYMENT_ID = ${sqlValue(deploymentId)}`
      + ` AND (${filter}) ORDER BY RECEIVED_AT ASC, ROWID ASC LIMIT 100`;
    try {
      const rows = unwrapRows(await withTimeout(() => app.zcql().executeZCQLQuery(statement),
        config.platformTimeoutMs), table);
      invariant(rows.length < 100 && rows.every(row => row.DEPLOYMENT_ID === deploymentId
        && kinds.includes(row.RECEIPT_KIND)), 'CATALYST_RESPONSE_INVALID',
      'Telnyx report journal is incomplete or outside its partition.', { httpStatus: 503 });
      return rows;
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Telnyx report query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  // Approval and rollback decisions both use approval_ keys. Look up the
  // two global owners without filtering out a duplicate in another scope.
  // The caller still verifies each signed decision against its own chain.
  async function queryTelnyxReportAuthorizationPair(deploymentId, decisionKey, activationKey) {
    const table = tableName(config.tables.EVENT_RECEIPT_TABLE);
    invariant(arguments.length === 3 && config.environment === 'development' && config.mailMode === 'dry_run'
      && table === 'RevenueDeskEventReceipts' && typeof deploymentId === 'string' && deploymentId.length <= 100
      && /^telnyx_dev_v1_[A-Za-z0-9_-]+$/.test(deploymentId)
      && typeof decisionKey === 'string' && /^approval_[a-f0-9]{64}$/.test(decisionKey)
      && typeof activationKey === 'string' && /^activation_[a-f0-9]{64}$/.test(activationKey),
    'INVALID_DATASTORE_QUERY', 'Telnyx report authorization keys are invalid.', { httpStatus: 503 });
    const statement = `SELECT * FROM ${table} WHERE EVENT_KEY = ${sqlValue(decisionKey)}`
      + ` OR EVENT_KEY = ${sqlValue(activationKey)} LIMIT 3`;
    try {
      const rows = unwrapRows(await withTimeout(() => app.zcql().executeZCQLQuery(statement),
        config.platformTimeoutMs), table);
      const decision = rows.find(row => row.EVENT_KEY === decisionKey);
      const activation = rows.find(row => row.EVENT_KEY === activationKey);
      invariant(rows.length === 2 && ['approve', 'revoke'].includes(decision?.EVENT_TYPE)
        && activation?.EVENT_TYPE === 'activate' && String(decision.ROWID) !== String(activation.ROWID)
        && rows.every(row => row.DEPLOYMENT_ID === deploymentId && row.RECEIPT_KIND === 'authorization_event'
          && row.SOURCE_REVISION === config.sourceRevision && row.SOURCE_ENVIRONMENT === 'development'
          && row.STATUS === 'Completed' && (typeof row.ROWID === 'string' || Number.isSafeInteger(row.ROWID))
          && /^[1-9][0-9]{0,29}$/.test(row.ROWID)),
      'CATALYST_RESPONSE_INVALID', 'Telnyx report authorization pair is invalid.', { httpStatus: 503 });
      return [decision, activation];
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Catalyst query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  async function unique(table, column, value) {
    const rows = await query(table, column, value);
    invariant(rows.length <= 1, 'AMBIGUOUS_DURABLE_OWNERSHIP',
      'Catalyst unique key returned multiple rows.', { httpStatus: 503 });
    return rows[0] || null;
  }

  // A stop, a terminal and a connection may each commit during separate
  // reads. Verify the whole pilot ledger (or the one office handoff owner)
  // in the same bounded lookup as both vetoes. Never return caller data.
  async function hasTelnyxAdmissionBlocker(stopKey, terminalKey, fence = null) {
    const table = tableName(config.tables.EVENT_RECEIPT_TABLE);
    invariant(stopKey !== terminalKey && [stopKey, terminalKey].every(key =>
      typeof key === 'string' && /^tel_[a-f0-9]{64}$/.test(key)),
    'INVALID_DATASTORE_QUERY', 'Telnyx receipt keys are invalid.', { httpStatus: 503 });
    const veto = 'EVENT_KEY = ' + sqlValue(stopKey) + ' OR EVENT_KEY = ' + sqlValue(terminalKey);
    let statement = 'SELECT EVENT_KEY FROM ' + table + ' WHERE ' + veto + ' LIMIT 1';
    if (fence !== null) {
      invariant(config.environment === 'development' && config.mailMode === 'dry_run'
        && table === 'RevenueDeskEventReceipts' && typeof fence.deploymentId === 'string'
        && /^telnyx_dev_v1_[A-Za-z0-9_-]+$/.test(fence.deploymentId) && fence.deploymentId.length <= 100
        && Array.isArray(fence.rows) && fence.rows.length < 100
        && (fence.callKey === undefined || (typeof fence.callKey === 'string'
          && /^call_[a-f0-9]{64}$/.test(fence.callKey) && fence.rows.length === 1))
        && fence.rows.every(row => row.RECEIPT_KIND === 'telnyx_connection' && row.DEPLOYMENT_ID === fence.deploymentId
          && (!fence.callKey || row.CALL_KEY === fence.callKey) && ![stopKey, terminalKey].includes(row.EVENT_KEY)),
      'INVALID_DATASTORE_QUERY', 'Pilot connection snapshot is invalid.', { httpStatus: 503 });
      const own = fence.callKey ? ' AND CALL_KEY = ' + sqlValue(fence.callKey) : '';
      statement = 'SELECT * FROM ' + table + ' WHERE ' + veto + ' OR (DEPLOYMENT_ID = '
        + sqlValue(fence.deploymentId) + " AND RECEIPT_KIND = 'telnyx_connection'" + own + ') LIMIT 100';
    }
    try {
      const result = await withTimeout(
        () => app.zcql().executeZCQLQuery(statement), config.platformTimeoutMs,
      );
      const rows = unwrapRows(result, table);
      if (fence === null) return rows.length !== 0;
      const expected = new Map(fence.rows.map(row => [row.EVENT_KEY, row]));
      if (rows.length !== fence.rows.length || expected.size !== rows.length) return true;
      for (const row of rows) {
        if (!isDeepStrictEqual(row, expected.get(row.EVENT_KEY))) return true;
        expected.delete(row.EVENT_KEY);
      }
      return false;
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Catalyst query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  async function uniqueOutboxProviderIdentity(table, identity) {
    tableName(table);
    invariant(table === config.tables.ANALYTICS_OUTBOX_TABLE && plain(identity),
      'INVALID_DATASTORE_QUERY', 'Analytics outbox identity query is invalid.',
      { httpStatus: 503 });
    const predicates = [
      'ROW_SCHEMA_VERSION = 2',
      ...OUTBOX_PROVIDER_IDENTITY_COLUMNS.map((column) => (
        `${column} = ${sqlValue(identity[column])}`
      )),
    ].join(' AND ');
    const statement = `SELECT * FROM ${table} WHERE ${predicates} LIMIT 2`;
    invariant(Buffer.byteLength(statement, 'utf8') <= MAX_STATEMENT_BYTES,
      'INVALID_DATASTORE_QUERY', 'Catalyst query is too large.', { httpStatus: 503 });
    try {
      const result = await withTimeout(
        () => app.zcql().executeZCQLQuery(statement), config.platformTimeoutMs,
      );
      const rows = unwrapRows(result, table);
      invariant(rows.length <= 1, 'AMBIGUOUS_DURABLE_OWNERSHIP',
        'Analytics provider identity returned multiple rows.', { httpStatus: 503 });
      return rows[0] || null;
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_QUERY_FAILED', 'Catalyst query failed.',
        { cause: error, httpStatus: 503, retryable: true });
    }
  }

  async function insert(table, row) {
    invariant(!readOnly, 'PRODUCTION_DARK',
      'Production Data Store writes are disabled.', { httpStatus: 503 });
    tableName(table);
    const normalized = validateRow(row);
    const target = table === OUTBOX_TABLE || table === config.tables?.ANALYTICS_OUTBOX_TABLE
      ? await verifiedOutboxTarget(app, config, table, normalized) : null;
    try {
      return await withTimeout(
        () => (target ?? app.datastore().table(table)).insertRow(normalized), config.platformTimeoutMs, true,
      );
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_INSERT_FAILED', 'Catalyst insert failed.',
        { cause: error, httpStatus: 503, retryable: true, ambiguous: true });
    }
  }

  async function insertUnique(table, keyColumn, row, immutableColumns) {
    let insertError = null;
    try {
      await insert(table, row);
    } catch (error) {
      if (error instanceof RevenueDeskError && error.code === 'OUTBOX_SCHEMA_UNVERIFIED') throw error;
      insertError = error;
    }
    const readback = await unique(table, keyColumn, row[keyColumn]);
    if (!readback) throw insertError || new RevenueDeskError(
      'CATALYST_INSERT_READBACK_FAILED', 'Catalyst insert could not be read back.',
      { httpStatus: 503, retryable: true, ambiguous: true },
    );
    // Catalyst can deserialize BigInt/Boolean columns differently from the values
    // supplied to insertRow. Compare their primitive meaning without weakening
    // immutable string identity checks.
    for (const column of immutableColumns) invariant(samePrimitive(readback[column], row[column]),
      'DURABLE_IDEMPOTENCY_CONFLICT', 'Durable idempotency key is bound to different data.', { httpStatus: 409 });
    return { row: readback, inserted: !insertError };
  }

  // The private Telnyx handoff pins the same Development target even on
  // read-only recovery or a replay for which no new row needs inserting.
  async function summaryTarget(row) {
    const target = app.datastore().table(tableName(CRM_TABLE));
    const columns = await withTimeout(() => target.getAllColumns(), config.platformTimeoutMs);
    const names = new Set(columns.map(c => c.column_name));
    invariant(target.identifier === CRM_TABLE && names.size === columns.length && columns.every(matchesSummaryColumn)
      && Object.keys(row).length === Object.keys(SUMMARY_COLUMNS).length
      && Object.keys(SUMMARY_COLUMNS).every(name => Object.hasOwn(row, name) && names.has(name))
      && row.SOURCE_REVISION === config.sourceRevision && row.SOURCE_ENVIRONMENT === 'development'
      && row.ACTION === 'sync_report_summary' && row.STATUS === 'pending' && row.OPERATION_VERSION === 1
      && row.LAST_OUTCOME === 'terminal_report_ready' && row.UPDATED_AT === row.CREATED_AT,
    'TELNYX_EVIDENCE_HELD', 'Development summary changed.');
    return target;
  }

  async function telnyxOutboxTarget(rows) {
    const project = app.config;
    const credential = app.credential;
    const revision = config.sourceRevision;
    const bound = () => !readOnly && config.environment === 'development'
      && config.mailMode === 'dry_run' && config.sourceRevision === revision
      && config.tables?.ANALYTICS_OUTBOX_TABLE === OUTBOX_TABLE
      && (!summaryOnly || config.tables.OPERATION_TABLE === CRM_TABLE)
      && project === app.config && Object.isFrozen(project) && project?.projectId === config.projectId
      && project?.environment?.toLowerCase() === 'development' && credential === app.credential
      && credential?.strictScope === true && credential.getCurrentUser() === 'admin';
    invariant(bound() && Array.isArray(rows) && rows.length > 0 && rows.length < 100
      && (handoff === 'batch' || rows.length === 1),
      'TELNYX_EVIDENCE_HELD', 'Development handoff is unavailable.');
    const data = Array.from(rows, row => validateRow(row));
    const [first] = data;
    if (!summaryOnly) invariant(new Set(data.map(row => row.OUTBOX_KEY)).size === data.length
      && data.every(row => row.ROW_SCHEMA_VERSION === 2 && row.ENVIRONMENT === 'development'
        && row.SOURCE_REVISION === config.sourceRevision && row.ENGAGEMENT_TYPE === 'free_test'
        && row.DEPLOYMENT_KEY === first.DEPLOYMENT_KEY && row.CLIENT_KEY === first.CLIENT_KEY
        && row.CONFIGURATION_VERSION === first.CONFIGURATION_VERSION
        && row.SYNC_STATUS === 'Pending' && (finalOnly ? row.RECORD_TYPE === 'final_test_result'
          : ['call', 'deployment'].includes(row.RECORD_TYPE))
        && Object.keys(row).length === OUTBOX_V2_COLUMNS.size && Object.keys(row).every(k => OUTBOX_V2_COLUMNS.has(k))),
    'TELNYX_EVIDENCE_HELD', 'Development batch changed.');
    const target = summaryOnly ? await summaryTarget(first)
      : await verifiedOutboxTarget(app, config, tableName(OUTBOX_TABLE), first);
    const requester = target.requester;
    const send = requester?.send;
    const stillBound = () => bound() && target.identifier === handoffTable
      && requester === target.requester && requester?.app === app
      && typeof send === 'function' && requester.send === send;
    invariant(stillBound(), 'TELNYX_EVIDENCE_HELD', 'Development handoff changed.');
    return { data, requester, stillBound };
  }

  async function verifyTelnyxOutbox(row, readback) {
    const { stillBound } = await telnyxOutboxTarget([row]);
    invariant(typeof readback === 'function' && await readback() === true && stillBound(),
      'TELNYX_EVIDENCE_HELD', 'Development readback changed.');
    return true;
  }

  // SDK 3.4.0 uses the same array body for insertRow and insertRows but
  // retries JSON writes on socket errors. Stream once, then verify each
  // owner independently. A partial commit must never trigger a second POST.
  async function insertTelnyxOutboxOnce(rows, reserve, verify) {
    const { data, requester, stillBound } = await telnyxOutboxTarget(rows);
    const bytes = Buffer.from(JSON.stringify(data));
    invariant(bytes.length <= MAX_OUTBOX_BATCH_BYTES, 'TELNYX_EVIDENCE_HELD', 'Development batch is too large.');
    invariant(typeof reserve === 'function' && typeof verify === 'function' && reserve !== verify
      && await reserve() === true && stillBound(),
    'TELNYX_EVIDENCE_HELD', 'Development handoff changed.');
    // SDK authentication can finish after the caller has timed out. Expire
    // the one-shot body as well as the awaiting promise. A late pull must
    // error so SDK 3.4.0 ends the pipe without transmitting a pending row.
    const timeoutMs = config.platformTimeoutMs;
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    const { signal } = controller;
    const closed = new Promise(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
    let released = false;
    const permitted = () => !signal.aborted && performance.now() < deadline && stillBound();
    const body = Readable.from((async function* () {
      // A stalled authority reader must not leave an open SDK request.
      invariant(permitted() && await Promise.race([verify(signal, permitted), closed]) === true && permitted(),
        'TELNYX_EVIDENCE_HELD', 'Development handoff changed.');
      released = true;
      yield bytes;
    })());
    const request = {
      method: 'POST', path: '/table/' + handoffTable + '/row', catalyst: true, user: 'user',
      type: 'raw', data: body,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) },
    };
    try {
      await withTimeout(() => requester.send(request), timeoutMs, true);
    } catch {
      // A concurrent exact row cannot rescue a rejected pre-dispatch check.
      invariant(released, 'TELNYX_EVIDENCE_HELD', 'Development handoff changed.');
      throw new RevenueDeskError('OUTBOX_WRITE_AMBIGUOUS', 'Outbox insert requires readback.', { ambiguous: true });
    } finally {
      controller.abort();
    }
    invariant(released, 'TELNYX_EVIDENCE_HELD', 'Development handoff changed.');
  }

  async function conditionalUpdate(table, rowId, patch, expected) {
    invariant(!readOnly, 'PRODUCTION_DARK',
      'Production Data Store writes are disabled.', { httpStatus: 503 });
    tableName(table);
    invariant(ROW_ID_PATTERN.test(String(rowId)), 'INVALID_DATASTORE_ROW', 'Catalyst ROWID is invalid.', { httpStatus: 503 });
    const changed = validateRow(patch);
    const predicates = validateRow(expected);
    invariant(Object.keys(changed).length > 0 && Object.keys(predicates).length > 0,
      'INVALID_DATASTORE_ROW', 'Conditional update requires changes and predicates.', { httpStatus: 503 });
    invariant(Object.keys(predicates).length <= MAX_CONDITIONAL_UPDATE_PREDICATES,
      'INVALID_DATASTORE_QUERY',
      'Catalyst conditional update exceeds the provider predicate limit.',
      { httpStatus: 503 });
    const setClause = Object.entries(changed).sort().map(([key, value]) => `${key} = ${sqlValue(value)}`).join(', ');
    const whereClause = Object.entries(predicates).sort().map(([key, value]) => (
      value === null ? `${key} IS NULL` : `${key} = ${sqlValue(value)}`
    )).join(' AND ');
    const statement = `UPDATE ${table} SET ${setClause} WHERE ROWID = ${rowId} AND ${whereClause}`;
    invariant(Buffer.byteLength(statement, 'utf8') <= MAX_STATEMENT_BYTES,
      'INVALID_DATASTORE_QUERY', 'Catalyst update is too large.', { httpStatus: 503 });
    try {
      await withTimeout(() => app.zcql().executeZCQLQuery(statement), config.platformTimeoutMs, true);
    } catch (error) {
      if (error instanceof RevenueDeskError) throw error;
      throw new RevenueDeskError('CATALYST_UPDATE_FAILED', 'Catalyst conditional update failed.',
        { cause: error, httpStatus: 503, retryable: true, ambiguous: true });
    }
    return unique(table, 'ROWID', String(rowId));
  }

  async function mutate(table, keyColumn, keyValue, versionColumn, mutator, attempts = 5) {
    for (let index = 0; index < attempts; index += 1) {
      const current = await unique(table, keyColumn, keyValue);
      invariant(current, 'DURABLE_ROW_MISSING', 'Required durable row is missing.', { httpStatus: 503 });
      const currentVersion = Number(current[versionColumn]);
      invariant(Number.isSafeInteger(currentVersion) && currentVersion >= 0,
        'DURABLE_ROW_INVALID', 'Durable row version is invalid.', { httpStatus: 503 });
      const patch = mutator({ ...current });
      if (patch === null) return current;
      const next = { ...patch, [versionColumn]: currentVersion + 1 };
      const readback = await conditionalUpdate(table, current.ROWID, next, { [versionColumn]: currentVersion });
      // A competing writer can advance the version between our SELECT and UPDATE. Merely
      // observing version + 1 would then misattribute that writer's state to this mutation.
      // Treat the update as converged only when every intended value is present on readback.
      if (Number(readback?.[versionColumn]) === currentVersion + 1
        && Object.entries(next).every(([column, value]) => samePrimitive(readback?.[column], value))) {
        return readback;
      }
    }
    throw new RevenueDeskError('CATALYST_CONCURRENCY_CONFLICT', 'Catalyst row did not converge.',
      { httpStatus: 503, retryable: true });
  }

  async function readiness() {
    for (const table of tables) await query(table, 'ROWID', '0');
    const sourceRows = await queryBounded(
      config.tables.DEPLOYMENT_TABLE,
      'SOURCE_REVISION',
      config.sourceRevision,
      'UPDATED_AT',
      READINESS_SOURCE_LIMIT,
    );
    if (config.environment === 'development') {
      invariant(sourceRows.length >= 1, 'CATALYST_READINESS_FAILED',
        'No deployment row matches the running source revision.', { httpStatus: 503 });
    }
    return {
      tableCount: tables.size,
      sourceDeploymentCount: sourceRows.length,
      sourceDeploymentCountCapped: sourceRows.length === READINESS_SOURCE_LIMIT,
    };
  }

  return Object.freeze({
    query, queryBounded, unique, hasTelnyxAdmissionBlocker, uniqueOutboxProviderIdentity,
    ...(!readOnly && config.mailMode === 'dry_run' ? { queryTelnyxReportGroup, queryTelnyxReportAuthorizationPair } : {}),
    insert, insertUnique, insertTelnyxOutboxOnce, verifyTelnyxOutbox, conditionalUpdate, mutate, readiness,
  });
}

module.exports = {
  TELNYX_REPORT_GROUPS,
  createCatalystStore,
  createTelnyxFinalStore,
  createTelnyxCrmStore,
  createLaunchQaOperationStore,
  unwrapRows,
  sqlValue,
  MAX_CATALYST_TEXT_BYTES,
  MAX_CONDITIONAL_UPDATE_PREDICATES,
};
