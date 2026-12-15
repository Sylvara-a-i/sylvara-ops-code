'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectTelnyxUsage, reconcileTelnyxCallCost } = require('./telnyx-usage');

const callKey = 'call_' + 'a'.repeat(64);
const otherCall = 'call_' + 'e'.repeat(64);
const timing = Object.freeze({ callKey, visitKey: 'b'.repeat(64), configurationVersion: 'revision-a',
  conversationRef: 'c'.repeat(64), aiDurationMs: 1901, connectedWindowMs: 2200 });

test('only sealed identity and noncharging timing survive a demo usage projection', () => {
  const usage = projectTelnyxUsage(timing);
  assert.deepEqual(usage, projectTelnyxUsage({ ...timing }));
  assert.ok(Object.isFrozen(usage));
  assert.throws(() => { usage.billable = true; }, TypeError);
  assert.match(usage.evidenceFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(usage, { callKey, evidenceFingerprint: usage.evidenceFingerprint,
    aiDurationMs: 1901, connectedWindowMs: 2200, billable: false });
  for (const value of [timing.visitKey, timing.conversationRef, timing.configurationVersion]) {
    assert.ok(!JSON.stringify(usage).includes(value));
  }
  for (const change of [{ visitKey: 'd'.repeat(64) }, { conversationRef: 'd'.repeat(64) },
    { configurationVersion: 'revision-b' }, { aiDurationMs: 2200 }, { connectedWindowMs: 2201 }]) {
    const revised = projectTelnyxUsage({ ...timing, ...change });
    assert.equal(revised.callKey, usage.callKey);
    assert.notEqual(revised.evidenceFingerprint, usage.evidenceFingerprint);
  }
  const other = projectTelnyxUsage({ ...timing, callKey: otherCall });
  assert.notEqual(other.evidenceFingerprint, usage.evidenceFingerprint);
});

test('missing or impossible AI duration, foreign fields and raw identifiers fail closed', () => {
  const invalid = [undefined, null, 0, -1, 0.5, '100', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  for (const change of [{ callKey: 'session-id' }, { visitKey: 'visit-id' }, { conversationRef: 'conversation-id' },
    { configurationVersion: 'revision a' }, { aiDurationMs: 2201 }, { billable: true }, { total_cost: '1' },
    { billed_duration_secs: 60 }, { call_session_id: 'raw' }, { transcript: 'raw' },
    ...invalid.map(aiDurationMs => ({ aiDurationMs })), ...invalid.map(connectedWindowMs => ({ connectedWindowMs }))]) {
    assert.throws(() => projectTelnyxUsage({ ...timing, ...change }));
  }
  assert.throws(() => projectTelnyxUsage(null));
});

// Synthetic vendor observations only. There is no rate card or pricing rule.
const a = Object.freeze({ call_part: 'sip-trunking', currency: 'USD', cost: '0.1', billed_duration_secs: 60 });
const b = Object.freeze({ call_part: 'call-control', currency: 'USD', cost: '0.2', billed_duration_secs: 120 });
const event = Object.freeze({ callKey, event_type: 'call.cost', status: 'success', total_cost: '0.3',
  billed_duration_secs: 120, cost_parts: Object.freeze([a, b]) });

test('one separate call.cost total reconciles exactly without rounding, adding components twice or changing AI time', () => {
  const usage = projectTelnyxUsage(timing);
  const cost = reconcileTelnyxCallCost(usage, event);
  assert.ok(Object.isFrozen(cost));
  assert.match(cost.evidenceFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(cost, { callKey, source: 'call.cost', evidenceFingerprint: cost.evidenceFingerprint,
    reportedCostUsd: '0.3', longestBilledSeconds: 120, componentCount: 2, billable: false });
  assert.deepEqual(reconcileTelnyxCallCost(usage, { ...event, total_cost: '0.3000',
    cost_parts: [b, { ...a, cost: '0.10' }] }), cost);
  const changed = reconcileTelnyxCallCost(usage, { ...event,
    cost_parts: [{ ...a, cost: '0.2' }, { ...b, cost: '0.1' }] });
  assert.notEqual(changed.evidenceFingerprint, cost.evidenceFingerprint);
  assert.equal(changed.callKey, cost.callKey);
  assert.deepEqual(usage, projectTelnyxUsage(timing));
});

test('zero cost and integral amounts preserve decimal place value', () => {
  const usage = projectTelnyxUsage(timing);
  for (const dollars of ['0', '10']) {
    const cost = reconcileTelnyxCallCost(usage, { ...event, total_cost: dollars + '.00',
      cost_parts: [{ ...b, cost: dollars }] });
    assert.equal(cost.reportedCostUsd, dollars);
  }
});

test('rejects mixed aggregates, wrong calls, partial, duplicate and contradictory component evidence', () => {
  const usage = projectTelnyxUsage(timing);
  for (const patch of [{ callKey: otherCall }, { event_type: 'ai-voice-assistant' }, { status: 'error' },
    { total_cost: null }, { total_cost: '0.3' + '0'.repeat(10) + '1' },
    { total_cost: 0.3 }, { billed_duration_secs: 180 },
    { cost_parts: [] }, { cost_parts: [a] }, { cost_parts: [a, { ...b, call_part: a.call_part }] },
    { assistantTotal: '0.4' }, { billable: true }, { call_leg_id: 'raw' },
    ...[{ currency: 'EUR' }, { call_part: '' }, { billed_duration_secs: -1 }, { billed_duration_secs: 2.5 },
      { cost: '1e-1' }, { cost: '-0.1' }, { cost: '0.1' + '0'.repeat(12) }, { cost: 0.1 },
      { assistantTotal: '0.1' }].map(change => ({ cost_parts: [{ ...a, ...change }, b] }))]) {
    assert.throws(() => reconcileTelnyxCallCost(usage, { ...event, ...patch }));
  }
  assert.throws(() => reconcileTelnyxCallCost({ ...usage, billable: true }, event));
  assert.throws(() => reconcileTelnyxCallCost({ ...usage, aiDurationMs: null }, event));
  assert.throws(() => reconcileTelnyxCallCost(usage, [event, event]));
});
