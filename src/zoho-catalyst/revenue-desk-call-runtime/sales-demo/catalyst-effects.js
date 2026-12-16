'use strict';

const { randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows, sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');

// New, dedicated Development table only. No general query, UPDATE, claim expiry
// or reclaim capability. A second SDK principal must independently see the
// complete winning row before the caller can take the downstream action.
const TABLE = 'DemoVoiceEffectsV1';
const KEY = /^[a-f0-9]{64}$/;
const TYPES = new Set(['admission', 'request', 'notification', 'submission', 'inbox', 'office']);
const COMMANDS = new Set(['answer', 'playback_start', 'gather', 'ai_assistant_start']);
class EffectPending extends Error {}

// Pure construction shared with the isolated synthetic storage job. Creating
// a row confers no dispatch rights and performs no SDK operation.
function createEffectRows(keySecret) {
  const digest = (type, ...parts) => keyedDigest(keySecret, 'demo-effects/' + type, parts);

  function seal({ operation, kind, binding, content, owner, call, leg, receipt }) {
    return { OPERATION_KEY: operation, KIND: kind, BINDING: binding, CONTENT: content, OWNER: owner,
      CALL_KEY: call, LEG_KEY: leg, RECEIPT_KEY: receipt,
      SEAL: digest('seal', operation, kind, binding, content, owner, call, leg, receipt) };
  }

  // Payload is either a minimized request for an encrypted Text column or a
  // keyed receipt digest. Never store webhook bodies, assistant text or mail.
  function effect(kind, key, binding, report = null, admission = null) {
    check(TYPES.has(kind) && typeof key === 'string' && /^(?:demo_)?[a-f0-9]{64}$/.test(key)
      && typeof binding === 'string' && KEY.test(binding));
    if (kind === 'request') {
      check(typeof report === 'string' && Buffer.byteLength(report) <= 8000);
      const fields = Object.keys(JSON.parse(report));
      check(fields.length && fields.every(field => ['issue', 'serviceAddress', 'callbackNumber', 'callerName',
        'callbackConfirmed', 'service', 'urgency', 'fit', 'summary', 'action', 'confirmedAt', 'customerType',
        'requestedAction'].includes(field)));
    } else check(report === null);
    const operation = digest('operation', kind, key);
    const owner = randomUUID();
    const content = report ?? binding;
    if (kind === 'admission') {
      check(admission?.admissionKey === binding && admission.provider === 'telnyx'
        && typeof admission.callKey === 'string' && /^call_[a-f0-9]{64}$/.test(admission.callKey)
        && [admission.carrierLegRef, admission.consentReceiptRef].every(v => typeof v === 'string' && KEY.test(v)));
    } else check(admission === null);
    const call = admission?.callKey.slice(5) ?? digest('other-call', operation);
    const leg = admission?.carrierLegRef ?? digest('other-leg', operation);
    const receipt = admission?.consentReceiptRef ?? digest('other-receipt', operation);
    return seal({ operation, kind, binding, content, owner, call, leg, receipt });
  }
  return Object.freeze({ effect, seal, digest });
}

// Read one exact operation without constructing a writer or a dispatch claim.
// The calling host owns the project pin and the expected business binding.
function createEffectReader({ auditor, keySecret, timeoutMs }) {
  check(typeof auditor?.zcql === 'function'
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const { digest } = createEffectRows(keySecret);

  return async function read(operationKey) {
    check(typeof operationKey === 'string' && KEY.test(operationKey));
    const query = 'SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = ' + sqlValue(operationKey) + ' LIMIT 2';
    let result;
    try { result = await bounded(() => auditor.zcql().executeZCQLQuery(query), timeoutMs); }
    catch { throw new EffectPending(); }
    const rows = unwrapRows(result, TABLE);
    if (!rows.length) throw new EffectPending();
    check(rows.length === 1);
    const [row] = rows;
    check(row.OPERATION_KEY === operationKey && typeof row.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)
      && row.SEAL === digest('seal', operationKey, row.KIND, row.BINDING, row.CONTENT, row.OWNER,
        row.CALL_KEY, row.LEG_KEY, row.RECEIPT_KEY));
    return row;
  };
}

function createCatalystEffects({ environment, table, writer, auditor, keySecret, timeoutMs }) {
  check(environment === 'development' && table === TABLE && writer && auditor && writer !== auditor
    && typeof writer.datastore === 'function');
  const { effect, seal, digest } = createEffectRows(keySecret);
  const read = createEffectReader({ auditor, keySecret, timeoutMs });

  async function commit(kind, key, binding, report = null, admission = null, readOnly = false) {
    return persist(effect(kind, key, binding, report, admission), readOnly);
  }

  // The immutable winner's UUID is the provider command_id. A fresh process
  // must never recover a dispatch right just by observing an existing row.
  async function claimCommand({ action, visitKey, callKey, legRef, binding }) {
    check(COMMANDS.has(action) && typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey)
      && [visitKey, legRef, binding].every(value => typeof value === 'string' && KEY.test(value)));
    const owner = randomUUID();
    const operation = digest('command', action, visitKey);
    const won = await persist(seal({ operation, kind: action, binding, content: binding, owner,
      call: digest('command-call', action, callKey), leg: digest('command-leg', action, legRef),
      receipt: digest('command-receipt', operation) }), false);
    return won ? owner : null;
  }

  async function persist(row, readOnly) {
    const primary = await storeOrRead(row, readOnly);
    const won = !readOnly && primary.OWNER === row.OWNER;
    // Development permits only two unique varchar columns. Reserve the
    // operation and call first. Only that insert's owner may attempt the
    // companion reservation. A partial pair stays spent and needs review.
    if ((won || readOnly) && (row.KIND === 'admission' || COMMANDS.has(row.KIND))) {
      const pair = seal({
        operation: digest('reserved-leg', primary.LEG_KEY),
        call: digest('reserved-receipt', primary.RECEIPT_KEY),
        kind: 'reservation', owner: primary.OWNER, binding: primary.SEAL,
        content: primary.SEAL, leg: primary.LEG_KEY, receipt: primary.RECEIPT_KEY,
      });
      const reserved = await storeOrRead(pair, readOnly);
      check(reserved.OWNER === primary.OWNER);
    }
    return won;
  }

  async function storeOrRead(row, readOnly) {
    const { OPERATION_KEY: operation, KIND: kind, BINDING: binding, CONTENT: content,
      CALL_KEY: call, LEG_KEY: leg, RECEIPT_KEY: receipt } = row;
    if (!readOnly) {
      try {
        await bounded(() => writer.datastore().table(TABLE).insertRow(row), timeoutMs);
      } catch {
        // A timeout and a unique-key rejection are indistinguishable until the
        // other principal reads the winner. Never dispatch on just an HTTP 2xx.
      }
    }
    const actual = await read(operation);
    check(actual.KIND === kind && actual.BINDING === binding && actual.CONTENT === content
      && actual.CALL_KEY === call && actual.LEG_KEY === leg && actual.RECEIPT_KEY === receipt);
    return actual;
  }
  return Object.freeze({ commit, claimCommand, verify: (kind, key, binding, report = null, admission = null) =>
    commit(kind, key, binding, report, admission, true) });
}

module.exports = { createCatalystEffects, createEffectReader, createEffectRows, EffectPending, TABLE };
