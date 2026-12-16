'use strict';

const { randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows, sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { createEffectReader, createEffectRows, EffectPending, TABLE } = require('./catalyst-effect-records');
const { insertEffectOnce } = require('./catalyst-effect-insert');

const KEY = /^[a-f0-9]{64}$/;
const COMMANDS = new Set(['answer', 'playback_start', 'gather', 'ai_assistant_start']);

function createCatalystEffects({ environment, table, writer, auditor, keySecret, timeoutMs },
  insert = insertEffectOnce) {
  const { app, projectId } = writer;
  check(environment === 'development' && table === TABLE && app && auditor && app !== auditor
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && [app, auditor].every(client => Object.isFrozen(client.config) && client.config?.projectId === projectId
      && client.config.environment?.toLowerCase() === environment));
  const target = Object.freeze({ app, projectId });
  const { effect, notificationRow, seal, digest } = createEffectRows(keySecret);
  const read = createEffectReader({ auditor, keySecret, timeoutMs });

  async function commit(kind, key, binding, report = null, admission = null, readOnly = false) {
    return persist(effect(kind, key, binding, report, admission), readOnly);
  }

  async function envelope({ operationKey, payloadDigest, report, messageKey }) {
    const request = await storeOrRead(effect('request', operationKey, payloadDigest, report), true);
    return notificationRow(operationKey, messageKey, request);
  }

  const claimRef = row => digest('notification-winner/1', row.ROWID, row.SEAL);

  async function verifyNotification(input) {
    return claimRef(await storeOrRead(await envelope(input), true));
  }

  // A partial restore may have lost the claim but retained its children.
  // Never recreate a dispatch right on top of an existing outcome.
  async function requireUnsettled(operationKey) {
    const where = ['submission', 'inbox', 'office'].map(kind =>
      'OPERATION_KEY = ' + sqlValue(digest('operation', kind, operationKey))).join(' OR ');
    const query = 'SELECT OPERATION_KEY FROM ' + TABLE + ' WHERE ' + where + ' LIMIT 1';
    let result;
    try { result = await bounded(() => auditor.zcql().executeZCQLQuery(query), timeoutMs); }
    catch { throw new EffectPending(); }
    check(unwrapRows(result, TABLE).length === 0);
  }

  // Only the original writer may cross the send boundary. Reading the same
  // durable pair after a restart can verify evidence but cannot rearm it.
  async function claimNotification({ operationKey, payloadDigest, report, messageKey }) {
    const input = { operationKey, payloadDigest, report, messageKey };
    const candidate = await envelope(input);
    await requireUnsettled(operationKey);
    const { OWNER, ROWID } = await storeOrRead(candidate, false);
    if (OWNER !== candidate.OWNER) return null;
    let spent = false;
    return async function authorizeOnce() {
      check(!spent);
      spent = true;
      const current = await storeOrRead(await envelope(input), true);
      check(current.ROWID === ROWID && current.SEAL === candidate.SEAL);
      await requireUnsettled(operationKey);
      return claimRef(current);
    };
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
    let outcome;
    if (!readOnly) {
      try {
        outcome = await bounded(() => insert(target, row), timeoutMs);
      } catch {
        // An ambiguous insert can still be resolved by an independent read.
        outcome = 'unknown';
      }
    }
    const actual = await read(operation);
    // A lost reply is recoverable by this attempt's UUID. A contradictory
    // response, even with a valid row, is never authority to dispatch.
    if (outcome === 'duplicate') check(actual.OWNER !== row.OWNER);
    if (outcome === 'success') check(actual.OWNER === row.OWNER);
    check(actual.KIND === kind && actual.BINDING === binding && actual.CONTENT === content
      && actual.CALL_KEY === call && actual.LEG_KEY === leg && actual.RECEIPT_KEY === receipt);
    return actual;
  }
  return Object.freeze({ commit, claimCommand, claimNotification, verifyNotification,
    verify: (kind, key, binding, report = null, admission = null) =>
    commit(kind, key, binding, report, admission, true) });
}

module.exports = { createCatalystEffects, createEffectReader, createEffectRows, EffectPending, TABLE };
