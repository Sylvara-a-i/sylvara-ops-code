'use strict';

const { createHash } = require('node:crypto');
const { intake } = require('./telnyx-intake');
const { createEffectRows } = require('./catalyst-effects');
const { check } = require('./ledger');

const id = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);

// The package pins a public synthetic namespace, never a secret or proof of
// consent. No admission, conversation, confirmed-at or delivery event exists.
function build(binding, owner) {
  const { projectId, poolId, expiresAt } = binding;
  check(Reflect.ownKeys(binding).length === 3 && ['projectId', 'poolId', 'expiresAt'].every(key => Object.hasOwn(binding, key))
    && id(projectId) && id(poolId) && typeof expiresAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiresAt)
    && Number.isFinite(Date.parse(expiresAt))
    && new Date(expiresAt).toISOString() === (expiresAt.includes('.') ? expiresAt : expiresAt.replace('Z', '.000Z')));
  const report = JSON.stringify(intake({ services: ['Drains'], serviceArea: ['00010'] }, {
    caller_name: 'Alex Sample', customer_type: 'new', callback_number: '+12025550109',
    callback_confirmed: true, issue: 'Fictional slow drain', summary: 'Corrected from (202) 555-0107',
    service_address: '12 Example Lane 00010', zip: '00010', service: 'Drains', urgency: 'routine',
    requested_action: 'callback', sensitive_data_detected: false,
  }));
  const namespace = createHash('sha256').update(JSON.stringify([
    'synthetic-request-proof-v1', projectId, poolId, expiresAt,
  ])).digest('hex');
  const { effect, digest, seal } = createEffectRows(namespace);
  const row = effect('request', digest('synthetic-request'), digest('synthetic-content', report), report);
  if (owner === undefined) return row;
  return seal({ operation: row.OPERATION_KEY, kind: row.KIND, binding: row.BINDING, content: report,
    owner, call: row.CALL_KEY, leg: row.LEG_KEY, receipt: row.RECEIPT_KEY });
}

function requestRow(binding) {
  return build(binding);
}

/**
 * Verify an independently read Development row against the original job.
 * Its expiry identifies the historical package. It grants no new authority.
 * The host must pin the intended project and ROWID before calling this.
 */
function verifyDevelopmentRequest(row, binding) {
  check(id(row?.ROWID) && typeof row.OWNER === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.OWNER));
  const expected = build(binding, row.OWNER);
  check(Object.keys(expected).every(key => Object.hasOwn(row, key) && row[key] === expected[key]));
  return Object.freeze(JSON.parse(expected.CONTENT));
}

module.exports = { requestRow, verifyDevelopmentRequest };
