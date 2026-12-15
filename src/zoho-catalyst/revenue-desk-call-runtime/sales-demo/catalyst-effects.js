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

function createCatalystEffects({ environment, table, writer, auditor, keySecret, timeoutMs }) {
  check(environment === 'development' && table === TABLE && writer && auditor && writer !== auditor
    && typeof writer.datastore === 'function' && typeof auditor.zcql === 'function'
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const digest = (type, ...parts) => keyedDigest(keySecret, 'demo-effects/' + type, parts);

  async function read(operationKey) {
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
  }

  // Payload is either a minimized request for an encrypted Text column or a
  // keyed receipt digest. Never store webhook bodies, assistant text or mail.
  async function commit(kind, key, binding, report = null, admission = null, readOnly = false) {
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
    // All four columns have separate UNIQUE constraints on the same insert.
    // A new visit cannot consume an already-used call, leg or consent receipt.
    if (kind === 'admission') {
      check(admission?.admissionKey === binding && admission.provider === 'telnyx'
        && typeof admission.callKey === 'string' && /^call_[a-f0-9]{64}$/.test(admission.callKey)
        && [admission.carrierLegRef, admission.consentReceiptRef].every(v => typeof v === 'string' && KEY.test(v)));
    } else check(admission === null);
    const call = admission?.callKey.slice(5) ?? digest('other-call', operation);
    const leg = admission?.carrierLegRef ?? digest('other-leg', operation);
    const receipt = admission?.consentReceiptRef ?? digest('other-receipt', operation);
    return persist({ operation, kind, binding, content, owner, call, leg, receipt }, readOnly);
  }

  // The immutable winner's UUID is the provider command_id. A fresh process
  // must never recover a dispatch right just by observing an existing row.
  async function claimCommand({ action, visitKey, callKey, legRef, binding }) {
    check(COMMANDS.has(action) && typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey)
      && [visitKey, legRef, binding].every(value => typeof value === 'string' && KEY.test(value)));
    const owner = randomUUID();
    const operation = digest('command', action, visitKey);
    const won = await persist({ operation, kind: action, binding, content: binding, owner,
      call: digest('command-call', action, callKey), leg: digest('command-leg', action, legRef),
      receipt: digest('command-receipt', operation) }, false);
    return won ? owner : null;
  }

  async function persist({ operation, kind, binding, content, owner, call, leg, receipt }, readOnly) {
    const row = { OPERATION_KEY: operation, KIND: kind, BINDING: binding, CONTENT: content, OWNER: owner,
      CALL_KEY: call, LEG_KEY: leg, RECEIPT_KEY: receipt,
      SEAL: digest('seal', operation, kind, binding, content, owner, call, leg, receipt) };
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
    return !readOnly && actual.OWNER === owner;
  }
  return Object.freeze({ commit, claimCommand, verify: (kind, key, binding, report = null, admission = null) =>
    commit(kind, key, binding, report, admission, true) });
}

module.exports = { createCatalystEffects, EffectPending };
