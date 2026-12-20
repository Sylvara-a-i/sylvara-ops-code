'use strict';

// Private Development host. No caller-selected Deal, summary, dispatcher or
// provider action. A pending operation can wake retry_scan, so every grant
// check requires both dispatch and import to be independently held.
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { createRestoredCrmReservation } = require('./create-restored-batch-reservation');
const { createTelnyxFinalSourceReader } = require('./read-reconciled-free-test-input');
const { createRuntimeService } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/runtime-service');
const { createTelnyxCrmStore } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/catalyst-store');
const { canonicalJson, sha256 } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { invariant, RevenueDeskError } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/errors');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'CRM summary requires reconciliation.', { httpStatus: 409 });
}

function createRestoredCrmHandoff({ config, summaryApp, runtimeStore, analyticsStore, inventory, grant,
  reader, writer = null, readAccess, readCompleteScope, now = Date.now }) {
  const write = writer !== null;
  const reservation = createRestoredCrmReservation({ config, grant, reader, writer, readAccess, now });
  const target = createTelnyxCrmStore(summaryApp, config, write);
  const { automaticRestoration, manualRestoration, ...journal } = inventory;
  const manual = Object.hasOwn(inventory, 'manualRestoration');
  const binding = Object.freeze({ ...journal.binding });
  const restoration = Object.freeze({ ...(manual ? manualRestoration : automaticRestoration) });
  const callbacks = [journal.readAdmissionInventory, journal.readTerminalInventory, readCompleteScope, readAccess,
    restoration.readRestoration];
  check((!write || typeof writer === 'object') && summaryApp !== reader && summaryApp !== writer
    && manual !== Object.hasOwn(inventory, 'automaticRestoration')
    && same(Object.keys(journal).sort(), ['admissionKey', 'binding', 'readAdmissionInventory',
      'readTerminalInventory', 'terminalKey'])
    && callbacks.every(fn => typeof fn === 'function') && new Set(callbacks).size === callbacks.length);
  const { inventoryDigest, settlementDigest, finalSourceDigest, fullHistoryDigest, archivedFinalRowId,
    operationTableHash } = grant;
  const reference = Object.freeze({ scope: sha256(canonicalJson(binding)), projectId: config.projectId,
    sourceRevision: config.sourceRevision, deploymentId: binding.deploymentId, inventoryDigest,
    settlementDigest, finalSourceDigest, fullHistoryDigest, archivedFinalRowId, operationTableHash });
  const list = analyticsStore.listReportRows.bind(analyticsStore);
  const unique = runtimeStore.unique.bind(runtimeStore);
  const queryBounded = runtimeStore.queryBounded.bind(runtimeStore);
  const table = config.tables.OPERATION_TABLE;
  let attempted = false;

  async function execute(args) {
    check(!args.length && !attempted);
    attempted = write;
    const started = now();
    const controller = new AbortController();
    let signal = controller.signal, ref = reference;
    const active = () => {
      const at = now();
      check(!signal.aborted && at >= started && at - started <= config.maxSignatureAgeMs);
    };
    const authorize = inspect => reservation.authorize({ ...ref, signal }, inspect);
    let settledAt;
    const readSettledSources = createTelnyxFinalSourceReader({ now, analyticsStore: {
      async listReportRows(scope, options) {
        const rows = structuredClone(await list(scope, { signal: AbortSignal.any([signal, options.signal]) }));
        const final = rows.find(row => row.RECORD_TYPE === 'final_test_result');
        check(final?.ROWID === archivedFinalRowId && rows.filter(row => row.ROWID === archivedFinalRowId).length === 1);
        settledAt = final.UPDATED_AT;
        return rows;
      },
    } });
    const service = createRuntimeService({ config, now, store: { unique, queryBounded },
      telnyxTerminal: { ...journal, binding, ...(manual ? { manualRestoration: restoration } : { automaticRestoration: restoration }),
        readSettledSources, inspectForFinalSourceDigest: finalSourceDigest,
        readCompleteScope: (scope, type, options) =>
          readCompleteScope(scope, type, { signal: AbortSignal.any([signal, options.signal]) }) } });
    async function review(createdAt) {
      active();
      const result = await service.inspectImportedFinal();
      active();
      check(result.inventoryDigest === inventoryDigest && result.settlementDigest === settlementDigest
        && result.fullHistoryDigest === fullHistoryDigest && result.finalSourceDigest === finalSourceDigest);
      if (!createdAt) return result.operation;
      check(createdAt >= settledAt && Date.parse(createdAt) <= now());
      return { ...result.operation, CREATED_AT: createdAt, UPDATED_AT: createdAt };
    }
    // First summary only. Check the unique key and the entire Deal lane
    // separately. A different revision or existing guard needs review.
    async function inspect(expected, saved = null) {
      const byAction = ACTION => queryBounded(table, 'CRM_DEAL_ID', expected.CRM_DEAL_ID, 'UPDATED_AT', 2, { ACTION });
      const [row, summaries, guards] = await Promise.all([
        unique(table, 'OPERATION_KEY', expected.OPERATION_KEY),
        byAction('sync_report_summary'), byAction('report_summary_write_guard'),
      ]);
      active();
      check(same(guards, []) && same(summaries, saved ? [row] : []));
      if (!saved) return row === null;
      check(typeof row?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)
        && (!saved.rowId || row.ROWID === saved.rowId)
        && Object.keys(row).every(k => Object.hasOwn(expected, k) || ['ROWID', 'CREATEDTIME', 'MODIFIEDTIME', 'CREATORID'].includes(k))
        && Object.entries(expected).every(([k, v]) => row[k] === v || (k === 'OPERATION_VERSION' && row[k] === '1')));
      return true;
    }
    try {
      let saved = await authorize(), pending;
      if (write) {
        const first = await review();
        await target.verifySummary(first, () => inspect(first));
        ref = Object.freeze({ ...reference, batchOwner: sha256(randomUUID()) });
        const createdAt = await reservation.reserveSummary({ ...ref, signal });
        saved = { createdAt };
        pending = { ...first, CREATED_AT: createdAt, UPDATED_AT: createdAt };
        try {
          await target.insertSummaryOnce(pending, async () => await inspect(pending) && await authorize(),
            async (deadline, permitted) => {
              signal = AbortSignal.any([controller.signal, deadline]);
              return authorize(async () => permitted() && same(pending, await review(createdAt))
                && await target.verifySummary(pending, () => inspect(pending)) && permitted());
            });
        } catch (error) {
          if (!(error instanceof RevenueDeskError && error.code === 'OUTBOX_WRITE_AMBIGUOUS' && error.ambiguous)) throw error;
        }
        signal = controller.signal;
      } else pending = await review(saved.createdAt);
      await target.verifySummary(pending, async () => {
        await authorize(async () => same(pending, await review(saved.createdAt)) && await inspect(pending, saved));
        return true;
      });
      active();
      return Object.freeze({ status: 'CrmSummaryPendingReportHeld', finalSourceDigest });
    } catch {
      check(false);
    } finally {
      controller.abort();
    }
  }
  return Object.freeze(write ? { stageSummary: (...args) => execute(args) }
    : { verifyPendingSummary: (...args) => execute(args) });
}

module.exports = { createRestoredCrmHandoff };
