'use strict';

const { createHash } = require('node:crypto');
const { identifier, isPlainObject } = require('../functions/revenue_desk_call_gateway/lib/validation');

const sealed = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fingerprint = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

function requireEvidence(condition) {
  if (!condition) throw new Error('Telnyx usage evidence unavailable.');
}

function fields(value, names) {
  requireEvidence(isPlainObject(value) && Object.keys(value).length === names.length
    && names.every(name => Object.hasOwn(value, name)));
}

function requireTiming({ callKey, aiDurationMs, connectedWindowMs }) {
  requireEvidence(typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey)
    && Number.isSafeInteger(aiDurationMs) && aiDurationMs > 0
    && Number.isSafeInteger(connectedWindowMs) && aiDurationMs <= connectedWindowMs);
}

/**
 * Project the independently measured terminal conversation duration. The host
 * verifies the conversation and release and seals all provider identifiers.
 * The connected window bounds this observation. It cannot supply missing AI
 * time, and neither can the carrier's billed seconds.
 */
function projectTelnyxUsage(input) {
  fields(input, ['callKey', 'visitKey', 'configurationVersion', 'conversationRef', 'aiDurationMs', 'connectedWindowMs']);
  const { callKey, visitKey, configurationVersion, conversationRef, aiDurationMs, connectedWindowMs } = input;
  requireTiming(input);
  requireEvidence(sealed(visitKey) && sealed(conversationRef));
  identifier(configurationVersion, 'configuration version');
  // The HMAC call key is the usage identity. Changed evidence for that call
  // is a conflict to resolve, never another unit of usage.
  const evidenceFingerprint = fingerprint(['telnyx-demo-usage/1', callKey, visitKey, configurationVersion,
    conversationRef, aiDurationMs, connectedWindowMs]);
  return Object.freeze({ callKey, evidenceFingerprint, aiDurationMs, connectedWindowMs, billable: false });
}

// Compare vendor decimals exactly. Hold unsupported precision, never round.
function units(amount) {
  requireEvidence(typeof amount === 'string' && /^(?:0|[1-9]\d{0,11})(?:\.\d{1,12})?$/.test(amount));
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(12, '0'));
}

/**
 * Optional, separate from settlement. The host authenticates ONE call.cost,
 * verifies its connection, session and leg, and removes raw IDs and rates.
 * cost_parts validate the reported total. Never add an assistant aggregate,
 * another event or detail record to it. This is not an all-in invoice cost.
 */
function reconcileTelnyxCallCost(usage, event) {
  fields(usage, ['callKey', 'evidenceFingerprint', 'aiDurationMs', 'connectedWindowMs', 'billable']);
  requireTiming(usage);
  fields(event, ['callKey', 'event_type', 'status', 'total_cost', 'billed_duration_secs', 'cost_parts']);
  const { callKey, cost_parts: parts, total_cost: total, billed_duration_secs: seconds } = event;
  requireEvidence(usage.billable === false && sealed(usage.evidenceFingerprint) && usage.callKey === callKey
    && event.event_type === 'call.cost' && event.status === 'success'
    && Array.isArray(parts) && parts.length > 0 && parts.length <= 64);
  const seen = new Set();
  let sum = 0n;
  let longest = 0;
  const components = [];
  for (const part of parts) {
    fields(part, ['call_part', 'currency', 'cost', 'billed_duration_secs']);
    const { call_part: name, cost, billed_duration_secs: duration } = part;
    // Telnyx can introduce new product labels. Keep them inside the digest.
    requireEvidence(typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name)
      && !seen.has(name) && part.currency === 'USD' && Number.isSafeInteger(duration) && duration >= 0);
    seen.add(name);
    const amount = units(cost);
    sum += amount;
    longest = Math.max(longest, duration);
    components.push([name, String(amount), duration]);
  }
  // Telnyx reports the longest component, not the sum of billed seconds.
  requireEvidence(seconds === longest && sum === units(total));
  components.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const evidenceFingerprint = fingerprint(['telnyx-call-cost/1', usage.evidenceFingerprint, 'USD', components]);
  const reportedCostUsd = total.includes('.') ? total.replace(/0+$/, '').replace(/\.$/, '') : total;
  return Object.freeze({ callKey, source: 'call.cost', evidenceFingerprint, reportedCostUsd,
    longestBilledSeconds: seconds, componentCount: parts.length, billable: false });
}

module.exports = { projectTelnyxUsage, reconcileTelnyxCallCost };
