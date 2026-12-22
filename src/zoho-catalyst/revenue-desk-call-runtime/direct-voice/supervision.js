'use strict';

const { check } = require('../sales-demo/ledger');
const { TTL } = require('../sales-demo/visit-journal');
const { watchSession } = require('./session-watch');
const observationStages = Object.freeze(['terminal', 'ended', 'hangup', 'bridged']);

// Only an exact, durable veto or a separately read suspended grant proves
// that new workers cannot admit the original visit. Neither proves hangup.
function createSupervision({ carrier, within, guard, journal, timeoutMs, visit, now },
  { endCall, suspendVisit, readApproval }) {
  check(typeof suspendVisit === 'function');
  let stopped = false;
  let connection;
  let stopping;
  let timer;
  let cancelWatch;
  let fallbackSpent = false;
  let retries = 0;
  let armed = false;
  let complete;

  // The private host can arm one wake-up before it gives this worker any
  // traffic. It has no authority to create a request or choose a recipient.
  // A lost worker leaves reconciliation to independent durable readback.
  function waitForEnd() {
    if (armed || connection || stopped) return false;
    const remaining = visit.plan.route.expiresAt - now();
    if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > TTL) return false;
    armed = true;
    return new Promise(resolve => {
      const deadline = setTimeout(() => complete?.(false), remaining);
      deadline.unref();
      complete = verified => {
        clearTimeout(deadline);
        complete = undefined;
        resolve(verified);
      };
    });
  }

  async function veto() {
    return within(async signal => {
      if (await journal.read('revoked', guard.permit) !== true) {
        await journal.record('revoked', guard.permit, true, signal);
      }
      return await journal.read('revoked', guard.permit) === true;
    }, false);
  }

  async function independentStop() {
    return within(async signal => {
      const since = now();
      if (!fallbackSpent) {
        fallbackSpent = true;
        // The private assignment owner can only suspend this release. Its
        // acknowledgement can be lost. Always consult the independent reader.
        try { await suspendVisit(visit.selection, visit.release, signal); } catch { /* read back */ }
      }
      signal.throwIfAborted();
      const rows = await readApproval(visit.selection, signal);
      return Array.isArray(rows) && rows.length === 1 && rows[0].release === visit.release
        && rows[0].status === 'suspended' && Number.isSafeInteger(rows[0].observedAt)
        && rows[0].observedAt >= since && rows[0].observedAt <= now();
    }, false);
  }

  function disconnect() {
    return within(async signal => {
      const call = await carrier.original(true);
      if (!call) return true;
      const { parentSid, callKey } = call;
      // Closing a completed visit must never occupy the same immutable
      // key as a carrier contradiction or a caller's withdrawal.
      await journal.record('control_stop', callKey, true, signal);
      if (await journal.read('hangup', callKey)) return true;
      if (await journal.claim('disconnect', callKey, true, signal)) {
        signal.throwIfAborted();
        await endCall(parentSid, signal);
      }
      // Never repeat a command, even when there is no response.
      return carrier.parentClosed(signal);
    }, false);
  }

  async function contain() {
    const [sealed, closed] = await Promise.all([veto(), disconnect(), connection?.stop().catch(() => {})]);
    const blocked = sealed || await independentStop();
    if ((!sealed || !closed) && retries++ < 3) {
      timer = setTimeout(() => {
        stopping = contain();
      }, 1000);
      timer.unref();
    }
    return blocked ? 'restoration_pending' : 'stop_unconfirmed';
  }

  function stop() {
    if (stopped) return stopping;
    stopped = true;
    complete?.(false);
    clearTimeout(timer);
    cancelWatch?.();
    stopping = contain();
    return stopping;
  }

  async function observe({ callKey, session }, overdue, signal, receipts) {
    // Local sockets read here. Split workers use only the receipts that
    // the authority read for this action, never data from the socket host.
    const [terminal, ended, hangup, bridged] = receipts
      ?? await journal.batch(observationStages.map(name => [name, callKey]));
    if (terminal && (terminal.session !== session || terminal.verified !== true)) return 'stop';
    // Late child callbacks or stale REST cannot undo a signed parent
    // disconnect. Settlement independently requires the complete chain.
    if (terminal && hangup) return 'done';
    await carrier.open(callKey, signal);
    if (!(terminal || ended || hangup || bridged)) return 'active';
    // A closed parent cannot substitute for missing final Live usage.
    // Once the grace expires, contain an unaccounted session immediately.
    if (overdue) return terminal && await carrier.parentClosed(signal) ? 'done' : 'stop';
    return 'ended';
  }

  function watch(binding, began, started) {
    cancelWatch = watchSession({ began, started, now, timeoutMs, stop,
      maxCallSeconds: visit.maxCallSeconds, expiresAt: visit.plan.route.expiresAt,
      inspect: overdue => within(signal => observe(binding, overdue, signal), 'stop'),
      done: () => complete?.(!stopped) });
  }

  function bind(session) {
    check(!connection && !stopped);
    connection = session;
  }
  return Object.freeze({ bind, watch, waitForEnd, observe, stop, stopped: () => stopped, attached: () => !!connection });
}

module.exports = { createSupervision, observationStages };
