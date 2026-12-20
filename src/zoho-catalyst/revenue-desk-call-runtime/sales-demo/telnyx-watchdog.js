'use strict';

const { bounded } = require('../launch-catch-handoff');
const { check } = require('./ledger');
const { exact } = require('./evidence');

// A separate, read-only client inspects the dedicated demo connection. Never
// take a control handle from the operator, the assistant or the timer payload.
// A missing call in a list is not proof of physical disconnect.
function createLegReader({ get, connectionId, timeoutMs }) {
  check(typeof get === 'function' && typeof connectionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(connectionId));
  const path = '/v2/connections/' + connectionId + '/active_calls';
  async function read(path) {
    const end = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await bounded(() => get({ method: 'GET', path, signal, end }), timeoutMs);
    check(!signal.aborted && performance.now() < end && response?.status === 200);
    return response.body;
  }

  function project(row) {
    check(row?.record_type === 'call'
      && [row.call_session_id, row.call_leg_id].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
      && typeof row.call_control_id === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(row.call_control_id));
    return Object.freeze({ sessionId: row.call_session_id, legId: row.call_leg_id, controlId: row.call_control_id });
  }

  async function active() {
    const { data, meta } = await read(path);
    // A demo connection must have at most one call. Reject partial, paged
    // or contradictory listings before acting on even the first entry.
    check(Array.isArray(data) && data.length <= 1 && meta?.total_items === data.length
      && meta.next == null && meta.previous == null && meta.next_page_token == null && meta.next_cursor == null
      && !['page_number', 'total_pages', 'total_results'].some(field => Object.hasOwn(meta, field)));
    return data.length ? project(data[0]) : null;
  }

  async function alive(leg) {
    const { data } = await read('/v2/calls/' + encodeURIComponent(leg.controlId));
    const current = project(data);
    check(current.sessionId === leg.sessionId && current.legId === leg.legId
      && current.controlId === leg.controlId && typeof data.is_alive === 'boolean');
    return data.is_alive;
  }

  return { active, alive };
}

// All times are operator-reviewed bounds. Repeated checks and provider
// redelivery never extend these windows. No timer is installed by importing
// the module, and a monitor cannot originate, answer, transfer or start AI.
function createWatchdog({ settings, connectionId, timeoutMs, now, evaluate, stop, unresolved }) {
  const managed = Object.hasOwn(settings, 'requireCurrent');
  exact(settings, ['get', 'maxCallMs', 'maxStepMs', ...(managed ? ['requireCurrent'] : [])]);
  if (managed) check(typeof settings.requireCurrent === 'function');
  const { get, maxCallMs, maxStepMs } = settings;
  check(Number.isSafeInteger(maxCallMs) && maxCallMs > 0 && maxCallMs <= 15 * 60_000
    && Number.isSafeInteger(maxStepMs) && maxStepMs > 0 && maxStepMs < maxCallMs);
  const reader = createLegReader({ get, connectionId, timeoutMs });
  return async function inspect() {
    try {
      const leg = await reader.active();
      if (!leg) return unresolved() ? 'hold' : 'idle';
      // Check ownership before querying a specific call, then refresh status
      // and state after asynchronous checks to avoid stale disconnects.
      const checkCall = await evaluate(leg);
      if (!await reader.alive(leg)) return 'hold';
      const deadline = await checkCall({ maxCallMs, maxStepMs });
      settings.requireCurrent?.();
      if (deadline === null) return 'hold';
      if (now() < deadline) return 'watching';
      if (!await reader.alive(leg)) return 'hold';
      const current = await checkCall({ maxCallMs, maxStepMs });
      settings.requireCurrent?.();
      if (current === null) return 'hold';
      if (now() < current) return 'watching';
      await stop(leg);
      // A POST success or a missing acknowledgment never establishes hangup.
      // Even a negative status observation cannot replace a signed terminal
      // event for request or usage settlement.
      return await reader.alive(leg) ? 'hold' : 'disconnect_observed';
    } catch { return 'hold'; }
  };
}

module.exports = { createLegReader, createWatchdog };
