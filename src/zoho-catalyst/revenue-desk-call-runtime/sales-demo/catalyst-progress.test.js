'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, randomBytes, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const test = require('node:test');
const { createCatalystEffects, createAliasEffects, createAssignmentEffects, isAssignmentEffects,
  createEffectRows, EffectPending, TABLE } = require('./catalyst-effects');
const { createProgress } = require('./telnyx-progress');

const hex = digit => digit.repeat(64);
const callKey = 'call_' + hex('a');
const details = { visitKey: hex('b'), legRef: hex('c'), binding: hex('d') };
const actions = { playback: 'playback_start', gather: 'gather', started: 'ai_assistant_start' };
const key = randomBytes(32);
function encrypt(bytes = 16) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const payload = cipher.update(Buffer.alloc(bytes, 1));
  return Buffer.concat([iv, payload, cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function fixture() {
  const rows = new Map();
  const attempts = [];
  const reads = [];
  const state = {};
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const writer = { app: { config }, projectId: config.projectId };
  const auditor = { config, zcql: () => ({ executeZCQLQuery(sql) {
    if (sql.includes(' OR ')) {
      const operations = [...sql.matchAll(/OPERATION_KEY = '([0-9a-f]{64})'/g)].map(match => match[1]);
      reads.push(operations);
      assert.ok([2, 4, 5].includes(operations.length));
      assert.equal(new Set(operations).size, operations.length);
      const where = operations.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ');
      assert.equal(sql, 'SELECT * FROM DemoVoiceEffectsV1 WHERE ' + where + ' LIMIT ' + (operations.length + 1));
      if (state.offline) throw new Error('Unavailable');
      const matches = operations.filter(key => rows.has(key)).reverse().map(key => ({ ...rows.get(key) }));
      return state.batch ? state.batch(matches, operations) : matches.map(row => ({ [TABLE]: row }));
    }
    const [, operation] = /^SELECT \* FROM DemoVoiceEffectsV1 WHERE OPERATION_KEY = '([0-9a-f]{64})' LIMIT 2$/.exec(sql);
    reads.push(operation);
    if (state.offline) throw new Error('Unavailable');
    const row = rows.get(operation);
    if (state.invalid) return null;
    if (!row) return [];
    if (state.onStored) return state.onStored({ ...row });
    const result = { [TABLE]: { ...row } };
    return state.duplicate ? [result, result] : [result];
  } }) };
  const options = { environment: 'development', table: TABLE, writer, auditor, keySecret: hex('e'), timeoutMs: 500 };
  const insert = async (target, row) => {
    attempts.push(row.KIND);
    assert.equal(target.app, writer.app);
    if (state.reject) throw new Error('No acknowledgment');
    if (rows.has(row.OPERATION_KEY) || [...rows.values()].some(r => r.CALL_KEY === row.CALL_KEY)) return 'duplicate';
    rows.set(row.OPERATION_KEY, { ...row, ROWID: String(rows.size + 1) });
    if (state.lose) throw new Error('Lost acknowledgment');
    return 'success';
  };
  const open = () => createCatalystEffects(options, insert);
  const effects = open();
  const claim = async (stage, progress = true) => {
    const owner = await effects.claimCommand({ callKey, ...details, action: actions[stage], progress });
    return { ...details, owner };
  };
  return { effects, open, options, insert, state, rows, auditor, attempts, reads, claim,
    row: kind => [...rows.values()].find(row => row.KIND === kind) };
}

function journal(f, effects) {
  return createProgress({ effects, seal: createEffectRows(f.options.keySecret).digest, release: hex('f') });
}

test('only the private Job can observe the paired winner and save its encrypted acknowledgments', async () => {
  const f = fixture();
  const { writer, ...audit } = f.options;
  const worker = createCatalystEffects(f.options, f.insert, () => {});
  const progress = journal(f, worker);
  const callback = journal(f, f.open());
  const visit = progress.address(details.visitKey, hex('1'));
  const limited = [createAliasEffects(audit), createAliasEffects(f.options, f.insert),
    createAssignmentEffects({ ...f.options, callKey: visit }, f.insert)];
  for (const role of [...limited, f.effects]) {
    assert.equal(role.readTerminalCommand, undefined);
    assert.equal(journal(f, role).command, undefined);
  }
  for (const [action, stage] of [['answer', 'terminal_answer'], ['ai_assistant_start', 'terminal_start']]) {
    const poll = () => progress.command(details.visitKey, action);
    assert.equal(await poll(), null);
    const owner = await f.effects.claimCommand({ callKey, ...details, action, progress: true });
    const writes = f.attempts.length;
    const winner = await poll();
    assert.ok(Object.isFrozen(winner));
    assert.deepEqual(winner, { owner, binding: details.binding });
    assert.equal(await progress.command(hex('9'), action), null);
    assert.deepEqual(await poll(), winner);
    assert.equal(f.attempts.length, writes);
    await assert.rejects(callback.save(visit, stage, winner));
    await assert.rejects(progress.save(visit, stage, winner, { ...details, owner }));
    for (const role of limited) await assert.rejects(role.readProgress({ callKey: visit, stage }));
    await progress.save(visit, stage, winner);
    assert.deepEqual(await callback.load(visit, stage), winner);
    assert.equal(await callback.load(progress.address(details.visitKey, hex('2')), stage), null);
    assert.ok(![...f.rows.values()].find(row => row.KIND === 'call_progress' && row.CONTENT.includes(owner)));
    if (action === 'ai_assistant_start') {
      // Reading the reference never supplies this process's dispatch receipt.
      const record = { callKey, stage: 'started', command: { ...details, owner }, content: encrypt() };
      await assert.rejects(worker.recordProgress(record));
      await f.effects.recordProgress(record);
    }
  }
});

test('command polling tolerates only the original primary awaiting its matching reservation', async () => {
  const f = fixture();
  let active = true;
  const progress = journal(f, createCatalystEffects(f.options, f.insert, () => assert.ok(active)));
  const poll = () => progress.command(details.visitKey, 'answer');
  for (const action of ['gather', 'playback_start', 'unknown']) {
    await assert.rejects(progress.command(details.visitKey, action));
  }
  await assert.rejects(progress.command('other', 'answer'));
  assert.equal(f.reads.length, 0);
  const owner = await f.effects.claimCommand({ callKey, ...details, action: 'answer' });
  const companion = f.row('reservation');
  f.rows.delete(companion.OPERATION_KEY);
  assert.equal(await poll(), null);
  f.rows.set(companion.OPERATION_KEY, companion);
  assert.deepEqual(await poll(), { owner, binding: details.binding });
  for (const fault of [
    () => [], ([reserved]) => [reserved], ([, primary]) => [{ ...primary, ROWID: '99' }],
    ([reserved, primary]) => [reserved, { ...primary, ROWID: '99' }],
    ([reserved, primary]) => [reserved, { ...primary, OWNER: randomUUID() }],
    ([reserved, primary]) => [{ ...reserved, SEAL: hex('0') }, primary],
    ([, primary]) => [primary, primary], rows => { active = false; return rows; },
  ]) {
    f.state.batch = fault;
    await assert.rejects(poll());
  }
  active = true;
  delete f.state.batch;
  for (const flag of ['invalid', 'duplicate', 'offline']) {
    f.state[flag] = true;
    await assert.rejects(poll());
    f.state[flag] = false;
  }
  f.row('answer').BINDING = hex('0');
  await assert.rejects(poll());
  assert.deepEqual(f.attempts, ['answer', 'reservation']);
});

test('the dispatch check pins both rows and leaves the pending claim for the actual reply', async () => {
  for (const action of ['answer', 'ai_assistant_start']) {
    const f = fixture();
    const owner = await f.effects.claimCommand({ callKey, ...details, action, progress: true });
    const input = { action, callKey, ...details, owner };
    const verify = () => f.effects.requirePendingCommand(input);
    await assert.rejects(f.open().requirePendingCommand(input));
    for (const change of [{ action: 'gather' }, { visitKey: hex('9') }, { owner: randomUUID() },
      { binding: hex('f') }, { legRef: hex('0') }, { callKey: 'call_' + hex('1') }, { extra: true }]) {
      await assert.rejects(f.effects.requirePendingCommand({ ...input, ...change }));
    }
    for (const kind of [action, 'reservation']) {
      const row = f.row(kind);
      f.rows.delete(row.OPERATION_KEY);
      await assert.rejects(verify());
      f.rows.set(row.OPERATION_KEY, { ...row, ROWID: '90' });
      await assert.rejects(verify());
      f.rows.set(row.OPERATION_KEY, row);
    }
    assert.equal(await verify(), true);
    assert.equal(await verify(), true);
    assert.deepEqual(f.attempts, [action, 'reservation']);
    if (action === 'answer') {
      const answer = { visit: details.visitKey, identity: hex('1'), release: hex('2'), revision: hex('3'),
        eventId: hex('4'), eventDigest: hex('5'), binding: details.binding, owner,
        prepared: 1, initiatedAt: 2, commandAt: 2, acknowledgedAt: 3 };
      await f.effects.recordAnswer({ callKey, legRef: details.legRef, answer });
    } else {
      await f.effects.recordProgress({ callKey, stage: 'started', content: encrypt(), command: { ...details, owner } });
    }
    await assert.rejects(verify());
  }
});

test('a Stop or expiry during the paired read prevents release of the command', async t => {
  let clock = 1;
  t.mock.method(performance, 'now', () => clock);
  for (const fault of ['stop', 'expiry']) {
    const f = fixture();
    const input = { callKey, action: 'answer', ...details };
    const owner = await f.effects.claimCommand(input);
    f.state.batch = async rows => {
      if (fault === 'stop') await f.effects.stopCall(callKey);
      else clock += 60000;
      return rows;
    };
    await assert.rejects(f.effects.requirePendingCommand({ ...input, owner }));
  }
});

test('one lost readback of a worker command proof recovers only the original sealed row', async () => {
  for (const stage of ['terminal_answer', 'terminal_start', 'terminal_worker', 'terminal_pickup']) {
    const proof = ['terminal_answer', 'terminal_start'].includes(stage);
    for (const fault of ['transient', 'unknown', 'persistent', 'absent', 'damaged', 'duplicate', 'aborted']) {
      const f = fixture();
      const controller = new AbortController();
      const input = { stage, callKey, content: encrypt() };
      const worker = createCatalystEffects(f.options, async (...args) => {
        const original = await f.insert(...args);
        return fault === 'duplicate' ? 'duplicate' : original;
      }, () => {});
      let reads = 0;
      f.state.lose = fault === 'unknown';
      f.state.onStored = row => {
        reads++;
        if (fault === 'absent') return [];
        if (fault === 'damaged') return [{ ...row, SEAL: hex('0') }];
        if (fault === 'duplicate') return [row];
        if (fault === 'aborted') controller.abort();
        if (reads === 1 || fault === 'persistent') throw Error('Unavailable');
        return [row];
      };
      const write = worker.recordProgress(input, controller.signal);
      if (proof && ['transient', 'unknown'].includes(fault)) {
        assert.deepEqual(await write, { content: input.content, command: null });
      } else await assert.rejects(write);
      assert.equal(reads, proof && ['transient', 'unknown', 'persistent'].includes(fault) ? 2 : 1);
      assert.deepEqual(f.attempts, ['call_progress']);
    }
  }
});

test('a private assignment worker is pinned to one project, visit address and secret', async () => {
  const f = fixture();
  const options = { ...f.options, callKey };
  const { writer, ...readOnly } = f.options;
  const other = 'call_' + hex('b');
  const store = createAssignmentEffects(options, f.insert);
  assert.ok(Object.isFrozen(store));
  assert.deepEqual(Reflect.ownKeys(store), ['projectId', 'readProgress', 'recordProgress']);
  const bound = value => isAssignmentEffects(value, writer.projectId, callKey, options.keySecret);
  assert.ok(bound(store));
  for (const value of [{ ...store }, f.effects, createAliasEffects(readOnly), createAliasEffects(f.options, f.insert),
    new Proxy(store, {})]) assert.equal(bound(value), false);
  assert.equal(isAssignmentEffects(store, '102', callKey, options.keySecret), false);
  assert.equal(isAssignmentEffects(store, writer.projectId, other, options.keySecret), false);
  assert.equal(isAssignmentEffects(store, writer.projectId, callKey, hex('f')), false);
  for (const patch of [{ writer: undefined }, { writer: { ...writer, app: f.auditor } },
    { writer: { ...writer, projectId: '102' } }, { environment: 'production' }, { callKey: hex('a') },
    { writer: { ...writer, app: { config: { ...writer.app.config } } } }, { submit() {} }]) {
    assert.throws(() => createAssignmentEffects({ ...options, ...patch }, f.insert));
  }
  const input = { callKey, stage: 'prepared', content: encrypt() };
  for (const stage of ['mail_claim', 'blocked', 'playing', 'intake']) {
    await assert.rejects(store.readProgress({ callKey, stage }));
  }
  await assert.rejects(store.readProgress({ callKey: other, stage: 'assigned' }));
  await assert.rejects(store.recordProgress(input));
  for (const patch of [{ callKey: other }, { stage: 'assigned' }, { stage: 'mail_result' }, { command: null }]) {
    await assert.rejects(store.recordProgress({ ...input, ...patch }, undefined, async () => true));
  }
  assert.deepEqual([f.reads.length, f.attempts.length], [0, 0]);
});

test('assignment rechecks after the prior read and verifies a lost preparation acknowledgment independently', async () => {
  const f = fixture();
  const create = () => createAssignmentEffects({ ...f.options, callKey }, f.insert);
  const store = create();
  const prepared = { callKey, stage: 'prepared' };
  const assigned = { callKey, stage: 'assigned' };
  const input = { ...prepared, content: encrypt() };
  const controller = new AbortController();
  await assert.rejects(store.recordProgress(input, undefined, async () => false));
  await assert.rejects(store.recordProgress(input, controller.signal, async () => controller.abort()),
    { name: 'AbortError' });
  assert.equal(f.attempts.length, 0);
  f.state.lose = true;
  const priorReads = f.reads.length;
  const saved = await store.recordProgress(input, undefined, async () => {
    assert.equal(f.reads.length, priorReads + 1);
    assert.equal(f.attempts.length, 0);
  });
  assert.deepEqual(saved, { content: input.content, command: null });
  assert.equal(f.reads.length, priorReads + 2);
  assert.deepEqual(await create().readProgress(prepared), saved);
  assert.deepEqual(await create().recordProgress(input, undefined, assert.fail), saved);
  assert.deepEqual(f.attempts, ['call_progress']);
  assert.equal(await store.readProgress(assigned), null);
  const linked = await f.effects.recordProgress({ ...assigned, content: encrypt() });
  assert.deepEqual(await store.readProgress(assigned), linked);
  f.auditor.config = Object.freeze({ ...f.auditor.config });
  await assert.rejects(store.readProgress(prepared));
});

test('assignment expiration or writer drift during approval cannot schedule a delayed insert', async () => {
  const f = fixture();
  const store = createAssignmentEffects({ ...f.options, callKey, timeoutMs: 50 }, f.insert);
  const input = { callKey, stage: 'prepared', content: encrypt() };
  let finish;
  await assert.rejects(store.recordProgress(input, undefined,
    () => new Promise(resolve => { finish = resolve; })));
  finish(true);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(store.recordProgress(input, undefined, async () => {
    const { app } = f.options.writer;
    app.config = Object.freeze({ ...app.config });
  }));
  assert.deepEqual([f.reads.length, f.attempts.length], [2, 0]);
});

test('each observation is isolated by call and stage, including blind assignment and mail receipt stages', async () => {
  const f = fixture();
  for (const stage of ['prepared', 'assigned', 'playing', 'digit', 'created', 'ended', 'hangup', 'intake', 'blocked',
    'disconnect', 'mail_claim', 'mail_result', 'mail_inbox', 'mail_office']) {
    const input = { callKey, stage, content: encrypt(1) };
    const expected = { content: input.content, command: null };
    assert.equal(await f.effects.readProgress({ callKey, stage }), null);
    assert.deepEqual(await f.effects.recordProgress(input), expected);
    assert.deepEqual(await f.open().readProgress({ callKey, stage }), expected);
    assert.equal(await f.open().readProgress({ callKey: 'call_' + hex('f'), stage }), null);
  }
  assert.equal(f.rows.size, 14);
  assert.equal(new Set([...f.rows.values()].map(row => row.CALL_KEY)).size, 14);
});

test('a separate session stop survives a delayed block without reopening the write', async () => {
  const f = fixture();
  const input = { callKey, stage: 'blocked', content: encrypt(1) };
  await f.effects.recordProgress(input);
  const block = f.row('call_progress');
  f.rows.delete(block.OPERATION_KEY);
  await f.open().stopCall(callKey);
  const read = () => f.open().readProgress({ callKey, stage: 'blocked' });
  assert.deepEqual(await read(), { sessionStopped: true });
  assert.deepEqual(await f.open().recordProgress(input), { sessionStopped: true });
  f.rows.set(block.OPERATION_KEY, { ...block, ROWID: '2' });
  assert.deepEqual(await read(), { sessionStopped: true });
  assert.equal(await f.open().readProgress({ callKey: 'call_' + hex('f'), stage: 'blocked' }), null);
  for (const fault of [rows => [rows[0], rows[0]], rows => rows.map(row => ({ ...row, ROWID: '1' })),
    rows => rows.map(row => ({ ...row, SEAL: hex('a') }))]) {
    f.state.batch = fault;
    await assert.rejects(read());
  }
  assert.deepEqual(f.attempts, ['call_progress', 'call_stop']);
});

test('one fresh batch per group restores unordered observations and rechecks all command pairs', async () => {
  const f = fixture();
  const peer = f.open();
  const groups = {
    visit: ['prepared', 'assigned'],
    call: ['playback', 'playing', 'gather', 'digit', 'started', 'created', 'ended', 'hangup', 'intake'],
    mail: ['mail_claim', 'mail_result', 'mail_inbox', 'mail_office'],
  };
  for (const stage of ['blocked', 'disconnect']) {
    await f.effects.recordProgress({ callKey, stage, content: encrypt() });
  }
  for (const [group, stages] of Object.entries(groups)) {
    const read = () => peer.readProgressBatch({ callKey, group });
    const expected = Object.fromEntries(stages.map(stage => [stage, null]));
    const keys = [];
    for (const stage of stages) {
      assert.equal(await peer.readProgress({ callKey, stage }), null);
      keys.push(f.reads.at(-1));
    }
    const chunks = group === 'call' ? [keys.slice(0, 5), keys.slice(5)] : [keys];
    const before = f.reads.length;
    assert.deepEqual(await read(), expected);
    assert.deepEqual(f.reads.slice(before), chunks);
    for (const stage of stages) {
      const command = Object.hasOwn(actions, stage) ? await f.claim(stage) : null;
      expected[stage] = await f.effects.recordProgress({ callKey, stage, content: encrypt(), command });
      if (stage === stages[0]) assert.deepEqual(await read(), expected);
    }
    const writes = f.attempts.length;
    const start = f.reads.length;
    const result = await read();
    assert.deepEqual(result, expected);
    assert.deepEqual(f.reads.slice(start, start + chunks.length), chunks);
    assert.deepEqual(f.reads.slice(start).map(keys => keys.length), group === 'call' ? [5, 4, 2, 2, 2] : [stages.length]);
    assert.ok(Object.isFrozen(result) && Object.values(result).every(value =>
      Object.isFrozen(value) && (!value.command || Object.isFrozen(value.command))));
    assert.deepEqual(await peer.readProgressBatch({ callKey: 'call_' + hex('f'), group }),
      Object.fromEntries(stages.map(stage => [stage, null])));
    assert.equal(f.attempts.length, writes);
  }
});

test('call chunks run in parallel and a missing, misdirected or conflicting response holds all progress', async () => {
  const f = fixture();
  const read = () => f.effects.readProgressBatch({ callKey, group: 'call' });
  const playing = await f.effects.recordProgress({ callKey, stage: 'playing', content: encrypt() });
  const ended = await f.effects.recordProgress({ callKey, stage: 'ended', content: encrypt() });
  const [first, second] = f.rows.values();
  const writes = f.attempts.length;
  const gate = Promise.withResolvers();
  f.state.batch = (rows, keys) => {
    if (keys.length === 5) return gate.promise.then(() => rows);
    gate.resolve();
    return rows;
  };
  const result = await read();
  assert.deepEqual(result.playing, playing);
  assert.deepEqual(result.ended, ended);
  for (const fault of ['unavailable', 'invalid', 'wrong chunk', 'duplicate row', 'invalid seal']) {
    const before = f.reads.length;
    f.state.batch = (rows, keys) => {
      if (fault === 'wrong chunk') return keys.length === 5 ? [second] : [first];
      if (keys.length === 5) return rows;
      if (fault === 'unavailable') throw new Error('Unavailable');
      if (fault === 'invalid') return null;
      if (fault === 'duplicate row') return [{ ...second, ROWID: first.ROWID }];
      return [{ ...second, SEAL: hex('0') }];
    };
    await assert.rejects(read(), fault === 'unavailable' ? EffectPending : undefined, fault);
    assert.deepEqual(f.reads.slice(before).map(keys => keys.length), [5, 4]);
  }
  assert.equal(f.attempts.length, writes);
});

test('a batch rejects unknown groups and bad call keys before accessing the journal', async () => {
  const f = fixture();
  for (const group of [undefined, 'blocked', 'disconnect', 'constructor', 'CALL', ['call'], {}]) {
    await assert.rejects(f.effects.readProgressBatch({ callKey, group }));
  }
  for (const invalid of [undefined, [callKey], hex('a'), 'call_' + hex('A'), callKey + 'x']) {
    await assert.rejects(f.effects.readProgressBatch({ callKey: invalid, group: 'mail' }));
  }
  assert.equal(f.attempts.length + f.reads.length, 0);
});

test('one command pair must match both stored identities before progress can be recovered', async () => {
  const f = fixture();
  const command = await f.claim('started');
  const ref = { callKey, stage: 'started' };
  const saved = await f.effects.recordProgress({ ...ref, command, content: encrypt() });
  const peer = f.open();
  const read = () => peer.readProgress(ref);
  const writes = f.attempts.length;
  const other = f.row('call_progress');
  for (const fault of [
    () => [], rows => rows.slice(0, 1), rows => [rows[0], rows[0]], rows => [...rows, other],
    rows => [rows[0], other], rows => [other, rows[1]],
    ...['ROWID', 'OWNER', 'BINDING', 'SEAL', 'CONTENT', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY'].flatMap(field =>
      [0, 1].map(index => rows => {
        rows[index][field] = field === 'ROWID' ? rows[1 - index].ROWID : hex('0');
        return rows;
      })),
  ]) {
    const before = f.reads.length;
    f.state.batch = fault;
    await assert.rejects(read());
    assert.equal(f.reads.length - before, 2);
    assert.equal(f.reads.at(-1).length, 2);
  }
  f.state.batch = rows => rows.reverse();
  assert.deepEqual(await read(), saved);
  assert.equal(f.attempts.length, writes);
});

test('cancelling before a progress insert consumes no row and cancellation after dispatch still reads back', async () => {
  const f = fixture();
  const args = { callKey, stage: 'mail_inbox', content: encrypt() };
  const early = new AbortController();
  const late = new AbortController();
  const lookup = f.auditor.zcql();
  f.auditor.zcql = () => ({ executeZCQLQuery(sql) {
    early.abort();
    return lookup.executeZCQLQuery(sql);
  } });
  await assert.rejects(f.effects.recordProgress(args, early.signal), { name: 'AbortError' });
  await assert.rejects(f.effects.recordProgress(args, early.signal), { name: 'AbortError' });
  assert.equal(f.reads.length, 1);
  assert.equal(f.attempts.length, 0);
  const client = { config: f.auditor.config };
  const other = createCatalystEffects({ environment: 'development', table: TABLE, auditor: f.auditor,
    writer: { app: client, projectId: client.config.projectId }, keySecret: hex('e'), timeoutMs: 500 },
  async (_, row) => {
    f.rows.set(row.OPERATION_KEY, { ...row, ROWID: '1' });
    late.abort();
    throw new Error('lost reply');
  });
  assert.deepEqual(await other.recordProgress(args, late.signal), { content: args.content, command: null });
  assert.equal(f.reads.length, 3);
  assert.equal(f.rows.size, 1);
});

test('ambiguous, foreign or unreadable progress holds the entire batch without a fallback query', async () => {
  const f = fixture();
  const read = () => f.effects.readProgressBatch({ callKey, group: 'mail' });
  for (const stage of ['mail_claim', 'mail_result', 'blocked']) {
    await f.effects.recordProgress({ callKey, stage, content: encrypt() });
  }
  const foreign = [...f.rows.values()].at(-1);
  const writes = f.attempts.length;
  f.state.offline = true;
  await assert.rejects(read(), EffectPending);
  f.state.offline = false;
  for (const fault of [
    () => null, () => [null], rows => [rows[0], { ...rows[0], ROWID: '99' }],
    rows => [...rows, foreign], rows => [rows[0], { ...rows[1], ROWID: rows[0].ROWID }],
    rows => [...rows, ...rows, ...rows],
    ...[{ ROWID: 9 }, { ROWID: '01' }, { ROWID: '' }, { OPERATION_KEY: hex('f') }, { KIND: 'submission' },
      { CONTENT: '****' }, { CONTENT: null }, { SEAL: hex('f') }, { CALL_KEY: hex('e') }, { OWNER: 'other' }]
      .map(patch => rows => [rows[0], { ...rows[1], ...patch }]),
  ]) {
    const before = f.reads.length;
    f.state.batch = fault;
    await assert.rejects(read());
    assert.equal(f.reads.length - before, 1);
  }
  f.state.batch = rows => {
    f.auditor.config = Object.freeze({ projectId: '999', environment: 'Development' });
    return rows;
  };
  await assert.rejects(read());
  assert.equal(f.attempts.length, writes);
});

test('two independent ciphertexts for identical observations resolve to the single stored winner', async () => {
  const f = fixture();
  f.state.lose = true;
  const ref = { callKey, stage: 'disconnect' };
  const values = [encrypt(), encrypt()];
  const winners = await Promise.all(values.map(content => f.open().recordProgress({ ...ref, content })));
  assert.deepEqual(winners[0], winners[1]);
  assert.ok(values.includes(winners[0].content));
  assert.equal(f.rows.size, 1);
  assert.deepEqual(f.attempts, ['call_progress', 'call_progress']);
  assert.deepEqual(await f.open().recordProgress({ ...ref, content: encrypt() }), winners[0]);
  assert.equal(f.attempts.length, 2);
});

test('every command stage requires a live local winner and both physical command records on recovery', async () => {
  for (const stage of Object.keys(actions)) {
    const f = fixture();
    const command = await f.claim(stage);
    const ref = { callKey, stage };
    const input = { ...ref, command, content: encrypt(5672) };
    await assert.rejects(f.open().recordProgress(input));
    f.state.lose = true;
    const attempts = await Promise.allSettled([f.effects.recordProgress(input), f.effects.recordProgress(input)]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    assert.deepEqual(f.attempts, [actions[stage], 'reservation', 'call_progress']);
    assert.ok(Buffer.byteLength(f.row('call_progress').CONTENT) <= 8000);
    const reads = f.reads.length;
    const restored = await f.open().readProgress(ref);
    assert.equal(f.reads.length - reads, 2);
    assert.equal(f.reads.at(-1).length, 2);
    assert.deepEqual(restored, { content: input.content, command });
    assert.ok(Object.isFrozen(restored) && Object.isFrozen(restored.command));
    const peer = f.open();
    const batch = () => peer.readProgressBatch({ callKey, group: 'call' });
    assert.deepEqual((await batch())[stage], restored);
    for (const kind of [actions[stage], 'reservation']) {
      const row = f.row(kind);
      const original = { ...row };
      for (const field of ['ROWID', 'OWNER', 'SEAL', 'BINDING', 'LEG_KEY']) {
        row[field] = field === 'ROWID' ? '99' : hex('0');
        await assert.rejects(f.open().readProgress(ref));
        await assert.rejects(batch());
        Object.assign(row, original);
      }
      f.rows.delete(row.OPERATION_KEY);
      await assert.rejects(f.open().readProgress(ref));
      await assert.rejects(batch());
      f.rows.set(row.OPERATION_KEY, row);
    }
    // Recovery after a partial restore cannot recreate the dispatch right.
    for (const kind of [actions[stage], 'reservation']) f.rows.delete(f.row(kind).OPERATION_KEY);
    assert.equal(await f.open().claimCommand({ callKey, action: actions[stage], progress: true, ...details }), null);
    assert.equal(f.attempts.length, 3);
  }
});

test('absent opt-in, expiry, stop, tampering and unresolved inserts spend no second attempt', async t => {
  let clock = 1;
  t.mock.method(performance, 'now', () => clock);
  for (const fault of ['legacy', 'expiry', 'stop', 'owner', 'binding', 'legRef', 'visitKey', 'physical', 'lost']) {
    const f = fixture();
    const command = await f.claim('playback', fault !== 'legacy');
    const changed = { ...command };
    if (fault === 'expiry') clock += 60_000;
    if (fault === 'stop') await f.effects.stopCall(callKey);
    if (Object.hasOwn(command, fault)) changed[fault] = fault === 'owner' ? randomUUID() : hex('8');
    if (fault === 'physical') f.row('reservation').ROWID = '99';
    if (fault === 'lost') f.state.reject = true;
    const input = { callKey, stage: 'playback', content: encrypt(), command };
    await assert.rejects(f.effects.recordProgress({ ...input, command: changed }));
    if (fault !== 'owner') await assert.rejects(f.effects.recordProgress(input));
    assert.equal(f.attempts.filter(kind => kind === 'call_progress').length, Number(fault === 'lost'));
    assert.ok(!f.row('call_progress'));
  }
});

test('invalid ciphertext, command shape, stage or call never reaches the journal', async () => {
  const f = fixture();
  const content = encrypt(1);
  const input = { callKey, stage: 'playing', content };
  const command = { ...details, owner: randomUUID() };
  for (const patch of [
    { content: encrypt(0) }, { content: encrypt(5673) }, { content: content + '=' }, { content: ' '.repeat(39) },
    { content: Buffer.alloc(29) }, { stage: 'other' }, { callKey: hex('a') }, { command }, { stage: 'started' },
    { stage: 'started', command: { ...command, extra: true } },
    { stage: 'started', command: { owner: command.owner, ...command } },
  ]) await assert.rejects(f.effects.recordProgress({ ...input, ...patch }));
  await assert.rejects(f.effects.readProgress({ callKey, stage: 'other' }));
  assert.equal(f.attempts.length + f.reads.length, 0);
});

test('only a completed empty lookup is absence, including for encrypted or inaccessible cells', async () => {
  const f = fixture();
  const ref = { callKey, stage: 'intake' };
  f.state.offline = true;
  await assert.rejects(f.effects.readProgress(ref), EffectPending);
  f.state.offline = false;
  f.state.invalid = true;
  await assert.rejects(f.effects.readProgress(ref));
  f.state.invalid = false;
  await f.effects.recordProgress({ ...ref, content: encrypt() });
  f.state.duplicate = true;
  await assert.rejects(f.effects.readProgress(ref));
  f.state.duplicate = false;
  const row = f.row('call_progress');
  for (const patch of [{ CONTENT: '****' }, { CONTENT: null }, { SEAL: hex('0') }, { KIND: 'answer' },
    { ROWID: '' }, { CALL_KEY: hex('0') }, { OPERATION_KEY: hex('0') }]) {
    f.rows.set(row.OPERATION_KEY, { ...row, ...patch });
    await assert.rejects(f.effects.readProgress(ref));
  }
  f.rows.set(row.OPERATION_KEY, row);
  f.auditor.config = Object.freeze({ projectId: '999', environment: 'Development' });
  await assert.rejects(f.effects.readProgress(ref));
  assert.equal(f.attempts.length, 1);
});

test('recovery by call alone verifies the original leg and its immutable command pair', async () => {
  const f = fixture();
  const owner = await f.effects.claimCommand({ callKey, action: 'answer', ...details });
  const answer = { visit: details.visitKey, identity: hex('1'), release: hex('2'), revision: hex('3'),
    eventId: hex('4'), eventDigest: hex('5'), binding: details.binding, owner,
    prepared: 1, initiatedAt: 2, commandAt: 2, acknowledgedAt: 3 };
  await f.effects.recordAnswer({ callKey, legRef: details.legRef, answer });
  assert.deepEqual(await f.open().readAnsweredCall(callKey), { legRef: details.legRef, answer });
  await assert.rejects(f.open().readAnswer({ callKey, legRef: hex('9') }));
  f.row('reservation').ROWID = '123';
  await assert.rejects(f.open().readAnsweredCall(callKey));
});
