'use strict';

// Private Development host only. The terminal reader owns restoration and
// candidate verification. This adapter owns one receipt, never the import.
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { isDeepStrictEqual: same } = require('node:util');
const { canonicalJson, sha256 } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { keyedDigest } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/security');
const { invariant } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/errors');
const { APPROVED_TABLES } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/config');

const TABLE = APPROVED_TABLES.EVENT_RECEIPT_TABLE;
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const rowId = v => typeof v === 'string' && /^[1-9][0-9]{0,29}$/.test(v);
function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Restored batch ownership requires reconciliation.', { httpStatus: 409 });
}

function principal(app, projectId, method) {
  const { config, credential } = app;
  const create = app[method];
  check(Object.isFrozen(config) && config.projectId === projectId && config.environment?.toLowerCase() === 'development'
    && typeof create === 'function');
  return () => check(app.config === config && app.credential === credential && app[method] === create
    && credential.strictScope === true && credential.getCurrentUser() === 'user'
    && credential.getCurrentUserType() === 'user');
}

/** Bind only an independently approved grant. A verifier has no insertion capability. */
function createRestoredBatchReservation(options) {
  return reservation(options, 'batch');
}

// A final has its own grant and approval digest. The physical key stays
// shared so reusing the first grant for a different effect cannot succeed.
function createRestoredFinalReservation(options) {
  return reservation(options, 'final');
}

function createRestoredCrmReservation(options) {
  return reservation(options, 'summary');
}

function reservation({ config, grant, reader, writer = null, readAccess, now = Date.now }, stage) {
  const summary = stage === 'summary';
  const postSettlement = stage !== 'batch';
  const { projectId, sourceRevision, platformTimeoutMs: timeout, tables } = config;
  const { deploymentId, scope, inventoryDigest, grantDigest, readerHash, writerHash, tableHash } = grant;
  const reference = { scope, projectId, deploymentId, sourceRevision, inventoryDigest };
  if (postSettlement) {
    const { settlementDigest, finalSourceDigest } = grant;
    check(digest(settlementDigest) && digest(finalSourceDigest));
    Object.assign(reference, { settlementDigest, finalSourceDigest });
  }
  if (summary) {
    const { archivedFinalRowId, fullHistoryDigest, operationTableHash } = grant;
    check(rowId(archivedFinalRowId) && digest(fullHistoryDigest) && digest(operationTableHash)
      && tables.OPERATION_TABLE === APPROVED_TABLES.OPERATION_TABLE);
    Object.assign(reference, { archivedFinalRowId, fullHistoryDigest, operationTableHash });
  }
  const pinned = { ...reference, grantDigest, readerHash, writerHash, tableHash, outbox: tables.ANALYTICS_OUTBOX_TABLE };
  check(Object.isFrozen(config) && Object.isFrozen(tables) && config.environment === 'development'
    && config.mailMode === 'dry_run' && tables.EVENT_RECEIPT_TABLE === TABLE
    && pinned.outbox === APPROVED_TABLES.ANALYTICS_OUTBOX_TABLE
    && rowId(projectId) && typeof sourceRevision === 'string' && /^[a-f0-9]{40}$/.test(sourceRevision)
    && typeof deploymentId === 'string' && /^telnyx_dev_v1_[A-Za-z0-9_-]{1,86}$/.test(deploymentId)
    && [scope, inventoryDigest, grantDigest, readerHash, writerHash, tableHash].every(digest)
    && same(grant, pinned) && readerHash !== writerHash && typeof readAccess === 'function'
    && Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 5000);
  const audit = principal(reader, projectId, 'zcql');
  const insert = writer && principal(writer, projectId, 'datastore');
  // One key per approved grant, even across deployments, fresh workers
  // and different batch owners. Never include the random winner in the key.
  const key = 'report_stage_' + grantDigest;
  const binding = sha256(canonicalJson(pinned));
  // Refreshes may narrow the original grant. A later check cannot renew it.
  let last = 0, expires = Infinity, opened = false, attempted = false, acquired, archive;

  function receipt(batchOwner, attempt, receivedAt) {
    const data = canonicalJson({ attempt, batchOwner, binding });
    return { EVENT_KEY: key, RECEIPT_KIND: 'telnyx_report_stage', EVENT_TYPE: 'reserve_' + stage,
      DEPLOYMENT_ID: deploymentId, EVENT_DATA_JSON: data,
      PAYLOAD_FINGERPRINT: keyedDigest(config.eventSecret, 'telnyx-report-stage-v1', [key, data, receivedAt]),
      SOURCE_REVISION: sourceRevision, SOURCE_ENVIRONMENT: 'development', STATUS: 'Completed',
      RECEIPT_VERSION: 1, ATTEMPT_COUNT: 1, RECEIVED_AT: receivedAt, PROCESSED_AT: receivedAt };
  }

  // Retain the first physical identity across the final SDK login check.
  // A cold verifier sees the original sealed owner but can never take it.
  async function stored(checkActive) {
    const projection = 'EVENT_KEY, RECEIPT_KIND, EVENT_TYPE, DEPLOYMENT_ID, EVENT_DATA_JSON, PAYLOAD_FINGERPRINT, ' +
      'SOURCE_REVISION, SOURCE_ENVIRONMENT, STATUS, RECEIPT_VERSION, ATTEMPT_COUNT, RECEIVED_AT, PROCESSED_AT';
    checkActive();
    const rows = structuredClone(await reader.zcql().executeZCQLQuery(
      'SELECT ROWID, ' + projection + " FROM " + TABLE + " WHERE EVENT_KEY = '" + key + "' LIMIT 2"));
    const at = checkActive();
    if (same(rows, [])) return null;
    const row = rows[0][TABLE];
    const { ROWID, RECEIVED_AT } = row;
    const { attempt, batchOwner } = JSON.parse(row.EVENT_DATA_JSON);
    const ms = Date.parse(RECEIVED_AT);
    check(rowId(ROWID) && digest(attempt) && digest(batchOwner) && ms <= at && new Date(ms).toISOString() === RECEIVED_AT);
    for (const field of ['RECEIPT_VERSION', 'ATTEMPT_COUNT']) if (row[field] === '1') row[field] = 1;
    check(same(rows, [{ [TABLE]: { ROWID, ...receipt(batchOwner, attempt, RECEIVED_AT) } }]));
    return row;
  }

  async function run(ref, reserve, inspectFinal) {
    const end = performance.now() + timeout;
    const { signal: source, batchOwner } = ref;
    check(source instanceof AbortSignal && !source.aborted);
    const owner = Object.hasOwn(ref, 'batchOwner');
    check((!owner || digest(batchOwner)) && (!reserve || owner)
      && same(ref, { ...reference, signal: source, ...(owner ? { batchOwner } : {}) }));
    const controller = new AbortController();
    const signal = AbortSignal.any([source, controller.signal, AbortSignal.timeout(timeout)]);
    const closed = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const bounded = operation => Promise.race([operation, closed]);
    function current() {
      audit();
      if (insert) {
        insert();
        check(writer.credential !== reader.credential);
      }
      const at = now();
      check(!signal.aborted && Number.isSafeInteger(at) && at >= last && at < expires
        && performance.now() < end && same(grant, pinned));
      last = at;
      return at;
    }
    async function authorized() {
      const before = current();
      const mode = writer ? 'stage' : 'verify';
      const request = { challenge: randomUUID(), grantDigest, mode: postSettlement ? mode + '_' + stage : mode };
      const proof = await bounded(readAccess(Object.freeze(request), signal));
      const { observedAt, expiresAt } = proof;
      if (!writer) {
        // Both contenders have a valid signed payload. The archive must
        // identify the winning payload as well as its physical row.
        archive ??= { archivedRowId: proof.archivedRowId, archivedFingerprint: proof.archivedFingerprint,
          ...(stage === 'final' ? { archivedFinalRowId: proof.archivedFinalRowId } : {}),
          ...(summary ? { archivedOperationRowId: proof.archivedOperationRowId } : {}) };
        check(rowId(archive.archivedRowId) && digest(archive.archivedFingerprint));
        if (stage === 'final') check(rowId(archive.archivedFinalRowId));
        if (summary) check(rowId(archive.archivedOperationRowId));
      }
      check(Number.isSafeInteger(observedAt) && observedAt >= before && observedAt <= current()
        && Number.isSafeInteger(expiresAt) && same(proof, { ...request, observedAt, expiresAt,
          grant: pinned, active: true, importsHeld: true, uniqueEventKey: true, encryptedAudit: true,
          ...(summary ? { dispatchHeld: true, uniqueOperationKey: true, encryptedSummary: true } : {}),
          readerSelectOnly: true, ...(writer ? { writerInsertOnly: true }
            : { writerDisabled: true, ...archive }) }));
      expires = Math.min(expires, expiresAt);
      current();
    }
    async function confirm(row) {
      await authorized();
      // Run the final source and queue reads after the last permission
      // observation, still inside the receipt/expiry and SDK body fence.
      if (inspectFinal) {
        check(postSettlement && !reserve && await bounded(inspectFinal(signal)) === true);
        current();
      }
      // An ownership change while waiting for the final permission check
      // must block the outbox body, even when a later check would catch it.
      check(same(row, await bounded(stored(current))));
      current();
    }
    try {
      await authorized();
      if (!reserve) {
        if (!owner && writer) {
          // Only the opening schema check may precede acquisition. A
          // complete pre-existing batch needs a cold verification grant.
          check(!attempted && !opened);
          opened = true;
          return true;
        }
        check(!owner || (acquired && acquired.batchOwner === batchOwner));
        const row = await bounded(stored(current));
        check(row && (!acquired || same(row, acquired.row)));
        if (!writer) check(row.ROWID === archive.archivedRowId && row.PAYLOAD_FINGERPRINT === archive.archivedFingerprint);
        await confirm(row);
        acquired ??= { row };
        return true;
      }
      check(!await bounded(stored(current)));
      const candidate = receipt(batchOwner, sha256(randomUUID()), new Date(current()).toISOString());
      const bytes = Buffer.from(JSON.stringify([candidate]));
      const table = writer.datastore().table(TABLE);
      const { requester } = table;
      const send = requester.send;
      const bound = () => check(table.identifier === TABLE && table.requester === requester
        && requester.app === writer && requester.send === send && typeof send === 'function');
      // SDK 3.4.0 retries JSON inserts on socket loss. Use the gateway's
      // one-pull raw body pattern and recheck permission after SDK login.
      let released = false;
      const data = Readable.from((async function* () {
        await authorized();
        bound();
        current();
        released = true;
        yield bytes;
      })());
      bound();
      current();
      try {
        await bounded(send.call(requester, { method: 'POST', path: '/table/' + TABLE + '/row', catalyst: true,
          user: 'user', type: 'raw', data,
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) } }));
      } catch { /* An ambiguous reply is resolved only through the independent reader. */ }
      check(released);
      bound();
      const row = await bounded(stored(current));
      check(row && same(row, { ...candidate, ROWID: row.ROWID }));
      await confirm(row);
      acquired = { row, batchOwner };
      return true;
    } catch { check(false); }
    finally { controller.abort(); }
  }

  function reserveBatch(ref) {
    check(opened && !attempted);
    attempted = true;
    return run(ref, true);
  }
  if (postSettlement) return Object.freeze({
    async authorize(ref, inspectFinal) {
      await run(ref, false, inspectFinal);
      return writer ? true : Object.freeze({ createdAt: acquired.row.RECEIVED_AT,
        rowId: summary ? archive.archivedOperationRowId : archive.archivedFinalRowId });
    },
    ...(writer ? { async [summary ? 'reserveSummary' : 'reserveFinal'](ref) {
      await reserveBatch(ref);
      return acquired.row.RECEIVED_AT;
    } } : {}),
  });
  return Object.freeze({ enqueueForInventoryDigest: inventoryDigest, authorize: ref => run(ref, false),
    ...(writer ? { reserveBatch } : {}) });
}

module.exports = { createRestoredBatchReservation, createRestoredFinalReservation, createRestoredCrmReservation };
