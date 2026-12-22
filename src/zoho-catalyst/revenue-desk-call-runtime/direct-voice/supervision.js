'use strict';

const { check } = require('../sales-demo/ledger');
const { TTL } = require('../sales-demo/visit-journal');

// Only an exact, durable veto or a separately read suspended grant proves
// that new workers cannot admit the original visit. Neither proves hangup.
function createSupervision({ carrier, within, guard, journal, timeoutMs, visit, now },
  { endCall, suspendVisit, readApproval }) {
  check(typeof suspendVisit === 'function');
  let stopped = false;
  let connection;
  let stopping;
  let timer;
  let limit;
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
      await carrier.stop(callKey, signal);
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
    clearTimeout(limit);
    stopping = contain();
    return stopping;
  }

  function watch(callKey, began, started) {
    let incompleteSince;
    const duration = visit.maxCallSeconds * 1000;
    const remaining = Math.min(duration, visit.plan.route.expiresAt - began);
    function schedule() {
      if (stopped) return;
      timer = setTimeout(inspect, 1000);
      timer.unref();
    }
    async function inspect() {
      if (stopped) return;
      const state = await within(async signal => {
        const [terminal, ended, hangup, bridged] = await journal.batch(
          ['terminal', 'ended', 'hangup', 'bridged'].map(name => [name, callKey]));
        if (terminal && !terminal.verified) return 'hold';
        // Verified AI closure and a signed parent hangup end live supervision.
        // Child callbacks can be late and the Call resource can still look
        // active. Settlement independently requires both before any delivery.
        if (terminal && hangup) return 'done';
        await carrier.open(callKey, signal);
        if (terminal || ended || hangup || bridged) {
          incompleteSince ??= performance.now();
          if (performance.now() - incompleteSince >= timeoutMs) {
            // A delayed webhook cannot revive an ended call. Keep that
            // evidence recoverable while the missing signed event is in flight.
            if (!await carrier.parentClosed(signal)) return 'hold';
            if (terminal) return 'done';
          }
        }
        return now() - began >= remaining ? 'hold' : 'active';
      }, 'hold');
      if (state === 'active') schedule();
      else if (state === 'hold') await stop();
      else {
        clearTimeout(limit);
        complete?.(!stopped);
      }
    }
    // A hung provider read or a missing close event cannot extend the cap.
    const elapsed = Math.max(now() - began, performance.now() - started);
    check(elapsed >= 0 && elapsed < remaining);
    limit = setTimeout(stop, remaining - elapsed);
    limit.unref();
    schedule();
  }

  function bind(session) {
    check(!connection && !stopped);
    connection = session;
  }
  return Object.freeze({ bind, watch, waitForEnd, stop, stopped: () => stopped, attached: () => !!connection });
}

module.exports = { createSupervision };
