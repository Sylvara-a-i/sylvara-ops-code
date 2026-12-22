'use strict';

const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { types } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows, sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { createEffectReader, createEffectRows, EffectMissing, EffectPending, TABLE } = require('./catalyst-effect-records');
const { insertEffectOnce } = require('./catalyst-effect-insert');
const { boundedInsert } = require('./catalyst-insert');
const { createReceiptBudget } = require('./receipt-budget');

const KEY = /^[a-f0-9]{64}$/;
const MAX_WHERE_CONDITIONS = 5;
const COMMANDS = new Set(['answer', 'playback_start', 'gather', 'ai_assistant_start']);
const ACTION = new Map([['playback', 'playback_start'], ['gather', 'gather'], ['started', 'ai_assistant_start']]);
const STAGE = new Map([...ACTION].map(([stage, action]) => [action, stage]));
const CALL_PROGRESS = ['playback', 'playing', 'gather', 'digit', 'started', 'created', 'ended', 'hangup', 'intake'];
const MAIL_PROGRESS = ['mail_claim', 'mail_result', 'mail_inbox', 'mail_office'];
const TERMINAL_PROGRESS = ['created', 'ended', 'hangup', 'intake'];
const VISIT_PROGRESS = ['prepared', 'assigned'];
const WORKER_REPLIES = new Set(['terminal_answer', 'terminal_start', 'monitor_answer', 'monitor_start']);
const WORKER_PROGRESS = new Set(['terminal_worker', 'terminal_pickup', 'monitor_worker', ...WORKER_REPLIES]);
const MONITOR_FACTS = new Set(['monitor_leg', 'monitor_hangup']);
const PROGRESS = new Set([...CALL_PROGRESS, ...MAIL_PROGRESS, ...VISIT_PROGRESS, 'direct_event', 'blocked', 'disconnect', ...MONITOR_FACTS,
  ...WORKER_PROGRESS]);
const COMMAND_FIELDS = ['visitKey', 'legRef', 'binding', 'owner'];
const ANSWER_KEYS = ['visit', 'identity', 'release', 'revision', 'eventId', 'eventDigest', 'binding'];
const TIMES = ['prepared', 'initiatedAt', 'commandAt', 'acknowledgedAt'];
const FIELDS = [...ANSWER_KEYS, 'owner', ...TIMES];
const isKey = value => typeof value === 'string' && KEY.test(value);
const isCall = key => typeof key === 'string' && /^call_[a-f0-9]{64}$/.test(key);
const isOwner = value => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

function ordered(input, names) {
  check(input && !types.isProxy(input) && Object.getPrototypeOf(input) === Object.prototype);
  const fields = Reflect.ownKeys(input);
  check(fields.length === names.length && fields.every((name, i) => {
    const field = Object.getOwnPropertyDescriptor(input, name);
    return name === names[i] && field.enumerable && Object.hasOwn(field, 'value');
  }));
}

function checkedAnswer(input) {
  ordered(input, FIELDS);
  check(ANSWER_KEYS.every(key => isKey(input[key])) && isOwner(input.owner)
    && TIMES.every((key, i) => Number.isSafeInteger(input[key]) && input[key] > 0
      && (!i || input[key] >= input[TIMES[i - 1]])));
  return Object.freeze({ ...input });
}

// The runtime owns authenticated decryption and semantic equality. This layer
// admits only the canonical byte encoding and non-secret command references.
function checkedProgress(stage, content, command) {
  check(PROGRESS.has(stage) && typeof content === 'string' && content.length >= 39 && content.length <= 7600);
  const bytes = Buffer.from(content, 'base64url');
  check(bytes.length >= 29 && bytes.length <= 5700 && bytes.toString('base64url') === content);
  if (ACTION.has(stage)) {
    ordered(command, COMMAND_FIELDS);
    check([command.visitKey, command.legRef, command.binding].every(isKey) && isOwner(command.owner));
    command = Object.freeze({ ...command });
  } else check(command === null);
  return Object.freeze({ content, command });
}

function createCatalystEffects(options, insert = insertEffectOnce, requireWorker) {
  return createEffects(options, insert, false, undefined, requireWorker);
}

// The cold tablet has no writer. Only the separate signed-event listener
// receives a single insert capability. A narrowed copy of a command worker
// must never stand in for either of these private roles.
const aliasRoles = new WeakMap();
const deliveryAudits = new WeakMap();

// Keep the absence read on the exact independently bound store. A partial
// copy of a worker cannot claim that a missing outcome was never written.
function bindDeliveryAudit(store, keySecret, offline) {
  const entry = deliveryAudits.get(store);
  check(entry && entry.keySecret === keySecret && (!offline || entry.offline()));
  return entry.requireNoSubmission;
}

function bindDirectEventReader(store, keySecret) {
  const entry = deliveryAudits.get(store);
  check(entry && entry.keySecret === keySecret);
  return entry.readEvents;
}

function reserveDirectOffer(store, keySecret, claims, signal) {
  const entry = deliveryAudits.get(store);
  check(entry && entry.keySecret === keySecret && entry.reserveOffer);
  return entry.reserveOffer(claims, signal);
}

function exactSettings(value, fields) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === fields.length && fields.every(name =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, 'value')));
}

function createAliasEffects(options, insert) {
  check(options && !types.isProxy(options));
  const receiver = Object.hasOwn(options, 'writer');
  const fields = ['environment', 'table', 'auditor', 'keySecret', 'timeoutMs'];
  if (receiver) fields.push('writer');
  exactSettings(options, fields);
  if (receiver) {
    exactSettings(options.writer, ['app', 'projectId']);
    check(options.writer?.app && (insert === undefined || typeof insert === 'function'));
    insert ??= insertEffectOnce;
  } else check(options.writer === undefined && insert === undefined);
  const store = createEffects(options, insert, true);
  aliasRoles.set(store, receiver);
  return store;
}

function isAliasEffects(store, receiver) {
  return typeof receiver === 'boolean' && aliasRoles.get(store) === receiver;
}

// The private binder can observe whether this visit has already been used.
// Only the call worker can assign the incoming call. Neither the cold tablet
// nor a narrowed copy of a general worker can stand in for the binder.
const assignments = new WeakMap();

function createAssignmentEffects(options, insert = insertEffectOnce) {
  exactSettings(options, ['environment', 'table', 'writer', 'auditor', 'keySecret', 'timeoutMs', 'callKey']);
  exactSettings(options.writer, ['app', 'projectId']);
  const { callKey, keySecret } = options;
  check(isCall(callKey) && typeof keySecret === 'string' && keySecret.length >= 32 && typeof insert === 'function');
  const store = createEffects(options, insert, false, callKey);
  assignments.set(store, { callKey, keySecret });
  return store;
}

function isAssignmentEffects(store, projectId, callKey, keySecret) {
  const pin = assignments.get(store);
  return !!pin && store.projectId === projectId && pin.callKey === callKey && pin.keySecret === keySecret;
}

function createEffects({ environment, table, writer, auditor, keySecret, timeoutMs }, insert, aliasOnly, assignmentKey,
  requireWorker) {
  const reader = aliasOnly && !writer;
  const app = writer?.app;
  const projectId = reader ? auditor?.config?.projectId : writer?.projectId;
  const clients = reader ? [auditor] : [app, auditor];
  check(environment === 'development' && table === TABLE && auditor && (reader || (app && app !== auditor))
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && clients.every(client => Object.isFrozen(client.config) && client.config?.projectId === projectId
      && client.config.environment?.toLowerCase() === environment));
  const target = reader ? null : Object.freeze({ app, projectId });
  const { effect, notificationRow, seal, digest, progressRow, checkedRow,
    callOperation: operationFor } = createEffectRows(keySecret);
  const writerConfig = app?.config;
  const auditConfig = auditor.config;
  const lookup = createEffectReader({ auditor, keySecret, timeoutMs });
  const pendingCommands = new Map();
  const budget = createReceiptBudget({ projectId, timeoutMs, digest, seal, callOperation, queryRows, insertAndRead });

  function requireTarget() {
    requireWorker?.();
    check(app?.config === writerConfig && auditor.config === auditConfig);
  }

  async function read(operation) {
    requireTarget();
    const row = await lookup(operation);
    requireTarget();
    return row;
  }

  async function commit(kind, key, binding, report = null, evidence = null, readOnly = false, signal) {
    return persist(effect(kind, key, binding, report, evidence), readOnly, false, signal);
  }

  async function envelope({ operationKey, payloadDigest, report, messageKey }) {
    const request = await storeOrRead(effect('request', operationKey, payloadDigest, report), true);
    return notificationRow(operationKey, messageKey, request);
  }

  const claimRef = row => digest('notification-winner/1', row.ROWID, row.SEAL);

  // Only for verifying existing evidence. Never combine an insert with its
  // independent readback or let this observation authorize a dispatch.
  async function readPair(expected, companionKey, buildCompanion, polling = false) {
    const firstKey = expected.OPERATION_KEY;
    check(firstKey !== companionKey);
    const rows = await queryRows('SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = '
      + sqlValue(firstKey) + ' OR OPERATION_KEY = ' + sqlValue(companionKey) + ' LIMIT 3');
    if (polling) {
      // The command can be visible before its reservation. Only the same
      // physical primary alone is pending. A vanished or changed row holds.
      const current = rows.find(row => row.OPERATION_KEY === firstKey);
      check(current && current.ROWID === expected.ROWID && checkedRow(firstKey, current).SEAL === expected.SEAL);
      if (rows.length === 1) return null;
    }
    if (rows.length < 2) throw new EffectPending();
    check(rows.length === 2 && rows[0].ROWID !== rows[1].ROWID && rows.every(row => isOwner(row.OWNER)));
    const [first, second] = rows[0].OPERATION_KEY === firstKey ? rows : [rows[1], rows[0]];
    const primary = matchEffect(expected, checkedRow(firstKey, first));
    // The winning row's ID and seal are authoritative even after a restart.
    const companion = matchEffect(buildCompanion(primary), checkedRow(companionKey, second));
    return { primary, companion };
  }

  async function verifyNotification({ operationKey, payloadDigest, report, messageKey }) {
    const { companion } = await readPair(effect('request', operationKey, payloadDigest, report),
      digest('operation', 'notification', operationKey), request => notificationRow(operationKey, messageKey, request));
    return claimRef(companion);
  }

  // The alias timestamp is independent of the controlled inbox and office
  // receipts. A restored notification cannot inherit a different winner's event.
  function aliasIdentity({ operationKey, messageKey, claimed }, winner) {
    check(typeof operationKey === 'string' && /^demo_[a-f0-9]{64}$/.test(operationKey)
      && isKey(messageKey) && isKey(winner) && Number.isSafeInteger(claimed) && /^[1-9]\d{12}$/.test(String(claimed)));
    return { operation: digest('operation', 'alias_arrival', operationKey), claimed,
      binding: digest('alias-arrival/1', projectId, operationKey, messageKey, claimed, winner) };
  }

  function aliasRow({ operation, claimed, binding }, observedAt, owner) {
    check(isOwner(owner) && Number.isSafeInteger(observedAt) && /^[1-9]\d{12}$/.test(String(observedAt))
      && observedAt >= claimed && observedAt - claimed <= 60000);
    return seal({ operation, binding, kind: 'alias_arrival', content: String(observedAt), owner,
      call: digest('other-call', operation), leg: digest('other-leg', operation),
      receipt: digest('other-receipt', operation) });
  }

  // The caller has already verified the notification pair. Only a successful
  // exact lookup with zero rows means there was no matching alias observation.
  async function readAliasArrival(row, winner, signal) {
    signal?.throwIfAborted();
    const identity = aliasIdentity(row, winner);
    const rows = await queryRows(operationQuery(identity.operation));
    signal?.throwIfAborted();
    if (!rows.length) return null;
    check(rows.length === 1);
    const actual = checkedRow(identity.operation, rows[0]);
    check(typeof actual.CONTENT === 'string' && /^[1-9]\d{12}$/.test(actual.CONTENT));
    const observedAt = Number(actual.CONTENT);
    matchEffect(aliasRow(identity, observedAt, actual.OWNER), actual);
    return observedAt;
  }

  async function recordAliasArrival({ operationKey, payloadDigest, report, messageKey, claimed },
    winner, observedAt, signal, confirm, requireCurrent, confirmAlias) {
    if (aliasOnly) check(typeof requireCurrent === 'function');
    if (confirmAlias !== undefined) check(aliasOnly && typeof confirmAlias === 'function');
    const row = { operationKey, payloadDigest, report, messageKey, claimed };
    const candidate = aliasRow(aliasIdentity(row, winner), observedAt, randomUUID());
    const prior = await readAliasArrival(row, winner, signal);
    check(prior === null || prior === observedAt);
    signal?.throwIfAborted();
    check(await verifyNotification(row) === winner);
    // The final readbacks can outlive the visit. Recheck its authority
    // immediately before insertion and before acknowledging a stored result.
    await confirm();
    signal?.throwIfAborted();
    if (prior === null) {
      const stored = matchEffect(candidate, await insertAndRead(candidate, signal, requireCurrent, undefined, confirmAlias));
      signal?.throwIfAborted();
      check(isOwner(stored.OWNER));
      await confirm();
      signal?.throwIfAborted();
    }
    return observedAt;
  }

  // A partial restore may have lost the claim but retained its children.
  // Never recreate a dispatch right on top of an existing outcome.
  async function hasOutcome(operationKey) {
    const where = ['submission', 'inbox', 'office', 'alias_arrival'].map(kind =>
      'OPERATION_KEY = ' + sqlValue(digest('operation', kind, operationKey)))
      .concat(budget.selector(operationKey)).join(' OR ');
    return exists('SELECT OPERATION_KEY FROM ' + TABLE + ' WHERE ' + where + ' LIMIT 1');
  }

  async function queryRows(query) {
    requireTarget();
    let result;
    try { result = await bounded(() => auditor.zcql().executeZCQLQuery(query), timeoutMs); }
    catch { throw new EffectPending(); }
    requireTarget();
    return unwrapRows(result, TABLE);
  }

  async function exists(query) {
    return (await queryRows(query)).length !== 0;
  }

  async function requireAbsent(keys) {
    check(keys.length > 0 && keys.length <= MAX_WHERE_CONDITIONS && keys.every(isKey));
    const where = keys.map(key => 'OPERATION_KEY = ' + sqlValue(key)).join(' OR ');
    check(!await exists('SELECT OPERATION_KEY FROM ' + TABLE + ' WHERE ' + where + ' LIMIT 1'));
  }

  // A fresh reader cannot infer absence from its local view. Check for
  // surviving children too, even if the original request is missing.
  async function requireUnclaimedRequest(operationKey, callKey, requireCurrent) {
    check(typeof operationKey === 'string' && /^demo_[a-f0-9]{64}$/.test(operationKey) && isCall(callKey));
    requireCurrent?.();
    await requireAbsent(['request', 'notification'].map(kind => digest('operation', kind, operationKey)));
    requireCurrent?.();
    await requireAbsent(MAIL_PROGRESS.map(stage => callOperation('progress/' + stage, callKey)));
    requireCurrent?.();
    check(!await hasOutcome(operationKey));
    requireCurrent?.();
  }

  // Only the original writer may cross the send boundary. Reading the same
  // durable pair after a restart can verify evidence but cannot rearm it.
  async function claimNotification({ operationKey, payloadDigest, report, messageKey }) {
    const input = { operationKey, payloadDigest, report, messageKey };
    const candidate = await envelope(input);
    // A peer may have finished since this worker read the Mail journal.
    // Hold for independent readback without vetoing the winner's result.
    // An orphaned outcome also cannot authorize a new claim.
    if (await hasOutcome(operationKey)) throw new EffectPending();
    const { OWNER, ROWID } = await storeOrRead(candidate, false);
    if (OWNER !== candidate.OWNER) return null;
    let spent = false;
    return async function authorizeOnce() {
      check(!spent);
      spent = true;
      const current = await storeOrRead(await envelope(input), true);
      check(current.ROWID === ROWID && current.SEAL === candidate.SEAL);
      check(!await hasOutcome(operationKey));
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
    const progress = input.progress === true;
    // A partial restore could leave the receipt without its original command.
    if (row.KIND === 'answer' && await callRecordExists('answer_receipt', input.callKey)) return null;
    if (progress && STAGE.has(row.KIND) && await callRecordExists('progress/' + STAGE.get(row.KIND), input.callKey)) {
      return null;
    }
    const won = await persist(row, false, progress);
    return won ? owner : null;
  }

  function reservation(primary) {
    return seal({
      operation: digest('reserved-leg', primary.LEG_KEY),
      call: digest('reserved-receipt', primary.RECEIPT_KEY),
      kind: 'reservation', owner: primary.OWNER, binding: primary.SEAL,
      content: primary.SEAL, leg: primary.LEG_KEY, receipt: primary.RECEIPT_KEY,
    });
  }

  async function verifiedReservation(row, polling = false) {
    const pair = await readPair(row, digest('reserved-leg', row.LEG_KEY), reservation, polling);
    if (pair) check(pair.companion.OWNER === pair.primary.OWNER);
    return pair;
  }

  // The private Job can acknowledge the winning command but never acquires
  // a dispatch right or the caller's local right to record a provider reply.
  async function readTerminalCommand(visitKey, action) {
    check(isKey(visitKey) && (action === 'answer' || action === 'ai_assistant_start'));
    const operation = digest('command', action, visitKey);
    const rows = await queryRows(operationQuery(operation));
    if (!rows.length) return null;
    check(rows.length === 1);
    const row = checkedRow(operation, rows[0]);
    check(row.KIND === action && isOwner(row.OWNER) && row.CONTENT === row.BINDING
      && [row.CALL_KEY, row.LEG_KEY, row.BINDING].every(isKey)
      && row.RECEIPT_KEY === digest('command-receipt', operation));
    if (!await verifiedReservation(row, true)) return null;
    return Object.freeze({ owner: row.OWNER, binding: row.BINDING });
  }

  const commandRef = (primary, reserved) => digest(primary.KIND === 'answer' ? 'answer-command/1' : 'progress-command/1',
    projectId, primary.ROWID, primary.SEAL, reserved.ROWID, reserved.SEAL);

  async function persist(row, readOnly, progress = false, signal) {
    signal?.throwIfAborted();
    const paired = row.KIND === 'admission' || COMMANDS.has(row.KIND);
    if (readOnly && paired) {
      await verifiedReservation(row);
      return false;
    }
    const primary = await storeOrRead(row, readOnly, signal);
    const won = !readOnly && primary.OWNER === row.OWNER;
    // Development permits only two unique varchar columns. Reserve the
    // operation and call first. Only that insert's owner may attempt the
    // companion reservation. A partial pair stays spent and needs review.
    if (won && paired) {
      const reserved = await storeOrRead(reservation(primary), false, signal);
      check(reserved.OWNER === primary.OWNER && reserved.ROWID !== primary.ROWID);
      if (primary.KIND === 'answer' || progress) {
        // Only this worker can record the acknowledgment. Expiry or capacity
        // failure leaves the durable command spent, never eligible for replay.
        const now = performance.now();
        for (const [key, entry] of pendingCommands) if (entry.until <= now) pendingCommands.delete(key);
        check(pendingCommands.size < 64);
        pendingCommands.set(primary.CALL_KEY, { owner: primary.OWNER, until: now + 60_000,
          ref: commandRef(primary, reserved) });
      }
    }
    return won;
  }

  function callOperation(kind, callKey) {
    check(isCall(callKey));
    return operationFor(projectId, kind, callKey);
  }

  function takePending(action, callKey, owner) {
    const key = digest('command-call', action, callKey);
    const pending = pendingCommands.get(key);
    check(pending?.owner === owner);
    pendingCommands.delete(key);
    check(pending.until > performance.now());
    return pending;
  }

  async function verifyCommand(action, callKey, command) {
    const { primary, companion } = await verifiedReservation(commandRow({ ...command, action, callKey }, command.owner));
    check(primary.OWNER === command.owner);
    return commandRef(primary, companion);
  }

  // The Job's acknowledgment cannot replace either physical reservation.
  // Only the dispatching process has this claim. Leave it for the provider reply.
  async function requirePendingCommand(input) {
    exactSettings(input, ['action', 'visitKey', 'callKey', 'legRef', 'binding', 'owner']);
    const { action, visitKey, callKey, legRef, binding, owner } = input;
    check((action === 'answer' || action === 'ai_assistant_start') && isCall(callKey) && isOwner(owner));
    const key = digest('command-call', action, callKey);
    const pending = pendingCommands.get(key);
    check(pending?.owner === owner && pending.until > performance.now());
    const ref = await verifyCommand(action, callKey, { visitKey, legRef, binding, owner });
    check(pending.ref === ref && pendingCommands.get(key) === pending && pending.until > performance.now());
    return true;
  }

  // A signed warning can beat the start reply. Confirm both immutable
  // reservations for this call and leg. This never grants command authority.
  async function requireStartReservation({ visitKey, callKey, legRef }) {
    check(isCall(callKey) && isKey(visitKey) && isKey(legRef));
    const action = 'ai_assistant_start';
    const [admission, command] = await Promise.all([
      read(digest('operation', 'admission', visitKey)), read(digest('command', action, visitKey)),
    ]);
    check(admission.KIND === 'admission' && admission.CALL_KEY === callKey.slice(5)
      && admission.LEG_KEY === legRef && admission.CONTENT === admission.BINDING);
    await Promise.all([verifiedReservation(admission), verifyCommand(action, callKey, {
      visitKey, legRef, owner: command.OWNER, binding: command.BINDING,
    })]);
    return Object.freeze({ owner: command.OWNER, binding: command.BINDING });
  }

  // A second worker can recognize pending playback or Gather, but only
  // the owner can write the provider acknowledgment or issue the command.
  async function requireMediaReservation(action, { visitKey, callKey, legRef }) {
    check(isCall(callKey) && isKey(visitKey) && isKey(legRef));
    const command = await read(digest('command', action, visitKey));
    const reservation = { owner: command.OWNER, binding: command.BINDING };
    await verifyCommand(action, callKey, { visitKey, legRef, ...reservation });
    return Object.freeze(reservation);
  }
  const requirePlaybackReservation = ref => requireMediaReservation('playback_start', ref);
  const requireGatherReservation = ref => requireMediaReservation('gather', ref);

  // An early answered event can ask the carrier to deliver again. Reading
  // both sealed reservations never transfers ownership of the answer POST.
  async function requireAnswerReservation({ visitKey, callKey, legRef }) {
    check(isCall(callKey) && isKey(visitKey) && isKey(legRef));
    const command = await read(digest('command', 'answer', visitKey));
    await verifyCommand('answer', callKey, { visitKey, legRef, binding: command.BINDING, owner: command.OWNER });
    await requireAbsent([digest('command', 'playback_start', visitKey),
      ...['playback', 'playing', 'disconnect', 'hangup'].map(stage => callOperation('progress/' + stage, callKey))]);
  }

  async function answerRow(callKey, legRef, answer) {
    const operation = callOperation('answer_receipt', callKey);
    const binding = await verifyCommand('answer', callKey, { visitKey: answer.visit,
      legRef, binding: answer.binding, owner: answer.owner });
    return seal({ operation, kind: 'answer_receipt', binding, content: JSON.stringify(answer),
      owner: answer.owner, call: digest('other-call', operation), leg: legRef,
      receipt: digest('other-receipt', operation) });
  }

  async function recordAnswer({ callKey, legRef, answer }) {
    const snapshot = checkedAnswer(answer);
    check(isCall(callKey) && isKey(legRef));
    const pending = takePending('answer', callKey, snapshot.owner);
    const row = await answerRow(callKey, legRef, snapshot);
    check(pending.until > performance.now() && row.BINDING === pending.ref);
    const actual = await storeOrRead(row, false);
    check(actual.SEAL === row.SEAL);
  }

  // Historical evidence only. A separate open-call and current assignment
  // check is mandatory immediately before each subsequent command.
  async function readAnswer({ callKey, legRef }) {
    check(isKey(legRef));
    const result = await readAnsweredCall(callKey);
    check(result.legRef === legRef);
    return result.answer;
  }

  async function readAnsweredCall(callKey) {
    const row = await read(callOperation('answer_receipt', callKey));
    const legRef = row.LEG_KEY;
    check(row.KIND === 'answer_receipt' && isKey(legRef) && typeof row.CONTENT === 'string');
    let input;
    try { input = JSON.parse(row.CONTENT); } catch { throw new EffectPending(); }
    const answer = checkedAnswer(input);
    check(row.SEAL === (await answerRow(callKey, legRef, answer)).SEAL);
    return Object.freeze({ legRef, answer });
  }

  async function restoreProgress(callKey, stage, operation, row) {
    check(row.KIND === 'call_progress' && typeof row.ROWID === 'string' && /^[1-9]\d{0,29}$/.test(row.ROWID)
      && isOwner(row.OWNER) && typeof row.CONTENT === 'string' && Buffer.byteLength(row.CONTENT) <= 8000);
    let data;
    try { data = JSON.parse(row.CONTENT); } catch { throw new EffectPending(); }
    const value = checkedProgress(stage, data?.content, data?.command);
    const expected = progressRow(operation, value, row.OWNER, row.BINDING);
    check(Object.entries(expected).every(([name, field]) => row[name] === field));
    if (value.command) {
      check(row.OWNER === value.command.owner
        && row.BINDING === await verifyCommand(ACTION.get(stage), callKey, value.command));
    }
    return value;
  }

  async function readProgress({ callKey, stage }) {
    check(PROGRESS.has(stage) && !(aliasOnly && (WORKER_PROGRESS.has(stage) || MONITOR_FACTS.has(stage))));
    const operation = callOperation('progress/' + stage, callKey);
    // An unconfirmed privacy block can also close the session. Check both
    // in one read. Normal hangup stops only the physical leg, a separate key.
    const stop = stage === 'blocked' && callOperation('call_stop', callKey);
    // A failed query or an encrypted column the auditor cannot read must
    // never be treated as proof that a transition has not yet happened.
    const rows = await queryRows(stop ? 'SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = '
      + sqlValue(operation) + ' OR OPERATION_KEY = ' + sqlValue(stop) + ' LIMIT 3' : operationQuery(operation));
    if (rows.length === 0) return null;
    if (stop) {
      check(rows.length <= 2 && new Set(rows.map(row => row.OPERATION_KEY)).size === rows.length
        && new Set(rows.map(row => row.ROWID)).size === rows.length);
      const veto = rows.find(row => row.OPERATION_KEY === stop);
      if (veto) {
        check(isOwner(veto.OWNER));
        matchEffect(stopRow(stop, veto.OWNER), checkedRow(stop, veto));
        if (rows.length === 2) await restoreProgress(callKey, stage, operation, rows.find(row => row !== veto));
        return Object.freeze({ sessionStopped: true });
      }
    }
    check(rows.length === 1);
    return restoreProgress(callKey, stage, operation, rows[0]);
  }

  // A visit's two immutable markers share an address. Never mix them with
  // call progress or reuse a batch across separate authorization checks.
  async function readProgressBatch({ callKey, group }) {
    check(isCall(callKey));
    let stages;
    if (group === 'visit') stages = VISIT_PROGRESS;
    else if (group === 'call') stages = CALL_PROGRESS;
    else if (group === 'mail') stages = MAIL_PROGRESS;
    else {
      check(group === 'terminal' && !aliasOnly);
      stages = TERMINAL_PROGRESS;
    }
    const results = await readProgressSet(stages.map(stage => ({ stage, callKey })));
    return Object.freeze(Object.fromEntries(stages.map((stage, i) => [stage, results[i]])));
  }

  async function readProgressSet(entries) {
    const operations = entries.map(({ stage, callKey }) => callOperation('progress/' + stage, callKey));
    check(new Set(operations).size === operations.length);
    // One direct decision can include preparation, both stops, the worker
    // and final evidence. Match the bounded set of varchar keys together.
    // Keep the existing five-condition reads for the other progress groups.
    const direct = entries.every(entry => entry.stage === 'direct_event');
    const width = direct ? operations.length : MAX_WHERE_CONDITIONS;
    const chunks = [];
    for (let i = 0; i < operations.length; i += width) {
      chunks.push(operations.slice(i, i + width));
    }
    const batches = await Promise.all(chunks.map(async keys => {
      const where = keys.length > MAX_WHERE_CONDITIONS
        ? 'OPERATION_KEY IN (' + keys.map(key => sqlValue(key)).join(', ') + ')'
        : keys.map(operation => 'OPERATION_KEY = ' + sqlValue(operation)).join(' OR ');
      const rows = await queryRows('SELECT * FROM ' + TABLE + ' WHERE ' + where + ' LIMIT ' + (keys.length + 1));
      check(rows.length <= keys.length);
      for (const row of rows) check(keys.includes(row.OPERATION_KEY));
      return rows;
    }));
    const found = new Map();
    const ids = new Set();
    for (const row of batches.flat()) {
      check(!found.has(row.OPERATION_KEY) && !ids.has(row.ROWID));
      found.set(row.OPERATION_KEY, row);
      ids.add(row.ROWID);
    }
    // Catalyst may reorder rows. Verify every present stage using the
    // original seal and command pair before returning even a partial set.
    const results = await Promise.all(entries.map(async ({ stage, callKey }, i) => {
      const operation = operations[i];
      const row = found.get(operation);
      return row ? restoreProgress(callKey, stage, operation, row) : null;
    }));
    requireTarget();
    return results;
  }

  async function recordProgress({ callKey, stage, content, command = null }, signal, checkBeforeInsert, requireAssignment) {
    signal?.throwIfAborted();
    check(!WORKER_PROGRESS.has(stage) || typeof requireWorker === 'function');
    const value = checkedProgress(stage, content, command);
    const operation = callOperation('progress/' + stage, callKey);
    let reference;
    if (value.command) {
      const action = ACTION.get(stage);
      const pending = takePending(action, callKey, value.command.owner);
      reference = await verifyCommand(action, callKey, value.command);
      check(pending.until > performance.now() && pending.ref === reference);
    } else {
      const prior = await readProgress({ callKey, stage });
      if (prior) return prior;
    }
    const candidate = progressRow(operation, value, value.command?.owner ?? randomUUID(), reference);
    if (assignmentKey) {
      // The prior-row read could outlast approval. Bound only the recheck
      // here so a late result can never continue into the insert.
      signal?.throwIfAborted();
      const ready = await bounded(checkBeforeInsert, timeoutMs);
      check(ready === undefined || ready === true);
    }
    signal?.throwIfAborted();
    const row = await insertAndRead(candidate, signal, requireAssignment, stage);
    if (value.command || row.OWNER === candidate.OWNER) check(row.SEAL === candidate.SEAL);
    // Independent encryptions of the same facts can differ. Return the actual
    // winner, including to a racing observer, for the caller to decrypt/check.
    return restoreProgress(callKey, stage, operation, row);
  }

  // Check all four keys before spending any of them. Absence is never
  // ownership. Each unique insert must independently read back our exact
  // encrypted value and owner before the next reservation can start.
  async function reserveOffer(claims, signal) {
    signal.throwIfAborted();
    const stage = 'direct_event';
    check(Array.isArray(claims) && claims.length === 4);
    const candidates = claims.map(({ callKey, content }) => {
      check(isCall(callKey));
      const operation = callOperation('progress/' + stage, callKey);
      const value = checkedProgress(stage, content, null);
      return progressRow(operation, value, randomUUID());
    });
    const keys = candidates.map(row => row.OPERATION_KEY);
    check(new Set(keys).size === 4);
    await requireAbsent(keys);
    for (const candidate of candidates) {
      signal.throwIfAborted();
      const row = await storeOrRead(candidate, false, signal);
      check(row.OWNER === candidate.OWNER && row.SEAL === candidate.SEAL);
    }
    signal.throwIfAborted();
  }

  function stopRow(operation, owner) {
    const binding = digest('stop/1', operation);
    return seal({ operation, kind: 'call_stop', owner, binding,
      content: binding, call: digest('other-call', operation), leg: digest('other-leg', operation),
      receipt: digest('other-receipt', operation) });
  }

  async function stopCall(stopKey, callKey = stopKey) {
    const operation = callOperation('call_stop', stopKey);
    for (const action of COMMANDS) pendingCommands.delete(digest('command-call', action, callKey));
    const recorded = await callRecordExists('call_stop', stopKey);
    await storeOrRead(stopRow(operation, randomUUID()), recorded);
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
    await verifyCommand(action, callKey, { visitKey, legRef, binding: command.binding, owner: command.id });
    if (!playing) check(!(await exists('SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = '
      + sqlValue(digest('command', 'playback_start', visitKey)) + ' LIMIT 2')));
  }

  function operationQuery(operation) {
    return 'SELECT * FROM ' + TABLE + ' WHERE OPERATION_KEY = ' + sqlValue(operation) + ' LIMIT 2';
  }

  function callRecordExists(kind, callKey) {
    return exists(operationQuery(callOperation(kind, callKey)));
  }

  async function requireOpen(stopKey, beforeBindingCall) {
    check(!(await callRecordExists('call_stop', stopKey)));
    if (beforeBindingCall) check(!(await callRecordExists('answer_receipt', beforeBindingCall)));
  }

  async function insertAndRead(row, signal, requireAssignment, stage, confirmAlias) {
    check(target && (!aliasOnly || row.KIND === 'alias_arrival'));
    if (assignmentKey) check(row.KIND === 'call_progress'
      && row.OPERATION_KEY === callOperation('progress/prepared', assignmentKey));
    const outcome = await boundedInsert({ bounded, insert, target, row, timeoutMs, confirmAlias, requireCurrent() {
      signal?.throwIfAborted();
      requireTarget();
      requireAssignment?.();
    } });
    let actual;
    try { actual = await read(row.OPERATION_KEY); }
    catch (error) {
      // An acknowledged command may already be visible to the callback.
      // Recover a transient audit outage once, without another insert.
      if (!WORKER_REPLIES.has(stage) || outcome === 'duplicate'
        || !(error instanceof EffectPending) || error instanceof EffectMissing) throw error;
      signal?.throwIfAborted();
      actual = await read(row.OPERATION_KEY);
    }
    // A lost reply is recoverable by this attempt's UUID. A contradictory
    // response, even with a valid row, is never authority to dispatch.
    if (outcome === 'duplicate') check(actual.OWNER !== row.OWNER);
    if (outcome === 'success') check(actual.OWNER === row.OWNER);
    return actual;
  }

  async function storeOrRead(row, readOnly, signal) {
    return matchEffect(row, readOnly ? await read(row.OPERATION_KEY) : await insertAndRead(row, signal));
  }

  function matchEffect(row, actual) {
    check(actual.OPERATION_KEY === row.OPERATION_KEY && actual.KIND === row.KIND
      && actual.BINDING === row.BINDING && actual.CONTENT === row.CONTENT
      && actual.CALL_KEY === row.CALL_KEY && actual.LEG_KEY === row.LEG_KEY && actual.RECEIPT_KEY === row.RECEIPT_KEY);
    return actual;
  }
  if (assignmentKey) return Object.freeze({
    projectId,
    async readProgress(input) {
      exactSettings(input, ['callKey', 'stage']);
      check(input.callKey === assignmentKey && ['prepared', 'assigned'].includes(input.stage));
      return readProgress({ callKey: assignmentKey, stage: input.stage });
    },
    async recordProgress(input, signal, checkBeforeInsert, requireAssignment) {
      exactSettings(input, ['callKey', 'stage', 'content']);
      check(input.callKey === assignmentKey && input.stage === 'prepared' && typeof checkBeforeInsert === 'function');
      return recordProgress({ callKey: assignmentKey, stage: 'prepared', content: input.content },
        signal, checkBeforeInsert, requireAssignment);
    },
  });
  const reads = { projectId, readAnsweredCall, readProgress, readProgressBatch, verifyNotification, requireUnclaimedRequest,
    readAliasArrival, verify: (kind, key, binding, report = null, evidence = null) =>
      commit(kind, key, binding, report, evidence, true) };
  const store = aliasOnly ? Object.freeze(reader ? reads : { ...reads, recordAliasArrival })
    : Object.freeze({ ...reads, ...(typeof requireWorker === 'function' ? { readTerminalCommand } : {}),
      commit, claimCommand, claimNotification, recordAliasArrival,
      reserveInboxCheck: budget.reserveInboxCheck, readInboxClosed: budget.readInboxClosed,
      recordAnswer, readAnswer, recordProgress, stopCall, stopReservedLeg, requireOpen, requireMonitor,
      requirePendingCommand, requireStartReservation, requirePlaybackReservation, requireGatherReservation, requireAnswerReservation });
  deliveryAudits.set(store, { keySecret, reserveOffer: aliasOnly ? undefined : reserveOffer,
    readEvents(callKeys) {
      check(Array.isArray(callKeys) && callKeys.length > 0 && callKeys.length <= 15 && callKeys.every(isCall));
      return readProgressSet(callKeys.map(callKey => ({ stage: 'direct_event', callKey })));
    },
    offline: () => (reader || insert !== insertEffectOnce)
      && clients.every(client => !client.credential && !client.connections && !client.datastore),
    async requireNoSubmission(operationKey, requireUnclaimed = false) {
      check(typeof operationKey === 'string' && /^demo_[a-f0-9]{64}$/.test(operationKey));
      // A qualification cannot even own a notification. A notification
      // under reconciliation already has a claim and checks only dispatch.
      if (requireUnclaimed) {
        await requireAbsent([digest('operation', 'notification', operationKey)]);
        check(!await hasOutcome(operationKey));
      } else await requireAbsent([digest('operation', 'submission', operationKey)]);
    },
  });
  return store;
}

module.exports = { createCatalystEffects, createAliasEffects, isAliasEffects, createAssignmentEffects, isAssignmentEffects,
  createEffectReader, createEffectRows, bindDeliveryAudit, bindDirectEventReader, reserveDirectOffer, EffectPending, TABLE };
