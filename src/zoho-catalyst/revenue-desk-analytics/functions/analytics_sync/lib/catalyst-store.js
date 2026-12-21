'use strict';

const { AnalyticsSyncError, invariant } = require('./errors');
const { withTimeout } = require('./connection-boundary');
const { checkpointKey, compareWatermark, FULL_FACT_VERIFIED, isOutboxSyncStatus,
  parseOutboxRow, sameLegacyDailyMetricVersion } = require('./facts');
const { isReportAttemptBudget } = require('./report-attempt-budget');
const { checkpointState, checkpointVerificationPatch } = require('./report-checkpoint-verification');
const { IMPORT_MATCH_COLUMNS, SUCCESSOR_OUTBOX_TABLE, TARGET_TABLE_NAMES } = require('./config');
const { ARTIFACT_OUTBOX_TABLE } = require('./source-revision');

const ROW_ID_PATTERN = /^\d{1,30}$/;
const COLUMN_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_STATEMENT_BYTES = 65536;
const MAX_TEXT_BYTES = 10000;
const DUE_STATUSES = Object.freeze(['Pending', 'RetryRequired', 'Submitted', 'CheckpointPending']);
const TERMINAL_STATUSES = new Set(['Succeeded', 'TerminalFailure']);
const REPORT_RECORD_TYPES = Object.freeze(['deployment', 'call', 'final_test_result']);
// A saturated page cannot prove a complete report history. Stay within the
// existing bounded query size and fail closed rather than select only the latest
// rows or silently omit an older unresolved source version.
const REPORT_SOURCE_PAGE_SIZE = 100;
const LEASE_PROOF_COLUMN = 'LEASE_' + 'TOKEN';
// Both the standalone Job and embedded report readers ship without the
// deployment schema. Keep its exact Catalyst types and widths in query order.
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
const OUTBOX_COLUMNS = Object.freeze(Object.keys(OUTBOX_SCHEMA));
const OUTBOX_IMMUTABLE = Object.freeze([
  'OUTBOX_KEY', 'ROW_SCHEMA_VERSION', 'RECORD_TYPE',
  'RECORD_KEY', 'CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
  'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'PAYLOAD_JSON', 'PAYLOAD_HASH', 'METRIC_VERSION',
  'SOURCE_MODIFIED_AT', 'SOURCE_DATE_UTC', 'SOURCE_REVISION',
]);
const CHECKPOINT_COLUMNS = Object.freeze([
  'CHECKPOINT_KEY', 'ROW_SCHEMA_VERSION', 'RECORD_TYPE', 'TARGET_TABLE_ALIAS', 'CLIENT_KEY',
  'DEPLOYMENT_KEY', 'ENVIRONMENT', 'LAST_SOURCE_MODIFIED_AT', 'LAST_RECORD_KEY',
  'PROVIDER_WATERMARK', 'LAST_PROVIDER_JOB_ID', 'LAST_ACCEPTED_ROW_COUNT',
  'LAST_REJECTED_ROW_COUNT', 'STATUS', 'STALE_AFTER_AT', 'LAST_ERROR_CODE', 'VERSION',
  'LAST_SYNC_AT', 'LAST_RECONCILED_AT', 'CREATED_AT', 'UPDATED_AT', 'SOURCE_REVISION',
  'METRIC_VERSION',
]);
const CHECKPOINT_OWNER = Object.freeze(['CHECKPOINT_KEY', 'ROW_SCHEMA_VERSION', 'RECORD_TYPE',
  'TARGET_TABLE_ALIAS', 'CLIENT_KEY', 'DEPLOYMENT_KEY', 'ENVIRONMENT']);
const LEGACY_LENGTHS = Object.freeze({ CheckpointKey: 255, TargetEnvironment: 32, RecordType: 64,
  SourceTableName: 120, TargetWorkspaceId: 64, TargetViewId: 64, MatchColumns: 255 });
const LEGACY_NAMES = new Set([...Object.keys(LEGACY_LENGTHS), 'SyncEnabled'].map(name => name.toLowerCase()));

function primitive(value) {
  invariant(value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isSafeInteger(value)), 'DATASTORE_ROW_INVALID',
  'Catalyst row contains an unsupported value.');
  if (typeof value === 'string') invariant(Buffer.byteLength(value, 'utf8') <= MAX_TEXT_BYTES,
    'DATASTORE_ROW_INVALID', 'Catalyst row text exceeds the approved bound.');
  return value;
}

function validatePatch(patch, allowlist) {
  invariant(patch && typeof patch === 'object' && !Array.isArray(patch)
    && Object.keys(patch).length > 0, 'DATASTORE_ROW_INVALID', 'Catalyst patch is invalid.');
  const result = {};
  for (const [column, value] of Object.entries(patch)) {
    invariant(COLUMN_PATTERN.test(column) && allowlist.includes(column), 'DATASTORE_ROW_INVALID',
      'Catalyst patch contains an unapproved column.');
    result[column] = primitive(value);
  }
  return result;
}

function sqlValue(value) {
  primitive(value);
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function unwrapRows(result, table) {
  invariant(Array.isArray(result), 'DATASTORE_RESPONSE_INVALID',
    'Catalyst query response is invalid.', { retryable: true });
  return result.map((entry) => {
    const row = entry && typeof entry === 'object' && entry[table]
      && typeof entry[table] === 'object' ? entry[table] : entry;
    invariant(row && typeof row === 'object' && !Array.isArray(row),
      'DATASTORE_RESPONSE_INVALID', 'Catalyst query row is invalid.', { retryable: true });
    return { ...row };
  });
}

function same(actual, expected) {
  if (typeof expected === 'number') return Number(actual) === expected;
  if (typeof expected === 'boolean') return actual === expected
    || String(actual).toLowerCase() === String(expected);
  return actual === expected;
}

function sameRowId(left, right) {
  return ROW_ID_PATTERN.test(String(left?.ROWID))
    && ROW_ID_PATTERN.test(String(right?.ROWID))
    && String(left.ROWID) === String(right.ROWID);
}

function reportOperationContext(options) {
  invariant(options && typeof options === 'object' && !Array.isArray(options)
    && Object.keys(options).every((key) => key === 'signal' || key === 'budget')
    && (options.signal === undefined || options.signal instanceof AbortSignal)
    && (options.budget === undefined || (isReportAttemptBudget(options.budget)
      && (options.signal === undefined || options.signal === options.budget.signal))),
  'REPORT_SCOPE_INVALID', 'Report source cancellation or budget is invalid.');
  const budget = options.budget;
  const signal = budget?.signal || options.signal;
  return { budget, assertActive() {
    budget?.assertActive();
    invariant(!signal?.aborted, 'REPORT_READ_ABORTED', 'Report source read was cancelled.', { retryable: true });
  } };
}

function createCatalystStore(app, config) {
  invariant(config.environment === 'development', 'PRODUCTION_BLOCKED',
    'Catalyst Analytics store is Development-only.');
  invariant(app && typeof app.datastore === 'function' && typeof app.zcql === 'function',
    'DATASTORE_UNAVAILABLE', 'Catalyst Data Store interfaces are unavailable.');
  const { outbox, checkpoint } = config.tables;
  // On the pinned successor a checkpoint must never adopt a different
  // revision on update. Preserve the retained queue's historical behavior.
  const successor = outbox === SUCCESSOR_OUTBOX_TABLE;
  const ownerColumns = successor ? [...CHECKPOINT_OWNER, 'SOURCE_REVISION'] : CHECKPOINT_OWNER;
  const tables = new Set([outbox, checkpoint]);
  invariant(tables.size === 2 && outbox === ARTIFACT_OUTBOX_TABLE,
    'CONFIG_INVALID', 'Analytics table allowlist is invalid.');

  async function execute(statement, ambiguous = false) {
    invariant(typeof statement === 'string' && Buffer.byteLength(statement, 'utf8') <= MAX_STATEMENT_BYTES,
      'DATASTORE_QUERY_INVALID', 'Catalyst statement exceeds the approved bound.');
    try {
      return await withTimeout(() => app.zcql().executeZCQLQuery(statement),
        config.platformTimeoutMs, { code: 'DATASTORE_TIMEOUT', retryable: true, ambiguous });
    } catch (error) {
      if (error instanceof AnalyticsSyncError) throw error;
      throw new AnalyticsSyncError('DATASTORE_OPERATION_FAILED',
        'Catalyst Data Store operation failed.', { cause: error, retryable: true, ambiguous });
    }
  }

  async function query(table, statement) {
    invariant(tables.has(table), 'DATASTORE_QUERY_INVALID', 'Catalyst table is outside the allowlist.');
    return unwrapRows(await execute(statement), table);
  }

  async function unique(table, keyColumn, keyValue) {
    invariant(COLUMN_PATTERN.test(keyColumn), 'DATASTORE_QUERY_INVALID',
      'Catalyst key column is invalid.');
    const rendered = keyColumn === 'ROWID'
      ? (() => {
        invariant(ROW_ID_PATTERN.test(String(keyValue)), 'DATASTORE_QUERY_INVALID',
          'Catalyst ROWID is invalid.');
        return String(keyValue);
      })() : sqlValue(keyValue);
    const rows = await query(table,
      `SELECT * FROM ${table} WHERE ${keyColumn} = ${rendered} LIMIT 2`);
    invariant(rows.length <= 1, 'DURABLE_OWNERSHIP_AMBIGUOUS',
      'Catalyst unique key returned multiple rows.');
    return rows[0] || null;
  }

  async function conditionalUpdate(table, columns, row, patch, expected) {
    invariant(ROW_ID_PATTERN.test(String(row.ROWID)), 'DATASTORE_ROW_INVALID',
      'Catalyst ROWID is invalid.');
    const changed = validatePatch(patch, columns);
    const predicates = validatePatch(expected, columns);
    const setClause = Object.entries(changed).sort()
      .map(([column, value]) => `${column} = ${sqlValue(value)}`).join(', ');
    const whereClause = Object.entries(predicates).sort().map(([column, value]) => (
      value === null ? `${column} IS NULL` : `${column} = ${sqlValue(value)}`
    )).join(' AND ');
    // Stay within five WHERE conditions including ROWID. The retained source
    // is a predicate only, never a writable field. Recheck the entire binding
    // on readback even if a concurrent change prevented the requested patch.
    const source = table === checkpoint && retainedBinding(row)
      ? ` AND SourceTableName = ${sqlValue(outbox)}` : '';
    await execute(`UPDATE ${table} SET ${setClause} WHERE ROWID = ${row.ROWID} AND ${whereClause}${source}`, true);
    const readback = await unique(table, 'ROWID', String(row.ROWID));
    if (table === checkpoint && readback) requireSameCheckpoint(readback, row);
    if (!readback || !Object.entries(changed).every(([column, value]) => same(readback[column], value))) {
      return null;
    }
    return readback;
  }

  async function listDue(environment, nowIso, limit, recoveryOnly = false) {
    invariant(environment === 'development' && Number.isSafeInteger(limit) && limit >= 1
      && limit <= config.maxBatchSize, 'DATASTORE_QUERY_INVALID', 'Analytics due-row query is invalid.');
    const ready = DUE_STATUSES
      .map((status) => `SYNC_STATUS = ${sqlValue(status)}`).join(' OR ');
    // Apply the filter before LIMIT. A full page of unsubmitted work must
    // not strand a provider Job behind a blocked physical outbox.
    const recovery = recoveryOnly ? ' AND BATCH_KEY IS NOT NULL'
      + " AND (PROVIDER_JOB_ID IS NOT NULL OR PROVIDER_STATE = 'Submitting' OR READBACK_JOB_ID IS NOT NULL)" : '';
    const statement = `SELECT * FROM ${outbox} WHERE ROW_SCHEMA_VERSION = 2`
      + ` AND ENVIRONMENT = ${sqlValue(environment)}`
      + ` AND (((${ready}) AND NEXT_ATTEMPT_AT <= ${sqlValue(nowIso)})`
      + ` OR (SYNC_STATUS = 'Claimed' AND LEASE_EXPIRES_AT <= ${sqlValue(nowIso)}))`
      + recovery
      + ` ORDER BY SOURCE_MODIFIED_AT ASC, RECORD_KEY ASC LIMIT ${limit}`;
    return query(outbox, statement);
  }

  async function listBatch(environment, batchKey) {
    invariant(environment === 'development' && /^[a-f0-9]{64}$/.test(batchKey),
      'DATASTORE_QUERY_INVALID', 'Analytics batch query is invalid.');
    const rows = await query(outbox, `SELECT * FROM ${outbox} WHERE ROW_SCHEMA_VERSION = 2`
      + ` AND ENVIRONMENT = ${sqlValue(environment)} AND BATCH_KEY = ${sqlValue(batchKey)}`
      + ` ORDER BY SOURCE_MODIFIED_AT ASC, RECORD_KEY ASC LIMIT ${config.maxBatchSize + 1}`);
    invariant(rows.length <= config.maxBatchSize, 'OUTBOX_BATCH_INVALID',
      'Analytics durable batch exceeds the configured bound.');
    return rows.filter((row) => !TERMINAL_STATUSES.has(row.SYNC_STATUS));
  }

  function dailyCallGrain(seed) {
    invariant(seed.RECORD_TYPE === 'call' && seed.ENVIRONMENT === 'development'
      && /^\d{4}-\d{2}-\d{2}$/.test(seed.SOURCE_DATE_UTC),
    'ROLLUP_QUERY_INVALID', 'Analytics daily-rollup query is invalid.');
    return `FROM ${outbox} WHERE ROW_SCHEMA_VERSION = 2`
      + ` AND RECORD_TYPE = 'call' AND ENVIRONMENT = ${sqlValue(seed.ENVIRONMENT)}`
      + ` AND CLIENT_KEY = ${sqlValue(seed.CLIENT_KEY)}`
      + ` AND DEPLOYMENT_KEY = ${sqlValue(seed.DEPLOYMENT_KEY)}`
      + ` AND CONFIGURATION_VERSION = ${sqlValue(seed.CONFIGURATION_VERSION)}`
      + ` AND ENGAGEMENT_TYPE = ${sqlValue(seed.ENGAGEMENT_TYPE)}`
      + ` AND METRIC_VERSION = ${sqlValue(seed.METRIC_VERSION)}`
      + ` AND SOURCE_DATE_UTC = ${sqlValue(seed.SOURCE_DATE_UTC)}`;
  }

  async function hasUnresolvedRollupPeer(last) {
    // Check beyond the current batch and any scheduling delay. Earlier keys
    // already passed hasOlderUnresolved. One later sibling is enough to defer.
    const rows = await query(outbox, `SELECT OUTBOX_KEY ${dailyCallGrain(last)}`
      + ` AND SOURCE_MODIFIED_AT = ${sqlValue(last.SOURCE_MODIFIED_AT)}`
      + ` AND RECORD_KEY > ${sqlValue(last.RECORD_KEY)}`
      + " AND (SYNC_STATUS IS NULL OR SYNC_STATUS != 'Succeeded') LIMIT 1");
    return rows.length > 0;
  }

  async function listRollupCalls(seed, batchKey, limit) {
    invariant(/^[a-f0-9]{64}$/.test(batchKey)
      && Number.isSafeInteger(limit) && limit >= 1 && limit <= config.maxRollupCalls,
    'ROLLUP_QUERY_INVALID', 'Analytics daily-rollup query is invalid.');
    const rows = await query(outbox, `SELECT * ${dailyCallGrain(seed)}`
      + ` AND (SYNC_STATUS = 'Succeeded' OR (SYNC_STATUS = 'Claimed'`
      + ` AND PROVIDER_STATE = ${sqlValue(FULL_FACT_VERIFIED)} AND BATCH_KEY = ${sqlValue(batchKey)}))`
      + ` ORDER BY SOURCE_MODIFIED_AT ASC, RECORD_KEY ASC LIMIT ${limit + 1}`);
    invariant(rows.length <= limit, 'ROLLUP_BOUND_EXCEEDED',
      'Analytics daily-rollup source exceeds the approved per-day bound.');
    return rows;
  }

  async function providerIdentityRows(row) {
    return query(outbox, `SELECT * FROM ${outbox}`
      + ` WHERE ROW_SCHEMA_VERSION = 2 AND RECORD_TYPE = ${sqlValue(row.RECORD_TYPE)}`
      + ` AND ENVIRONMENT = ${sqlValue(row.ENVIRONMENT)}`
      + ` AND CLIENT_KEY = ${sqlValue(row.CLIENT_KEY)}`
      + ` AND DEPLOYMENT_KEY = ${sqlValue(row.DEPLOYMENT_KEY)}`
      + ` AND RECORD_KEY = ${sqlValue(row.RECORD_KEY)}`
      + ` AND SOURCE_MODIFIED_AT = ${sqlValue(row.SOURCE_MODIFIED_AT)} LIMIT 2`);
  }

  async function hasOutboxOwnershipConflict(row) {
    // Status can change between reads. Every independent snapshot must still
    // be operational. QualificationOnly reserves an identity without owning it.
    if (!isOutboxSyncStatus(row.SYNC_STATUS)) return true;
    const matches = (owners) => owners.length === 1 && isOutboxSyncStatus(owners[0].SYNC_STATUS)
      && sameRowId(owners[0], row)
      && OUTBOX_IMMUTABLE.every((column) => same(owners[0][column], row[column]));
    const keyedRows = await query(outbox, `SELECT * FROM ${outbox}`
      + ` WHERE OUTBOX_KEY = ${sqlValue(row.OUTBOX_KEY)} LIMIT 2`);
    return !matches(keyedRows) || !matches(await providerIdentityRows(row));
  }

  // Selecting the v2 columns succeeds even on a mixed table that requires
  // unrelated v1 values or starts a second queue through a Pending default.
  // Inspect the physical target before dispatch. Never seed legacy work.
  async function insertableOutbox() {
    let table;
    let columns;
    try {
      table = app.datastore().table(outbox);
      columns = await withTimeout(() => table.getAllColumns(), config.platformTimeoutMs,
        { code: 'OUTBOX_SCHEMA_UNVERIFIED' });
    } catch {
      throw new AnalyticsSyncError('OUTBOX_SCHEMA_UNVERIFIED', 'Outbox column metadata is unavailable.');
    }
    const system = new Set(['ROWID', 'CREATORID', 'CREATEDTIME', 'MODIFIEDTIME']);
    const remaining = new Set(OUTBOX_COLUMNS);
    invariant(Array.isArray(columns) && columns.length >= remaining.size
      && columns.length <= remaining.size + system.size,
    'OUTBOX_SCHEMA_UNVERIFIED', 'Outbox column inventory differs from the v2 insert contract.');
    for (const column of columns) {
      const name = column?.column_name;
      if (system.delete(name)) continue;
      invariant(remaining.delete(name), 'OUTBOX_SCHEMA_UNVERIFIED', 'Outbox column name is unexpected or repeated.');
      const [type, length] = OUTBOX_SCHEMA[name];
      invariant(column.data_type === type && (column.max_length === length || column.max_length === String(length))
        && column.is_mandatory === false && column.is_unique === (name === 'OUTBOX_KEY')
        && (column.default_value === undefined || column.default_value === null)
        && (name !== 'PAYLOAD_JSON' || (column.audit_consent === true && column.search_index_enabled === false)),
      'OUTBOX_SCHEMA_UNVERIFIED', 'Outbox columns differ from the v2 insert contract.');
    }
    invariant(remaining.size === 0, 'OUTBOX_SCHEMA_UNVERIFIED', 'Outbox column inventory is incomplete.');
    return table;
  }

  async function ensureOutbox(candidate) {
    parseOutboxRow(candidate, config.environment);
    let current = await unique(outbox, 'OUTBOX_KEY', candidate.OUTBOX_KEY);
    if (!current) {
      const owners = await providerIdentityRows(candidate);
      invariant(owners.length <= 1, 'DURABLE_OWNERSHIP_AMBIGUOUS',
        'Analytics provider identity returned multiple rows.');
      current = owners[0] || null;
      if (!current) {
        const normalized = validatePatch(candidate, OUTBOX_COLUMNS);
        const table = await insertableOutbox();
        try {
          await withTimeout(() => table.insertRow(normalized),
            config.platformTimeoutMs,
            { code: 'DATASTORE_TIMEOUT', retryable: true, ambiguous: true });
        } catch (error) {
          if (!(error instanceof AnalyticsSyncError)) {
            // Duplicate and ambiguous insert outcomes are resolved by exact readback below.
          }
        }
        current = await unique(outbox, 'OUTBOX_KEY', candidate.OUTBOX_KEY);
      }
    }
    invariant(current, 'OUTBOX_WRITE_AMBIGUOUS',
      'Analytics outbox insert could not be read back.', { ambiguous: true });
    invariant(isOutboxSyncStatus(current.SYNC_STATUS), 'DURABLE_OWNERSHIP_AMBIGUOUS',
      'Analytics outbox owner has no recognized sync status.');
    parseOutboxRow(current, config.environment);
    invariant(OUTBOX_IMMUTABLE.every((column) => same(current[column], candidate[column]))
      || sameLegacyDailyMetricVersion(current, candidate),
      'DURABLE_IDEMPOTENCY_CONFLICT', 'Analytics outbox insert readback conflicts.');
    invariant(!(await hasOutboxOwnershipConflict(current)), 'DURABLE_OWNERSHIP_AMBIGUOUS',
      'Analytics outbox ownership is ambiguous.');
    return current;
  }

  async function claim(row, claimState) {
    const now = Date.parse(claimState.nowIso);
    // Batch recovery can bypass the due query. Never promote a held, terminal
    // or unknown state to Claimed, even when its version still matches.
    invariant(Number.isFinite(now) && (DUE_STATUSES.includes(row.SYNC_STATUS) || row.SYNC_STATUS === 'Claimed')
      && (!row.BATCH_KEY || row.BATCH_KEY === claimState.batchKey),
      'OUTBOX_CLAIM_INVALID', 'Analytics claim is invalid.');
    if (row.SYNC_STATUS === 'Claimed') {
      invariant(Date.parse(row.LEASE_EXPIRES_AT) <= now, 'OUTBOX_CLAIM_BUSY',
        'Analytics outbox lease is still active.', { retryable: true });
    }
    const currentFence = Number(row.FENCE_VERSION);
    const currentClaims = Number(row.CLAIM_COUNT);
    invariant(Number.isSafeInteger(currentFence) && currentFence >= 0
      && Number.isSafeInteger(currentClaims) && currentClaims >= 0,
    'OUTBOX_CLAIM_INVALID', 'Analytics claim counters are invalid.');
    return conditionalUpdate(outbox, OUTBOX_COLUMNS, row, {
      SYNC_STATUS: 'Claimed',
      BATCH_KEY: claimState.batchKey,
      LEASE_OWNER: claimState.leaseOwner,
      [LEASE_PROOF_COLUMN]: claimState.leaseToken,
      LEASE_EXPIRES_AT: claimState.leaseExpiresIso,
      CLAIM_COUNT: currentClaims + 1,
      FENCE_VERSION: currentFence + 1,
      UPDATED_AT: claimState.nowIso,
    }, {
      FENCE_VERSION: currentFence,
      SYNC_STATUS: row.SYNC_STATUS,
      UPDATED_AT: row.UPDATED_AT,
    });
  }

  async function patchClaim(row, patch, release = false) {
    invariant(row.SYNC_STATUS === 'Claimed' && typeof row[LEASE_PROOF_COLUMN] === 'string',
      'OUTBOX_CLAIM_INVALID', 'Analytics claimed row is invalid.');
    const currentFence = Number(row.FENCE_VERSION);
    const changed = {
      ...patch,
      FENCE_VERSION: currentFence + 1,
      ...(release ? { LEASE_OWNER: null, [LEASE_PROOF_COLUMN]: null,
        LEASE_EXPIRES_AT: null } : {}),
    };
    return conditionalUpdate(outbox, OUTBOX_COLUMNS, row, changed, {
      FENCE_VERSION: currentFence,
      SYNC_STATUS: 'Claimed',
      [LEASE_PROOF_COLUMN]: row[LEASE_PROOF_COLUMN],
    });
  }

  async function hasOlderUnresolved(first, batchKey) {
    // Only success closes an earlier fact. Exempt peers claimed for this
    // operation, never a failed row filtered out of a recovered batch.
    const earlier = `(SOURCE_MODIFIED_AT < ${sqlValue(first.SOURCE_MODIFIED_AT)}`
      + ` OR (SOURCE_MODIFIED_AT = ${sqlValue(first.SOURCE_MODIFIED_AT)}`
      + ` AND RECORD_KEY < ${sqlValue(first.RECORD_KEY)}))`;
    const rows = await query(outbox, `SELECT OUTBOX_KEY FROM ${outbox}`
      + ` WHERE ROW_SCHEMA_VERSION = 2 AND ENVIRONMENT = ${sqlValue(first.ENVIRONMENT)}`
      + ` AND RECORD_TYPE = ${sqlValue(first.RECORD_TYPE)}`
      + ` AND CLIENT_KEY = ${sqlValue(first.CLIENT_KEY)}`
      + ` AND DEPLOYMENT_KEY = ${sqlValue(first.DEPLOYMENT_KEY)}`
      + ` AND (SYNC_STATUS IS NULL OR SYNC_STATUS != 'Succeeded') AND ${earlier}`
      + ` AND (BATCH_KEY IS NULL OR BATCH_KEY != ${sqlValue(batchKey)}`
      + " OR SYNC_STATUS IS NULL OR SYNC_STATUS != 'Claimed') LIMIT 1");
    return rows.length > 0;
  }

  function checkpointCompatibility(row) {
    const target = config.provider?.targets?.[row.RECORD_TYPE];
    invariant(/^[a-f0-9]{64}$/.test(row.CHECKPOINT_KEY)
      && row.CHECKPOINT_KEY === checkpointKey(row) && Number(row.ROW_SCHEMA_VERSION) === 2
      && row.ENVIRONMENT === 'development' && row.TARGET_TABLE_ALIAS === row.RECORD_TYPE
      && outbox === ARTIFACT_OUTBOX_TABLE && /^\d{3,30}$/.test(config.provider?.workspaceId)
      && Object.hasOwn(TARGET_TABLE_NAMES, row.RECORD_TYPE)
      && target && target.table === TARGET_TABLE_NAMES[row.RECORD_TYPE]
      && /^\d{3,30}$/.test(target.viewId),
    'CHECKPOINT_BINDING_UNVERIFIED', 'Checkpoint compatibility requires the exact import binding.');
    return { CheckpointKey: row.CHECKPOINT_KEY, TargetEnvironment: 'Development',
      RecordType: row.RECORD_TYPE, SourceTableName: outbox,
      TargetWorkspaceId: config.provider.workspaceId, TargetViewId: target.viewId,
      MatchColumns: IMPORT_MATCH_COLUMNS.join(','), SyncEnabled: false };
  }

  // A deterministic v2 key omits the physical source and provider destination.
  // A retained binding must stay complete and inert, including on replay.
  function retainedBinding(row) {
    const names = Object.keys(row).filter(name => LEGACY_NAMES.has(name.toLowerCase()));
    if (!names.length) return null;
    const binding = checkpointCompatibility(row);
    invariant(ROW_ID_PATTERN.test(String(row.ROWID)) && names.length === LEGACY_NAMES.size
      && Object.entries(binding).every(([name, value]) =>
        Object.hasOwn(row, name) && (name === 'SyncEnabled'
          ? row[name] === false || (typeof row[name] === 'string' && row[name].toLowerCase() === 'false')
          : row[name] === value)),
    'CHECKPOINT_OWNERSHIP_CONFLICT', 'Checkpoint compatibility differs from its import binding.');
    return binding;
  }

  function requireSameCheckpoint(row, previous) {
    invariant(sameRowId(row, previous)
      && ownerColumns.every(name => same(row[name], previous[name]))
      && Boolean(retainedBinding(row)) === Boolean(retainedBinding(previous)),
    'CHECKPOINT_OWNERSHIP_CONFLICT', 'Checkpoint ownership changed during verification.');
  }

  // Both queues share this key. On the retained Development checkpoint table
  // either index can already be owned, even if the other field is unpopulated.
  // A missing compatibility projection cannot prove which queue owns a row.
  async function readImportCheckpointOwner(row) {
    const key = checkpointKey(row);
    const rows = await query(checkpoint, `SELECT * FROM ${checkpoint} WHERE CHECKPOINT_KEY = ${sqlValue(key)}`
      + ` OR CheckpointKey = ${sqlValue(key)} LIMIT 2`);
    if (rows.length === 0) return null;
    const current = rows[0];
    invariant(rows.length === 1 && current.CHECKPOINT_KEY === key
      && (typeof current.ROWID === 'string' || Number.isSafeInteger(current.ROWID))
      && (!successor || (current.SOURCE_REVISION === config.sourceRevision && row.SOURCE_REVISION === config.sourceRevision))
      && ['ENVIRONMENT', 'RECORD_TYPE', 'CLIENT_KEY', 'DEPLOYMENT_KEY'].every(name => current[name] === row[name])
      && retainedBinding(current),
    'CHECKPOINT_OWNERSHIP_CONFLICT', 'Analytics checkpoint has no unique matching owner.');
    return String(current.ROWID);
  }

  async function insertCheckpoint(row) {
    const normalized = validatePatch({ ...row, VERSION: 0 }, CHECKPOINT_COLUMNS);
    const table = app.datastore().table(checkpoint);
    invariant(typeof table.getAllColumns === 'function', 'CHECKPOINT_SCHEMA_UNVERIFIED',
      'Checkpoint insertion requires complete current column metadata.');
    let columns;
    try {
      columns = await withTimeout(() => table.getAllColumns(), config.platformTimeoutMs,
        { code: 'DATASTORE_TIMEOUT', retryable: true });
    } catch (error) {
      if (error instanceof AnalyticsSyncError) throw error;
      throw new AnalyticsSyncError('DATASTORE_OPERATION_FAILED',
        'Checkpoint column metadata could not be verified.', { retryable: true });
    }
    invariant(Array.isArray(columns) && columns.length > 0 && columns.length <= 100
      && columns.every(column => column && typeof column.column_name === 'string'
        && typeof column.is_mandatory === 'boolean')
      && new Set(columns.map(column => column.column_name.toLowerCase())).size === columns.length
      && CHECKPOINT_COLUMNS.every(name => columns.some(column => column.column_name === name)),
    'CHECKPOINT_SCHEMA_UNVERIFIED', 'Checkpoint column metadata is incomplete or conflicting.');

    // Concurrent inserts converge on CHECKPOINT_KEY. The older CheckpointKey
    // constraint cannot establish ownership for this v2 lookup.
    const key = columns.find(column => column.column_name === 'CHECKPOINT_KEY');
    invariant(key.data_type === 'varchar' && (key.max_length === 64 || key.max_length === '64')
      && key.is_unique === true && key.is_mandatory === false,
    'CHECKPOINT_SCHEMA_UNVERIFIED', 'Checkpoint v2 key metadata differs from the ownership contract.');

    // Some accepted tables retain mandatory v1 columns beside the nullable v2
    // contract. Populate only new rows, from the same trusted import binding;
    // never relax those columns, rewrite old rows, or enable the legacy lane.
    const present = columns.filter(column => LEGACY_NAMES.has(column.column_name.toLowerCase()));
    let compatibility = {};
    if (present.length) {
      invariant(present.length === LEGACY_NAMES.size && present.every(column =>
        column.is_mandatory === true && column.is_unique === (column.column_name === 'CheckpointKey')
        && (column.column_name === 'SyncEnabled' ? column.data_type === 'boolean'
          : column.data_type === 'varchar' && Number(column.max_length) === LEGACY_LENGTHS[column.column_name])),
      'CHECKPOINT_SCHEMA_UNVERIFIED', 'Checkpoint legacy compatibility metadata differs.');
      compatibility = checkpointCompatibility(row);
    }
    const inserted = { ...normalized, ...compatibility };
    invariant(columns.every(column => !column.is_mandatory
      || Object.hasOwn(inserted, column.column_name)
      || (column.default_value !== undefined && column.default_value !== null && column.default_value !== '')),
    'CHECKPOINT_SCHEMA_UNVERIFIED', 'Checkpoint schema has an unsupported required column.');
    try {
      await withTimeout(() => table.insertRow(inserted),
        config.platformTimeoutMs,
        { code: 'DATASTORE_TIMEOUT', retryable: true, ambiguous: true });
    } catch (error) {
      if (!(error instanceof AnalyticsSyncError)) {
        // Duplicate and timeout outcomes are both resolved by deterministic readback below.
      }
    }
    const readback = await unique(checkpoint, 'CHECKPOINT_KEY', row.CHECKPOINT_KEY);
    invariant(readback, 'CHECKPOINT_WRITE_AMBIGUOUS',
      'Analytics checkpoint insert could not be read back.', { ambiguous: true });
    invariant(Boolean(retainedBinding(readback)) === Boolean(present.length)
      && Object.entries(compatibility).every(([name, value]) => same(readback[name], value)),
      'CHECKPOINT_OWNERSHIP_CONFLICT', 'Checkpoint compatibility readback differs from its import binding.');
    return readback;
  }

  async function upsertCheckpoint(candidate) {
    invariant(candidate.ROW_SCHEMA_VERSION === 2 && candidate.ENVIRONMENT === config.environment
      && (!successor || candidate.SOURCE_REVISION === config.sourceRevision)
      && candidate.TARGET_TABLE_ALIAS === candidate.RECORD_TYPE
      && candidate.CHECKPOINT_KEY === checkpointKey(candidate),
    'CHECKPOINT_BINDING_UNVERIFIED', 'Checkpoint candidate does not identify its source partition.');
    let current = await unique(checkpoint, 'CHECKPOINT_KEY', candidate.CHECKPOINT_KEY);
    if (!current) current = await insertCheckpoint(candidate);
    invariant(ownerColumns.every(name => same(current[name], candidate[name])),
    'CHECKPOINT_OWNERSHIP_CONFLICT', 'Analytics checkpoint ownership conflicts.');
    retainedBinding(current);
    const currentComparable = {
      SOURCE_MODIFIED_AT: current.LAST_SOURCE_MODIFIED_AT,
      RECORD_KEY: current.LAST_RECORD_KEY,
    };
    const candidateComparable = {
      SOURCE_MODIFIED_AT: candidate.LAST_SOURCE_MODIFIED_AT,
      RECORD_KEY: candidate.LAST_RECORD_KEY,
    };
    if (compareWatermark(currentComparable, candidateComparable) >= 0) return current;
    for (let index = 0; index < 5; index += 1) {
      const version = Number(current.VERSION);
      invariant(Number.isSafeInteger(version) && version >= 0, 'CHECKPOINT_INVALID',
        'Analytics checkpoint version is invalid.');
      const patch = { ...candidate, CREATED_AT: current.CREATED_AT, VERSION: version + 1 };
      for (const name of ownerColumns) delete patch[name];
      // Both advancement and report re-attestation increment VERSION.
      // On the retained table spend the fifth predicate on the immutable
      // revision instead of a second clock for those same writes.
      const expected = { CHECKPOINT_KEY: candidate.CHECKPOINT_KEY, VERSION: version };
      if (successor) expected.SOURCE_REVISION = config.sourceRevision;
      if (!successor || !retainedBinding(current)) expected.UPDATED_AT = current.UPDATED_AT;
      const updated = await conditionalUpdate(checkpoint, CHECKPOINT_COLUMNS, current, patch, expected);
      if (updated) return updated;
      const previous = current;
      current = await unique(checkpoint, 'CHECKPOINT_KEY', candidate.CHECKPOINT_KEY);
      invariant(current, 'CHECKPOINT_INVALID', 'Analytics checkpoint disappeared.');
      requireSameCheckpoint(current, previous);
      const observed = {
        SOURCE_MODIFIED_AT: current.LAST_SOURCE_MODIFIED_AT,
        RECORD_KEY: current.LAST_RECORD_KEY,
      };
      if (compareWatermark(observed, candidateComparable) >= 0) return current;
    }
    throw new AnalyticsSyncError('CHECKPOINT_CONCURRENCY_CONFLICT',
      'Analytics checkpoint did not converge.', { retryable: true });
  }

  async function readiness() {
    await insertableOutbox();
    await query(outbox, `SELECT ${OUTBOX_COLUMNS.join(', ')} FROM ${outbox}`
      + ' WHERE ROW_SCHEMA_VERSION = 2 LIMIT 1');
    await query(checkpoint, `SELECT ${CHECKPOINT_COLUMNS.join(', ')} FROM ${checkpoint}`
      + ' WHERE ROW_SCHEMA_VERSION = 2 LIMIT 1');
    return Object.freeze({ tableCount: 2, rowSchemaVersion: 2 });
  }

  function validateReportScope(scope) {
    const keys = ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
      'ENGAGEMENT_TYPE', 'ENVIRONMENT', 'SOURCE_REVISION'];
    invariant(scope && typeof scope === 'object' && !Array.isArray(scope)
      && Object.keys(scope).sort().join(',') === [...keys].sort().join(',')
      && /^[a-f0-9]{64}$/.test(scope.CLIENT_KEY) && /^[a-f0-9]{64}$/.test(scope.DEPLOYMENT_KEY)
      && typeof scope.CONFIGURATION_VERSION === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(scope.CONFIGURATION_VERSION)
      && scope.ENVIRONMENT === 'development' && scope.ENGAGEMENT_TYPE === 'free_test'
      && /^[a-f0-9]{40}$/.test(scope.SOURCE_REVISION) && scope.SOURCE_REVISION === config.sourceRevision,
    'REPORT_SCOPE_INVALID', 'Report source scope is invalid.');
  }

  /** Read every v2 report-source version in one client/deployment partition.
   * Do not filter configuration, revision or status in SQL: an incompatible or
   * unresolved row must reach the report validator, not disappear from evidence.
   * No write, import or checkpoint refresh is performed by this read boundary.
   */
  async function listReportRows(scope, options = {}) {
    validateReportScope(scope);
    const { budget, assertActive } = reportOperationContext(options);
    const result = [];
    for (const type of REPORT_RECORD_TYPES) {
      assertActive();
      budget?.consume('source_read');
      const rows = await query(outbox, `SELECT * FROM ${outbox} WHERE ROW_SCHEMA_VERSION = 2`
        + ` AND ENVIRONMENT = ${sqlValue(scope.ENVIRONMENT)}`
        + ` AND CLIENT_KEY = ${sqlValue(scope.CLIENT_KEY)}`
        + ` AND DEPLOYMENT_KEY = ${sqlValue(scope.DEPLOYMENT_KEY)}`
        + ` AND RECORD_TYPE = ${sqlValue(type)} ORDER BY ROWID ASC LIMIT ${REPORT_SOURCE_PAGE_SIZE}`);
      assertActive();
      invariant(rows.length < REPORT_SOURCE_PAGE_SIZE, 'REPORT_SOURCE_BOUND_EXCEEDED',
        'Report source history is incomplete at the bounded query limit.');
      invariant(rows.every((row) => row.RECORD_TYPE === type
        && ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'ENVIRONMENT'].every((key) => row[key] === scope[key])),
      'REPORT_SCOPE_INVALID', 'Report source readback crosses its requested partition.');
      result.push(...structuredClone(rows));
    }
    return result;
  }

  async function getReportCheckpoint(scope, recordType, options = {}) {
    validateReportScope(scope);
    const { budget, assertActive } = reportOperationContext(options);
    invariant(REPORT_RECORD_TYPES.includes(recordType), 'REPORT_SCOPE_INVALID',
      'Report checkpoint type is invalid.');
    const key = checkpointKey({ ...scope, RECORD_TYPE: recordType });
    assertActive();
    budget?.consume('source_read');
    const row = await unique(checkpoint, 'CHECKPOINT_KEY', key);
    assertActive();
    invariant(row === null || (row.CHECKPOINT_KEY === key && row.RECORD_TYPE === recordType
      && ['CLIENT_KEY', 'DEPLOYMENT_KEY', 'ENVIRONMENT', 'SOURCE_REVISION'].every((column) => row[column] === scope[column])),
    'REPORT_SCOPE_INVALID', 'Report checkpoint readback crosses its requested partition.');
    if (row) retainedBinding(row);
    return row === null ? null : structuredClone(row);
  }

  /** Re-attest an already imported checkpoint after complete report agreement.
   * The additive digest is intentionally outside ordinary import/readiness
   * columns: this held path cannot make existing jobs require a schema change.
   * A failed/unknown UPDATE is never replayed; independent readback resolves it.
   */
  async function reattestReportCheckpoint(scope, recordType, expected, verification, options = {}) {
    validateReportScope(scope);
    const { budget, assertActive } = reportOperationContext(options);
    const patch = checkpointVerificationPatch(scope, recordType, expected, verification);
    const desired = { ...expected, ...patch };
    const current = await getReportCheckpoint(scope, recordType, options);
    invariant(sameRowId(current, expected), 'REPORT_CHECKPOINT_CONFLICT',
      'Report checkpoint physical ownership changed.');
    requireSameCheckpoint(current, expected);
    if (checkpointState(current) === checkpointState(desired)) return current;
    invariant(checkpointState(current) === checkpointState(expected), 'REPORT_CHECKPOINT_CONFLICT',
      'Report checkpoint changed during verification.');
    const changed = validatePatch(patch, [...CHECKPOINT_COLUMNS, 'REPORT_VERIFICATION_DIGEST']);
    const predicates = validatePatch({ VERSION: Number(expected.VERSION), UPDATED_AT: expected.UPDATED_AT,
      LAST_SOURCE_MODIFIED_AT: expected.LAST_SOURCE_MODIFIED_AT, SOURCE_REVISION: scope.SOURCE_REVISION }, CHECKPOINT_COLUMNS);
    const setClause = Object.entries(changed).sort().map(([key, value]) => `${key} = ${sqlValue(value)}`).join(', ');
    const whereClause = Object.entries(predicates).sort().map(([key, value]) => `${key} = ${sqlValue(value)}`).join(' AND ');
    assertActive();
    budget?.consume('checkpoint_write');
    try {
      await execute(`UPDATE ${checkpoint} SET ${setClause} WHERE ROWID = ${current.ROWID} AND ${whereClause}`, true);
    } catch {
      // A timeout can follow a committed update. Resolve only by exact readback;
      // never increment the version or refresh time again on an uncertain write.
    }
    assertActive();
    const readback = await getReportCheckpoint(scope, recordType, options);
    invariant(sameRowId(readback, expected) && checkpointState(readback) === checkpointState(desired),
      'REPORT_CHECKPOINT_WRITE_UNCONFIRMED', 'Report checkpoint verification requires reconciliation.', { ambiguous: true });
    requireSameCheckpoint(readback, expected);
    return readback;
  }

  return Object.freeze({
    listDue, listBatch, hasUnresolvedRollupPeer, listRollupCalls, ensureOutbox, claim, patchClaim,
    hasOlderUnresolved, hasOutboxOwnershipConflict, readImportCheckpointOwner, upsertCheckpoint, readiness,
    async requireOutboxSchema() { await insertableOutbox(); },
    listReportRows, getReportCheckpoint, reattestReportCheckpoint,
  });
}

module.exports = {
  createCatalystStore, sqlValue, unwrapRows, OUTBOX_COLUMNS, OUTBOX_IMMUTABLE,
  CHECKPOINT_COLUMNS,
  REPORT_SOURCE_PAGE_SIZE,
};
