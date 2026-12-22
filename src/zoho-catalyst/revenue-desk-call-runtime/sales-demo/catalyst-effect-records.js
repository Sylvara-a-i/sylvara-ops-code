'use strict';

const { randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { identifier } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { unwrapRows, sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');

// New, dedicated Development table only. No general query, UPDATE, claim expiry
// or reclaim capability. A second SDK principal must independently see the
// complete winning row before the caller can take the downstream action.
const TABLE = 'DemoVoiceEffectsV1';
const KEY = /^[a-f0-9]{64}$/;
const TYPES = new Set(['admission', 'request', 'submission', 'inbox', 'office']);
class EffectPending extends Error {}
// A completed empty lookup is distinct from a failed or ambiguous read.
class EffectMissing extends EffectPending {}

function officeReference(value) {
  const ref = identifier(value, 'office reference');
  // A missing send response leaves no provider reference to compare against.
  // Transport identifiers still cannot stand in for a person's action.
  check(!/^(?:mail|inbox)_/i.test(ref));
  return ref;
}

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
  function effect(kind, key, binding, report = null, evidence = null) {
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
    let call;
    if (kind === 'admission') {
      const admission = evidence;
      check(admission?.admissionKey === binding && ['telnyx', 'twilio'].includes(admission.provider)
        && typeof admission.callKey === 'string' && /^call_[a-f0-9]{64}$/.test(admission.callKey)
        && [admission.carrierLegRef, admission.consentReceiptRef].every(v => typeof v === 'string' && KEY.test(v)));
      call = admission.callKey.slice(5);
    } else if (kind === 'office') {
      // The second unique column prevents the same independent office
      // event from being attributed to two requests on different workers.
      check(evidence && Reflect.ownKeys(evidence).length === 1 && Object.hasOwn(evidence, 'officeRef'));
      call = digest('office-reference/1', officeReference(evidence.officeRef));
    } else {
      check(evidence === null);
      call = digest('other-call', operation);
    }
    const leg = kind === 'admission' ? evidence.carrierLegRef : digest('other-leg', operation);
    const receipt = kind === 'admission' ? evidence.consentReceiptRef : digest('other-receipt', operation);
    return seal({ operation, kind, binding, content, owner, call, leg, receipt });
  }
  // The operation stays unique across recipients. A different envelope or
  // a restored copy of a request must never inherit the original send claim.
  function notificationRow(operationKey, messageKey, request) {
    check(typeof messageKey === 'string' && KEY.test(messageKey)
      && request.KIND === 'request' && request.OPERATION_KEY === digest('operation', 'request', operationKey));
    const operation = digest('operation', 'notification', operationKey);
    return seal({ operation, kind: 'notification', owner: randomUUID(), binding: messageKey,
      content: digest('request-envelope/1', request.ROWID, request.SEAL, messageKey),
      call: digest('other-call', operation), leg: digest('other-leg', operation),
      receipt: digest('other-receipt', operation) });
  }

  function callOperation(projectId, kind, callKey) {
    check(typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
      && typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey));
    return digest('call-operation/1', projectId, kind, callKey);
  }

  function progressRow(operation, value, owner, reference) {
    return seal({ operation, kind: 'call_progress', owner,
      binding: value.command ? reference : digest('observation/1', operation),
      content: JSON.stringify(value), call: digest('other-call', operation),
      leg: value.command?.legRef ?? digest('other-leg', operation), receipt: digest('other-receipt', operation) });
  }

  function checkedRow(operationKey, row) {
    check(row.OPERATION_KEY === operationKey && typeof row.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)
      && row.SEAL === digest('seal', operationKey, row.KIND, row.BINDING, row.CONTENT, row.OWNER,
        row.CALL_KEY, row.LEG_KEY, row.RECEIPT_KEY));
    return row;
  }

  return Object.freeze({ effect, notificationRow, seal, digest, progressRow, callOperation, checkedRow });
}

// Read one exact operation without constructing a writer or a dispatch claim.
// The calling host owns the project pin and the expected business binding.
function createEffectReader({ auditor, keySecret, timeoutMs }) {
  check(typeof auditor?.zcql === 'function'
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const { checkedRow } = createEffectRows(keySecret);

  return async function read(operationKey) {
    check(typeof operationKey === 'string' && KEY.test(operationKey));
    const query = 'SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = ' + sqlValue(operationKey) + ' LIMIT 2';
    let result;
    try { result = await bounded(() => auditor.zcql().executeZCQLQuery(query), timeoutMs); }
    catch { throw new EffectPending(); }
    const rows = unwrapRows(result, TABLE);
    if (!rows.length) throw new EffectMissing();
    check(rows.length === 1);
    return checkedRow(operationKey, rows[0]);
  };
}

module.exports = { createEffectReader, createEffectRows, EffectPending, EffectMissing, TABLE, officeReference };
