'use strict';

const { tableInsert } = require('./catalyst-insert');
const { TABLE } = require('./catalyst-effect-records');

const HEX = /^[a-f0-9]{64}$/;
const OWNER = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hashes = ['OPERATION_KEY', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY', 'BINDING', 'SEAL'];
const columns = [...hashes, 'OWNER', 'KIND', 'CONTENT'];
const kinds = new Set(['admission', 'reservation', 'request', 'notification', 'submission', 'inbox', 'inbox_check', 'alias_arrival',
  'office', 'answer', 'answer_receipt', 'call_stop', 'call_progress', 'playback_start', 'gather', 'ai_assistant_start']);

// Only private workers load the effect schema and select this table.
const insertEffectOnce = tableInsert(TABLE, columns, row =>
  hashes.every(key => HEX.test(row[key])) && OWNER.test(row.OWNER) && kinds.has(row.KIND)
  && (row.KIND === 'alias_arrival' ? /^[1-9]\d{12}$/.test(row.CONTENT) : Buffer.byteLength(row.CONTENT) <= 8000));

module.exports = { insertEffectOnce };
