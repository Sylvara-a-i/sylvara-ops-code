'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { types } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows, sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { createEffectReader, createEffectRows, EffectPending, TABLE } = require('./catalyst-effect-records');
const { insertEffectOnce } = require('./catalyst-effect-insert');

const KEY = /^[a-f0-9]{64}$/;
const COMMANDS = new Set(['answer', 'playback_start', 'gather', 'ai_assistant_start']);
const ANSWER_KEYS = ['visit', 'identity', 'release', 'revision', 'eventId', 'eventDigest', 'binding'];
const TIMES = ['prepared', 'initiatedAt', 'commandAt', 'acknowledgedAt'];
const FIELDS = [...ANSWER_KEYS, 'owner', ...TIMES];
const isKey = value => typeof value === 'string' && KEY.test(value);
const isCall = key => typeof key === 'string' && /^call_[a-f0-9]{64}$/.test(key);

function checkedAnswer(input) {
  check(input && !types.isProxy(input) && Object.getPrototypeOf(input) === Object.prototype);
  const fields = Reflect.ownKeys(input);
  check(fields.length === FIELDS.length && fields.every((name, i) => {
    const field = Object.getOwnPropertyDescriptor(input, name);
    return name === FIELDS[i] && field.enumerable && Object.hasOwn(field, 'value');
  }));
  check(ANSWER_KEYS.every(key => isKey(input[key])) && typeof input.owner === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.owner)
    && TIMES.every((key, i) => Number.isSafeInteger(input[key]) && input[key] > 0
      && (!i || input[key] >= input[TIMES[i - 1]])));
  return Object.freeze({ ...input });
}

function createCatalystEffects({ environment, table, writer, auditor, keySecret, timeoutMs },
  insert = insertEffectOnce) {
  const { app, projectId } = writer;
  check(environment === 'development' && table === TABLE && app && auditor && app !== auditor
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && [app, auditor].every(client => Object.isFrozen(client.config) && client.config?.projectId === projectId
      && client.config.environment?.toLowerCase() === environment));
  const target = Object.freeze({ app, projectId });
  const { effect, notificationRow, seal, digest } = createEffectRows(keySecret);
  const writerConfig = app.config;
  const auditConfig = auditor.config;
  const lookup = createEffectReader({ auditor, keySecret, timeoutMs });
  const pendingAnswers = new Map();

  function requireTarget() {
    check(app.config === writerConfig && auditor.config === auditConfig);
  }

  async function read(operation) {
    requireTarget();
    const row = await lookup(operation);
    requireTarget();
    return row;
  }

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
    check(!(await exists('SELECT OPERATION_KEY FROM ' + TABLE + ' WHERE ' + where + ' LIMIT 1')));
  }

  async function exists(query) {
    requireTarget();
    let result;
    try { result = await bounded(() => auditor.zcql().executeZCQLQuery(query), timeoutMs); }
    catch { throw new EffectPending(); }
    requireTarget();
    return unwrapRows(result, TABLE).length !== 0;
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

  function commandRow({ action, visitKey, callKey, legRef, binding }, owner) {
    check(COMMANDS.has(action) && isCall(callKey) && [visitKey, legRef, binding].every(isKey));
    const operation = digest('command', action, visitKey);
    return seal({ operation, kind: action, binding, content: binding, owner,
      call: digest('command-call', action, callKey), leg: digest('command-leg', action, legRef),
      receipt: digest('command-receipt', operation) });
  }

  // The immutable winner's UUID is the provider command_id. A fresh process
  // must never recover a dispatch right just by observing an existing row.
  async function claimCommand(input) {
    const owner = randomUUID();
    const row = commandRow(input, owner);
    // A partial restore could leave the receipt without its original command.
    if (row.KIND === 'answer' && await callRecordExists('answer_receipt', input.callKey)) return null;
    const won = await persist(row, false);
    return won ? owner : null;
  }

  async function reserve(primary, readOnly) {
    const reserved = await storeOrRead(seal({
      operation: digest('reserved-leg', primary.LEG_KEY),
      call: digest('reserved-receipt', primary.RECEIPT_KEY),
      kind: 'reservation', owner: primary.OWNER, binding: primary.SEAL,
      content: primary.SEAL, leg: primary.LEG_KEY, receipt: primary.RECEIPT_KEY,
    }), readOnly);
    check(reserved.OWNER === primary.OWNER && reserved.ROWID !== primary.ROWID);
    return reserved;
  }

  const commandRef = (primary, reserved) => digest('answer-command/1', projectId,
    primary.ROWID, primary.SEAL, reserved.ROWID, reserved.SEAL);

  async function persist(row, readOnly) {
    const primary = await storeOrRead(row, readOnly);
    const won = !readOnly && primary.OWNER === row.OWNER;
    // Development permits only two unique varchar columns. Reserve the
    // operation and call first. Only that insert's owner may attempt the
    // companion reservation. A partial pair stays spent and needs review.
    if ((won || readOnly) && (row.KIND === 'admission' || COMMANDS.has(row.KIND))) {
      const reserved = await reserve(primary, readOnly);
      if (won && primary.KIND === 'answer') {
        // Only this worker can record the acknowledgment. Expiry or capacity
        // failure leaves the durable command spent, never eligible for replay.
        const now = performance.now();
        for (const [key, entry] of pendingAnswers) if (entry.until <= now) pendingAnswers.delete(key);
        check(pendingAnswers.size < 64);
        pendingAnswers.set(primary.CALL_KEY, { owner: primary.OWNER, until: now + 60_000,
          ref: commandRef(primary, reserved) });
      }
    }
    return won;
  }

  function callOperation(kind, callKey) {
    check(isCall(callKey));
    return digest('call-operation/1', projectId, kind, callKey);
  }

  async function answerRow(callKey, legRef, answer) {
    const operation = callOperation('answer_receipt', callKey);
    const primary = await storeOrRead(commandRow({ action: 'answer', visitKey: answer.visit,
      callKey, legRef, binding: answer.binding }, answer.owner), true);
    check(primary.OWNER === answer.owner);
    const binding = commandRef(primary, await reserve(primary, true));
    return seal({ operation, kind: 'answer_receipt', binding, content: JSON.stringify(answer),
      owner: answer.owner, call: digest('other-call', operation), leg: legRef,
      receipt: digest('other-receipt', operation) });
  }

  async function recordAnswer({ callKey, legRef, answer }) {
    const snapshot = checkedAnswer(answer);
    check(isCall(callKey) && isKey(legRef));
    const key = digest('command-call', 'answer', callKey);
    const pending = pendingAnswers.get(key);
    check(pending?.owner === snapshot.owner);
    pendingAnswers.delete(key);
    const row = await answerRow(callKey, legRef, snapshot);
    check(pending.until > performance.now() && row.BINDING === pending.ref);
    const actual = await storeOrRead(row, false);
    check(actual.SEAL === row.SEAL);
  }

  // Historical evidence only. A separate open-call and current assignment
  // check is mandatory immediately before each subsequent command.
  async function readAnswer({ callKey, legRef }) {
    check(isKey(legRef));
    const row = await read(callOperation('answer_receipt', callKey));
    check(row.KIND === 'answer_receipt' && row.LEG_KEY === legRef && typeof row.CONTENT === 'string');
    let input;
    try { input = JSON.parse(row.CONTENT); } catch { throw new EffectPending(); }
    const answer = checkedAnswer(input);
    check(row.SEAL === (await answerRow(callKey, legRef, answer)).SEAL);
    return answer;
  }

  async function stopCall(stopKey, callKey = stopKey) {
    const operation = callOperation('call_stop', stopKey);
    pendingAnswers.delete(digest('command-call', 'answer', callKey));
    const binding = digest('stop/1', operation);
    const recorded = await callRecordExists('call_stop', stopKey);
    await storeOrRead(seal({ operation, kind: 'call_stop', owner: randomUUID(), binding,
      content: binding, call: digest('other-call', operation), leg: digest('other-leg', operation),
      receipt: digest('other-receipt', operation) }), recorded);
  }

  // A signed terminal can beat the answer POST response. Require the
  // existing physical leg reservation, then inhibit only the exact signed
  // session/leg/control identity. This never grants permission to answer.
  async function stopReservedLeg(stopKey, legRef) {
    check(isKey(legRef));
    const leg = digest('command-leg', 'answer', legRef);
    const row = await read(digest('reserved-leg', leg));
    check(row.KIND === 'reservation' && row.LEG_KEY === leg);
    await stopCall(stopKey);
  }

  // The playback claim transfers monitoring authority. A worker missing
  // either half must never use its stale local deadline to end another
  // worker's call. A partial claim needs independent containment.
  async function requireMonitor({ visitKey, callKey, legRef, command, playing }) {
    const action = playing ? 'playback_start' : 'answer';
    const row = await storeOrRead(commandRow({ action, visitKey, callKey, legRef,
      binding: command.binding }, command.id), true);
    check(row.OWNER === command.id);
    await reserve(row, true);
    if (!playing) check(!(await exists('SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = '
      + sqlValue(digest('command', 'playback_start', visitKey)) + ' LIMIT 2')));
  }

  function callRecordExists(kind, callKey) {
    const operation = callOperation(kind, callKey);
    return exists('SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = ' + sqlValue(operation) + ' LIMIT 2');
  }

  async function requireOpen(stopKey, beforeBindingCall) {
    check(!(await callRecordExists('call_stop', stopKey)));
    if (beforeBindingCall) check(!(await callRecordExists('answer_receipt', beforeBindingCall)));
  }

  async function storeOrRead(row, readOnly) {
    const { OPERATION_KEY: operation, KIND: kind, BINDING: binding, CONTENT: content,
      CALL_KEY: call, LEG_KEY: leg, RECEIPT_KEY: receipt } = row;
    let outcome;
    if (!readOnly) {
      requireTarget();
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
  return Object.freeze({ projectId, commit, claimCommand, claimNotification, verifyNotification,
    recordAnswer, readAnswer, stopCall, stopReservedLeg, requireOpen, requireMonitor,
    verify: (kind, key, binding, report = null, admission = null) =>
    commit(kind, key, binding, report, admission, true) });
}

module.exports = { createCatalystEffects, createEffectReader, createEffectRows, EffectPending, TABLE };
