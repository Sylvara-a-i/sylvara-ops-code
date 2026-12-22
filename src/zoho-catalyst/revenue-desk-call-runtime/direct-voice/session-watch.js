'use strict';

const { check } = require('../sales-demo/ledger');

// The process holding the socket owns both timers. A slow network read or
// an unavailable authority cannot keep a live session beyond its limits.
function watchSession({ now, timeoutMs, maxCallSeconds, expiresAt, began, started, inspect, done, stop }) {
  const remaining = Math.min(maxCallSeconds * 1000, expiresAt - began);
  const elapsed = Math.max(now() - began, performance.now() - started);
  check(elapsed >= 0 && elapsed < remaining);
  let incompleteSince, timer;
  let closed = false;
  const limit = setTimeout(halt, remaining - elapsed);
  limit.unref();

  function cancel() {
    closed = true;
    clearTimeout(timer);
    clearTimeout(limit);
  }
  function halt() {
    if (closed) return;
    cancel();
    void stop();
  }
  async function tick() {
    if (closed) return;
    try {
      const overdue = incompleteSince !== undefined && performance.now() - incompleteSince >= timeoutMs;
      const state = await inspect(overdue);
      if (closed) return;
      if (state === 'done') {
        cancel();
        done();
        return;
      }
      if (now() - began >= remaining) return halt();
      if (state === 'ended') incompleteSince ??= performance.now();
      else if (state !== 'active' || incompleteSince !== undefined) return halt();
      schedule();
    } catch { halt(); }
  }
  function schedule() {
    timer = setTimeout(tick, 1000);
    timer.unref();
  }
  schedule();
  return cancel;
}

module.exports = { watchSession };
