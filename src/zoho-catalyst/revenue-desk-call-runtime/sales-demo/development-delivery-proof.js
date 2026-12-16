'use strict';

const { createHash } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { sqlValue, unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { TABLE } = require('./catalyst-effect-records');
const { pinnedRequest } = require('./development-mail-proof');
const { check } = require('./ledger');

const kinds = Object.freeze(['notification', 'submission', 'inbox', 'office']);
const fields = ['ROWID', 'OPERATION_KEY', 'KIND', 'BINDING', 'CONTENT', 'OWNER', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY', 'SEAL'];
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// A change of destination, approval or key must never create a new operation.
function keysFor(row) {
  return Object.freeze(Object.fromEntries(kinds.map(kind => [kind,
    hash(['synthetic-mail-operation-v1', row.OPERATION_KEY, kind])])));
}

// The private worker authenticates each event before producing this pin.
// The tablet can compare a fresh read with that reviewed snapshot without
// access to a mailbox, signing key or sender. Never pin a tablet response.
function deliveryDigest(operationKey, requestId, requestOwner, rows) {
  const keys = keysFor({ OPERATION_KEY: operationKey });
  const ids = new Set([requestId]);
  const events = new Map();
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= kinds.length);
  for (const row of rows) {
    check(fields.every(field => typeof row[field] === 'string' && row[field].length > 0)
      && kinds.includes(row.KIND) && row.OPERATION_KEY === keys[row.KIND] && !events.has(row.KIND)
      && /^[1-9]\d{0,29}$/.test(row.ROWID) && !ids.has(row.ROWID));
    ids.add(row.ROWID);
    events.set(row.KIND, fields.map(field => row[field]));
  }
  check(events.has('notification') && (!events.has('office') || events.has('inbox')));
  return hash(['synthetic-delivery-readback-v1', operationKey, requestId, requestOwner,
    kinds.map(kind => events.get(kind) ?? null)]);
}

// Both the private worker and the tablet read the same five exact keys in
// one statement. The sixth row is an overflow sentinel. Do not depend on
// Catalyst returning the request first or on a particular event order.
function developmentSnapshot(binding) {
  const { operationKey, verify } = pinnedRequest(binding);
  const keys = keysFor({ OPERATION_KEY: operationKey });
  const where = [operationKey, ...Object.values(keys)].map(key => 'OPERATION_KEY = ' + sqlValue(key));
  return Object.freeze({
    query: 'SELECT * FROM ' + TABLE + ' WHERE ' + where.join(' OR ') + ' LIMIT 6',
    verify(result) {
      const rows = unwrapRows(result, TABLE);
      check(rows.length > 0 && rows.length <= kinds.length + 1);
      const ids = new Set();
      const events = new Map();
      for (const row of rows) {
        check(typeof row.ROWID === 'string' && /^[1-9]\d{0,29}$/.test(row.ROWID) && !ids.has(row.ROWID)
          && !events.has(row.KIND) && (row.KIND === 'request'
            ? row.OPERATION_KEY === operationKey : kinds.includes(row.KIND) && row.OPERATION_KEY === keys[row.KIND]));
        ids.add(row.ROWID);
        events.set(row.KIND, row);
      }
      const request = verify(events.get('request'));
      events.delete('request');
      return { operationKey, request, effects: [...events.values()] };
    },
  });
}

function reviewedDelivery({ deliveryDigest: expected, requestId, requestOwner }, operationKey, rows, now) {
  // A lookup that finds no claim is not proof that a message was never sent.
  // Never infer an outcome from the unrelated owner diagnostic.
  if (expected === undefined) return { status: rows.length ? 'held' : 'unclaimed' };
  check(deliveryDigest(operationKey, requestId, requestOwner, rows) === expected);
  const times = Object.fromEntries(rows.map(row => [row.KIND, JSON.parse(row.CONTENT)[0]]));
  const at = now();
  check(Number.isSafeInteger(at) && times.notification > 0 && Object.values(times)
    .every(time => Number.isSafeInteger(time) && time >= times.notification && time <= at));
  const delivery = times.submission ? { status: 'accepted', providerAcceptedAt: times.submission }
    : { status: 'uncertain' };
  if (times.inbox) delivery.receivedAt = times.inbox;
  if (times.office) {
    check(times.office >= times.inbox);
    delivery.acknowledgedAt = times.office;
  }
  return delivery;
}

async function readDevelopmentProof(auditor, binding, now) {
  const { deliveryDigest: expected, job } = binding;
  check((expected === undefined || (typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected)))
    && auditor.config.projectId === job.projectId && auditor.config.environment?.toLowerCase() === 'development');
  const snapshot = developmentSnapshot(binding);
  const result = await bounded(() => auditor.zcql().executeZCQLQuery(snapshot.query), 4500);
  const { operationKey, request, effects } = snapshot.verify(result);
  return Object.freeze({ operationKey, request, delivery: reviewedDelivery(binding, operationKey, effects, now) });
}

module.exports = { kinds, keysFor, deliveryDigest, developmentSnapshot, readDevelopmentProof };
