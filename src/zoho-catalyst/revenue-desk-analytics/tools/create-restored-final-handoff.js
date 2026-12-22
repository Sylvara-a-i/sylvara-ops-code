'use strict';

// Private Development operation. No route, Job, CRM writer or import client.
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { createRestoredFinalReservation } = require('./create-restored-batch-reservation');
const { createTelnyxSettledSourceReader } = require('./read-reconciled-free-test-input');
const { createRuntimeService } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/runtime-service');
const { createTelnyxFinalStore } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/catalyst-store');
const { recheckPreparedFinal } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/telnyx-terminal');
const { canonicalJson, sha256, createOutboxRow, readOutboxOwnership } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { invariant, RevenueDeskError } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/errors');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Final result requires reconciliation.', { httpStatus: 409 });
}

const finalType = 'final_test_result';
function pending(candidate, createdAt) {
  return createOutboxRow(finalType, JSON.parse(candidate.PAYLOAD_JSON), createdAt);
}

// The gateway's identity lookup also tolerates historical versions. Here
// both independent reads must find the one pristine, never-claimed row.
function requirePending(row, expected, rowId) {
  check(typeof row?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)
    && (!rowId || row.ROWID === rowId)
    && Object.keys(row).every(key => Object.hasOwn(expected, key)
      || ['ROWID', 'CREATEDTIME', 'MODIFIEDTIME', 'CREATORID'].includes(key))
    && Object.entries(expected).every(([key, value]) =>
      row[key] === value || (typeof value === 'number' && row[key] === String(value))));
}

/** One reviewed result, or fresh read-only recovery with the original archive. */
function createRestoredFinalHandoff({ config, outboxApp, runtimeStore, analyticsStore, inventory, grant,
  reader, writer = null, readAccess, readCompleteScope, now = Date.now }) {
  const write = writer !== null;
  check(!write || typeof writer === 'object');
  const reservation = createRestoredFinalReservation({ config, grant, reader, writer, readAccess, now });
  const target = createTelnyxFinalStore(outboxApp, config, write);
  const { automaticRestoration, manualRestoration, ...journal } = inventory;
  const manual = Object.hasOwn(inventory, 'manualRestoration');
  const restoration = Object.freeze({ ...(manual ? manualRestoration : automaticRestoration) });
  const binding = Object.freeze({ ...journal.binding });
  const { inventoryDigest, settlementDigest, finalSourceDigest } = grant;
  const reference = Object.freeze({ scope: sha256(canonicalJson(binding)), projectId: config.projectId,
    sourceRevision: config.sourceRevision, deploymentId: binding.deploymentId, inventoryDigest,
    settlementDigest, finalSourceDigest });
  const callbacks = [journal.readAdmissionInventory, journal.readTerminalInventory,
    restoration.readRestoration, readCompleteScope, readAccess];
  check(manual !== Object.hasOwn(inventory, 'automaticRestoration')
    && callbacks.every(fn => typeof fn === 'function') && new Set(callbacks).size === callbacks.length
    && same(Object.keys(journal).sort(), ['admissionKey', 'binding', 'readAdmissionInventory',
      'readTerminalInventory', 'terminalKey'])
    && outboxApp !== reader && outboxApp !== writer && typeof now === 'function');
  const readRows = analyticsStore.listReportRows.bind(analyticsStore);
  const unique = runtimeStore.unique.bind(runtimeStore);
  const query = runtimeStore.queryBounded.bind(runtimeStore);
  const identity = runtimeStore.uniqueOutboxProviderIdentity.bind(runtimeStore);
  let attempted = false;

  async function execute(args) {
    check(!args.length && !attempted);
    attempted = write;
    const started = now();
    const controller = new AbortController();
    let signal = controller.signal;
    const active = () => {
      const at = now();
      check(!signal.aborted && at >= started && at - started <= config.maxSignatureAgeMs);
    };
    const read = fn => async (...args) => {
      active();
      const result = await fn(...args);
      active();
      return result;
    };
    const store = Object.freeze({ unique: read(unique), queryBounded: read(query),
      uniqueOutboxProviderIdentity: read(async (table, expected) => {
        const row = await identity(table, expected);
        if (row !== null) requirePending(row, expected);
        return row;
      }) });
    const service = input => createRuntimeService({ config, now, store, telnyxTerminal: { ...journal, binding, ...input } });
    const restore = manual ? { manualRestoration: restoration } : { automaticRestoration: restoration };
    const closure = service(restore);
    async function restored() {
      const observed = manual ? await closure.observeManualRestoration() : await closure.observeAutomaticRestoration();
      check(observed.inventoryDigest === inventoryDigest);
    }
    const lookup = candidate => readOutboxOwnership(store, config.tables.ANALYTICS_OUTBOX_TABLE, candidate);
    let ref = reference;
    const authorize = inspect => reservation.authorize({ ...ref, signal }, inspect);

    // The ordinary pre-final reader still rejects every final. Only this
    // recovery pass may isolate one Pending row, then reproduce the exact
    // original settlement and independently rebuild the expected payload.
    async function review(saved = null) {
      if (!manual) await restored();
      let owner;
      const readSettledSources = createTelnyxSettledSourceReader({ now, analyticsStore: {
        async listReportRows(scope, options) {
          const rows = structuredClone(await readRows(scope, { signal: AbortSignal.any([signal, options.signal]) }));
          const finals = rows.filter(row => row.RECORD_TYPE === finalType);
          check(finals.length === (saved ? 1 : 0));
          if (!saved) return rows;
          check(!owner || same(owner, finals[0]));
          owner = finals[0];
          const base = rows.filter(row => row !== owner);
          check(base.every(row => Date.parse(row.UPDATED_AT) <= Date.parse(saved.createdAt)
            && String(row.ROWID) !== owner.ROWID));
          return base;
        },
      } });
      const prepared = await service({
        ...(manual ? restore : {}), readSettledSources, prepareForSettlementDigest: settlementDigest,
        readCompleteScope: (scope, type, options) =>
          readCompleteScope(scope, type, { signal: AbortSignal.any([signal, options.signal]) }),
      }).prepareFinalSources();
      check(prepared.inventoryDigest === inventoryDigest && prepared.finalSourceDigest === finalSourceDigest);
      if (saved) {
        const expected = pending(prepared.finalResultCandidate, saved.createdAt);
        requirePending(owner, expected, saved.rowId);
        await target.verifyFinal(expected, async () => {
          await authorize(async () => {
            // Both a lost reply and a cold restart can outlive the line
            // observation that preceded this final permission check.
            await Promise.all([recheckPreparedFinal(prepared), restored()]);
            requirePending(await lookup(expected), expected, owner.ROWID);
            return true;
          });
          return true;
        });
      }
      return prepared;
    }

    try {
      const archived = await authorize();
      let saved = archived;
      if (write) {
        const prepared = await review();
        const first = prepared.finalResultCandidate;
        await target.verifyFinal(first, async () => (await lookup(first)) === null);
        ref = Object.freeze({ ...reference, batchOwner: sha256(randomUUID()) });
        const createdAt = await reservation.reserveFinal({ ...ref, signal });
        const expected = pending(first, createdAt);
        saved = { createdAt };
        try {
          await target.insertFinalOnce(expected, async () => {
            check(await lookup(expected) === null);
            return authorize();
          }, async (deadline, permitted) => {
            signal = AbortSignal.any([controller.signal, deadline]);
            active();
            check(permitted());
            return authorize(async () => {
              await Promise.all([recheckPreparedFinal(prepared), restored()]);
              return permitted() && await lookup(expected) === null && permitted();
            });
          });
        } catch (error) {
          if (!(error instanceof RevenueDeskError && error.code === 'OUTBOX_WRITE_AMBIGUOUS' && error.ambiguous)) throw error;
        }
        signal = controller.signal;
      }
      await review(saved);
      active();
      return Object.freeze({ status: 'FinalResultPendingReportHeld', finalSourceDigest });
    } catch {
      check(false);
    } finally {
      controller.abort();
    }
  }
  return Object.freeze(write ? { stageFinal: (...args) => execute(args) }
    : { verifyPendingFinal: (...args) => execute(args) });
}

module.exports = { createRestoredFinalHandoff };
