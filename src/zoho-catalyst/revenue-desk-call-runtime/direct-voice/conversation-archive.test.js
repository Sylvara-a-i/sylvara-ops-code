'use strict';

const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { randomBytes, createSecretKey } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const test = require('node:test');
const { fixture, NOW, disputed } = require('./test-fixture');
const { split } = require('./split-fixture');
const { tabletForCall } = require('../sales-demo/direct-operator-fixture');
const { directVisit, deliveryVisit } = require('./visit');
const { createJournal } = require('./journal');
const { createCapture } = require('./conversation-capture');
const { directNoticeVersion } = require('../scripts/review-direct-media');

const hex = () => randomBytes(32).toString('hex');
const input = 'session.input_transcript.delta';
const output = 'session.output_transcript.delta';

const ticking = new WeakSet();
function setup(handset = false) {
  const noticeVersion = directNoticeVersion({ noticeSha256: hex(), alternativeSha256: hex() });
  const conversation = { purpose: 'fictional_qa', noticeVersion, archiveRef: hex(), reviewerRef: hex(),
    deleteAt: NOW + 86400000 };
  const f = fixture('a', undefined, { mode: 'qualification', conversation, handset });
  const { state, options } = f;
  Object.assign(state.grant, { conversation, transcriptionApproved: true, deletionVerified: true });
  const rows = new Map();
  state.attempts = 0;
  const archive = Object.freeze({ archiveRef: conversation.archiveRef, key: createSecretKey(randomBytes(32)),
    async insertOnce(row, signal) {
      signal.throwIfAborted();
      state.attempts++;
      if (rows.has(row.reviewKey)) return 'duplicate';
      if (state.beforeInsert) await state.beforeInsert();
      rows.set(row.reviewKey, structuredClone(row));
      if (state.lostInsert) throw new Error('private write uncertain');
      return 'inserted';
    },
    inspect(key) {
      const result = rows.get(key);
      return state.inspect ? state.inspect(result) : result ? [structuredClone(result)] : [];
    },
  });
  options.archive = archive;
  const s = split(f);
  const { keySecret, selector } = options;
  const journal = createJournal({ keySecret, release: s.settings.release, effects: f.db.open() });
  const permit = journal.seal('permit', selector.projectId, selector.operator, selector.revision);
  async function read(stage) {
    const call = await journal.read('visit', permit);
    return journal.read(stage, call.callKey);
  }
  async function connect(t, beforeScreen = false) {
    if (!ticking.has(t)) {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      ticking.add(t);
    }
    await s.dial();
    const worker = s.render();
    t.after(() => worker.shutdown());
    assert.equal((await s.incoming(worker)).status, 204);
    if (beforeScreen) {
      state.at += 1000;
      assert.equal(await f.send('session.started', { session: state.snapshot }), 'ready');
      await phrase(input, 'No');
      await s.carrier('leg', { SequenceNumber: '1' });
      await s.carrier('screen', { SipCallId: 'leg@example.invalid' });
    } else await s.screen();
    t.mock.timers.tick(1000);
    await turn();
    assert.ok(s.actions.some(row => row.action === 'observe'));
    return worker;
  }
  const reviews = () => s.actions.filter(row => row.action === 'review');
  const phrase = (type, delta, change) => f.send(type, { delta, start_ms: 1500, end_ms: 1700, ...change });
  async function exchange() {
    await f.send('session.input_audio.append', { audio: 'discarded' });
    await phrase(input, 'The sink', { event_id: 'part', start_ms: 1100 });
    await phrase(input, 'The sink', { event_id: 'part', start_ms: 1100 });
    await phrase(input, ' is leaking.');
    await phrase(output, 'Is the water off?');
    await phrase(input, 'test@example.invalid');
  }
  return { ...s, conversation, archive, rows, read, connect, reviews, phrase, exchange };
}

test('a distinct, bounded and approved privacy decision is part of the qualification release', () => {
  const { f, conversation, settings } = setup();
  const { options } = f;
  const { carrier } = options;
  const select = changes => directVisit({ ...options, carrier: { ...carrier, conversation: { ...conversation, ...changes } } });
  assert.equal(deliveryVisit(f.delivery).release, settings.release);
  assert.equal(settings.policy.captureTranscript, true);
  assert.equal(settings.policy.reviewerRef, undefined);
  for (const change of [{ reviewerRef: hex() }, { archiveRef: hex() }, { deleteAt: NOW + 86500000 }]) {
    assert.notEqual(select(change).release, settings.release);
  }
  for (const change of [{ purpose: 'training' }, { raw: true }, { deleteAt: settings.expiresAt },
    { deleteAt: NOW + 7 * 86400000 }, { archiveRef: conversation.reviewerRef }, { noticeVersion: 'old' }]) {
    assert.throws(() => select(change));
  }
  assert.throws(() => directVisit({ ...options, mode: 'alias' }));
  assert.throws(() => f.voice());
});

test('a stale notice, disabled review or unverified deletion prevents admission before playback', async () => {
  for (const change of [{ transcriptionApproved: false }, { deletionVerified: false }, { recordingDisabled: false },
    { conversation: null }, { conversation: setup().conversation }]) {
    const { state, carrier } = setup();
    Object.assign(state.grant, change);
    assert.doesNotMatch(await carrier('inbound'), /Play|Dial/);
    assert.equal(state.requests.length, 0);
  }
});

test('the split host needs the same text policy and restricted archive before accepting', async () => {
  for (const fault of ['archive', 'policy', 'missing']) {
    const { f, dial, render, settings, state, incoming } = setup();
    const { captureTranscript, ...withoutText } = settings.policy;
    if (fault === 'archive') f.options.archive = Object.freeze({ ...f.options.archive, archiveRef: hex() });
    if (fault === 'missing') delete f.options.archive;
    await dial();
    await incoming(render(fault === 'policy' ? { policy: withoutText } : {}));
    assert.equal(state.requests.length, 0);
  }
});

test('only screened, consented text reaches the independent archive after verified terminal usage', async t => {
  const { f, connect, exchange, state, rows, reviews, read, run, actions } = setup();
  await connect(t);
  const session = state.requests[0].body.session;
  assert.equal(session.store, false);
  assert.equal(session.delegation.responses.include_input_audio, false);
  assert.equal(Object.hasOwn(session, 'captureTranscript'), false);
  await exchange();
  assert.equal(reviews().length, 0);
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  assert.equal(reviews().length, 1);
  const [{ payload }] = reviews();
  assert.equal(payload.review.status, 'review_required');
  const { rows: text } = payload.review;
  assert.equal(text.length, 3);
  assert.ok(text[0].text === 'The sink is leaking.' && text[0].startMs === 1100 && text[0].endMs === 1700);
  assert.ok(text[1].speaker === 'assistant' && text[2].text === '[details withheld]');
  assert.doesNotMatch(JSON.stringify(actions), /test@example|discarded/);
  assert.equal(rows.size, 1);
  const receipt = await read('review');
  const record = rows.get(receipt.reviewKey);
  assert.equal(receipt.status, 'review_required');
  assert.equal(record.digest, receipt.digest);
  assert.equal(record.deleteAt, receipt.deleteAt);
  assert.ok(!/sink|leaking|example|withheld|assistant/.test(JSON.stringify([record, receipt, await read('terminal')])));
  assert.equal(await run('review', payload), 'held');
  assert.equal(state.attempts, 1);
  assert.equal(state.messages.length, 0);
});

test('only the linked, screened host can signal the operator to begin the private check', async t => {
  const s = setup(true);
  const { open } = tabletForCall(s.f);
  const begin = /Voice check passed\. Start your fictional request\./;
  const waiting = /Wait for the voice check/;
  await s.connect(t);
  const first = await open('/request');
  assert.match(first.html, waiting);
  assert.match(first.html, />Check voice status<\/a>/);
  assert.doesNotMatch(first.html, />Check for request<\/a>/);
  assert.doesNotMatch(first.html, begin);
  assert.ok(first.refresh && first.display && first.stop);
  assert.equal(await s.read('speech_ready'), null);
  // The next ordinary monitor request confirms that the socket host
  // received the screening result before any conversation content.
  t.mock.timers.tick(1000);
  await turn();
  const ready = await open(first.refresh);
  assert.match(ready.html, begin);
  assert.doesNotMatch(ready.html, waiting);
  assert.match(ready.html, />Check for request<\/a>/);
  assert.doesNotMatch(ready.html, /Check voice status/);
  assert.doesNotMatch((await open(first.display)).html, /Voice check|Check voice status|fictional request|Do not redial/i);
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(s.actions.filter(row => row.payload.screenSeen).length, 1);
  assert.equal(s.f.count('request'), 0);
  s.state.at = NOW + 15000;
  assert.equal(await s.f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  assert.doesNotMatch((await open(first.refresh)).html, begin);
  s.state.grant.transcriptionApproved = false;
  assert.match((await open(first.refresh)).html, /Request verification on hold/);
  assert.equal(s.state.messages.length, 0);
});

test('a screen echo during a tablet refresh preserves Wait until the next explicit read', async t => {
  const s = setup(true);
  const { f, state } = s;
  const { readResult } = require('./visit-context').createVisitDisplay(tabletForCall(f).target);
  await s.connect(t);
  const read = () => readResult(f.scope, f.link);
  const wait = await read();
  assert.equal(wait.phonePrompt, 'wait');
  t.mock.timers.tick(1000);
  await turn();
  assert.equal((await read()).phonePrompt, 'ready');
  const valid = original => readResult.recheck(AbortSignal.timeout(4000), original);
  assert.equal(await valid(wait), true);
  assert.equal(wait.phonePrompt, 'wait');
  assert.equal(await valid({ ...wait, linkedUntil: wait.linkedUntil - 1 }), false);
  assert.equal(await valid({ ...wait, revision: hex() }), false);
  const ready = await read();
  state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  assert.equal(await valid(ready), false);
  assert.equal(await valid(wait), false);
});

test('a screened assistant greeting can precede the cue but a caller turn cannot', async t => {
  for (const type of [output, input]) {
    const s = setup(true);
    await s.connect(t);
    await s.phrase(type, 'Hello');
    t.mock.timers.tick(1000);
    await turn();
    assert.equal(Boolean(await s.read('speech_ready')), type === output);
    assert.equal(s.f.count('request'), 0);
    assert.equal(s.state.messages.length, 0);
  }
});

test('no operator signal after a premature caption or on an ordinary text review', async t => {
  for (const handset of [true, false]) {
    const s = setup(handset);
    await s.connect(t, handset);
    t.mock.timers.tick(1000);
    await turn();
    assert.equal(await s.read('speech_ready'), null);
    assert.equal(s.actions.filter(row => row.payload.screenSeen).length, 0);
  }
});

test('the phone witness and text review share a visit without sharing the answer or using captions as consent', async t => {
  const s = setup(true);
  const { f, state, connect, exchange, read, rows, reviews } = s;
  await connect(t);
  const model = state.requests[0].body.session;
  assert.equal(model.store, false);
  assert.equal(Object.hasOwn(model, 'handsetCheck'), false);
  for (const ref of Object.values(f.options.carrier.handset)) assert.equal(JSON.stringify(model).includes(ref), false);
  await exchange();
  state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at = NOW + 19000;
  assert.equal(await f.tool(2, false, { callback_confirmed: false }), 'received');
  assert.equal(await read('handset'), null);
  state.at = NOW + 21000;
  assert.equal(await f.send('transport.dtmf.received', { event: '2' }), 'acknowledged');
  state.at = NOW + 22000;
  assert.equal(await f.tool(3, true), 'received');
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  await s.finishCarrier();
  assert.equal(await s.authority().settle(), 'stored');
  assert.equal(rows.size, 1);
  assert.equal((await read('review')).status, 'review_required');
  assert.equal(f.count('request'), 1);
  assert.doesNotMatch(JSON.stringify(reviews()), /handset|callbackNumber|confirmedAt|admissionKey/);
  assert.equal(state.messages.length, 0);
});

test('a single normal close does not imply a complete or safe exchange', async t => {
  for (const mode of ['no-caller', 'malformed', 'replay-conflict', 'reused-control', 'too-late', 'sensitive', 'refusal']) {
    const { state, f, connect, phrase, rows, read, reviews } = setup();
    await connect(t);
    await phrase(output, 'Is the water off?', { event_id: 'first' });
    if (mode === 'malformed') await phrase(input, 'Yes', { end_ms: null });
    if (mode === 'replay-conflict') await phrase(input, 'Yes', { event_id: 'first' });
    if (mode === 'reused-control') await phrase(input, 'Yes', { event_id: 'e_1' });
    if (mode === 'too-late') await phrase(input, 'No', { end_ms: 21001 });
    if (mode === 'sensitive') await phrase(input, 'access code');
    if (mode === 'refusal') await phrase(input, 'Do not transcribe');
    state.at = NOW + 32000;
    assert.equal(await f.close(), 'closed');
    const status = ['refusal', 'sensitive'].includes(mode) ? 'withheld' : 'incomplete';
    assert.deepEqual(reviews()[0]?.payload.review, { status });
    const owner = await read('review_owner');
    assert.deepEqual(Object.keys(owner).sort(), ['reviewKey', 'status']);
    assert.equal(owner.status, status);
    assert.ok(same(await read('review'), owner));
    assert.equal(rows.size, 0);
    assert.equal((await read('terminal')).supplierSeconds, 20);
  }
});

test('withdrawal, early media, socket loss and incomplete closure never archive text', async t => {
  for (const mode of ['withdraw', 'stop', 'disconnect', 'unverified', 'early', 'unscreened', 'revoked', 'before-write', 'expired']) {
    const { state, f, dial, render, incoming, screen, connect, exchange, rows, reviews, phrase } = setup();
    let worker;
    if (mode === 'early') {
      await dial();
      worker = render();
      t.after(() => worker.shutdown());
      await incoming(worker);
      await phrase(input, 'No');
      await screen();
    } else worker = await connect(t, mode === 'unscreened');
    await exchange();
    if (mode === 'withdraw') assert.equal(await f.tool(1, false, {}, 'withdraw_consent'), 'hold');
    if (mode === 'stop') await worker.stop();
    if (mode === 'disconnect') await state.socket.disconnect();
    if (mode === 'revoked') state.grant.transcriptionApproved = false;
    if (mode === 'before-write') state.beforeControl = action => {
      if (action === 'review') state.grant.transcriptionApproved = false;
    };
    state.at = NOW + (mode === 'expired' ? 120000 : 32000);
    await f.close(mode === 'unverified' ? { reason: 'connection_lost' } : {});
    assert.equal(rows.size + state.attempts, 0);
    if (['early', 'unscreened'].includes(mode)) assert.deepEqual(reviews()[0]?.payload.review, { status: 'incomplete' });
    else if (mode !== 'before-write') assert.equal(reviews().length, 0);
  }
});

test('only an authorized owner and a second safe projection may spend a review key', async t => {
  const s = setup();
  const { state, f, connect, exchange, read, run, actions } = s;
  await connect(t);
  await exchange();
  state.lostAction = 'reviewReady';
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  assert.equal(s.reviews().length, 0);
  const { payload } = actions.find(entry => entry.action === 'reviewReady');
  const rows = [{ speaker: 'caller', text: 'No', startMs: 1, endMs: 3 },
    { speaker: 'assistant', text: 'Is the water off?', startMs: 3, endMs: 6 }];
  const send = (change, input = rows) => run('review', { ...payload, review: { status: 'review_required', rows: input }, ...change });
  for (const change of [{ instance: hex() }, { eventId: 'other' }, { sessionId: 'live_other' }, { id: hex() }]) {
    assert.equal(await send(change), 'held');
  }
  for (const change of [{ speaker: 'assistant' }, { text: 'test@example.invalid' }, { endMs: 0 },
    { startMs: null }, { startMs: -1 }, { audio: '' }, { text: 'access code' }]) {
    assert.equal(await send({}, [{ ...rows[0], ...change }, rows[1]]), 'held');
  }
  assert.equal(state.attempts, 0);
  assert.equal(await read('review_owner'), null);
});

test('a lost archive write or ambiguous readback cannot lose a corrected request or send Mail', async t => {
  for (const mode of ['write', 'duplicate', 'drift', 'missing', 'revoked']) {
    const s = setup();
    const { state, f, connect, exchange, reviews, read, run, authority } = s;
    await connect(t);
    await exchange();
    state.at = NOW + 15000;
    assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
    state.at = NOW + 22000;
    assert.equal(await f.tool(2, true), 'received');
    state.at = NOW + 32000;
    state.lostInsert = mode === 'write';
    let reservation;
    state.beforeInsert = async () => { reservation = await read('review_owner'); };
    state.inspect = row => {
      if (mode === 'revoked') state.grant.transcriptionApproved = false;
      if (mode === 'missing') return [];
      if (mode === 'drift') return [{ ...row, deleteAt: row.deleteAt + 1 }];
      return mode === 'duplicate' ? [row, row] : [row];
    };
    assert.equal(await f.close(), 'closed');
    assert.equal((await read('terminal')).verified, true);
    assert.equal((await read('final')).revision, 2);
    assert.equal(await read('review'), null);
    assert.deepEqual(Object.keys(reservation).sort(), ['deleteAt', 'digest', 'reviewKey', 'status']);
    assert.equal(reservation.status, 'review_required');
    const stored = s.rows.get(reservation.reviewKey);
    assert.ok(stored && stored.reviewKey === reservation.reviewKey && stored.digest === reservation.digest);
    assert.ok(stored.deleteAt === reservation.deleteAt && reservation.deleteAt === s.conversation.deleteAt);
    assert.equal(await run('review', reviews()[0].payload), 'held');
    assert.ok(same(await read('review_owner'), reservation));
    assert.equal(await read('review'), null);
    assert.equal(state.attempts, 1);
    if (mode === 'revoked') continue;
    await s.finishCarrier();
    assert.equal(await authority().settle(), 'stored');
    assert.equal(await authority().settle(), 'reconciled');
    assert.equal(f.count('request'), 1);
    assert.equal(state.messages.length, 0);
  }
});

test('repeat words survive, but fragment and row limits suppress the whole exchange', () => {
  const controls = new Map();
  for (const mode of ['repeat', 'frames', 'rows', 'bytes']) {
    const c = createCapture();
    const add = (i, delta, type = input) => c.append({ type, delta, event_id: 'x' + i, start_ms: 5, end_ms: 30 }, controls);
    add(0, 'Water ');
    add(1, 'water');
    add(2, 'Yes', output);
    if (mode === 'frames') for (let i = 3; i < 4097; i++) add(i, ' ');
    if (mode === 'rows') for (let i = 3; i < 258; i++) add(i, 'No', i % 2 ? input : output);
    if (mode === 'bytes') add(3, 'a'.repeat(24000));
    const result = c.finish(1);
    if (mode === 'repeat') assert.ok(result.rows[0].text === 'Water water');
    else assert.deepEqual(result, { status: 'incomplete' });
    assert.deepEqual(c.finish(1), { status: 'incomplete' });
  }
});

test('only the original reviewer can open the confirmed copy before its deadline and after fresh consent checks', async t => {
  const { readDirectConversation } = require('../scripts/review-direct-conversation');
  const { connect, exchange, f, state, read, rows, archive, conversation } = setup();
  await connect(t);
  await exchange();
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  const { reviewKey, deleteAt, digest } = await read('review');
  const { archiveRef, reviewerRef } = conversation;
  const target = { archiveRef, reviewerRef, reviewKey, deleteAt, digest, supplierSeconds: 20 };
  let allowed = true, checks = 0, reads = 0;
  const binding = {
    target, key: archive.key, now: () => state.at, timeoutMs: 1000,
    read(key) { reads++; return archive.inspect(key); },
    authorize() {
      checks++;
      return [{ observedAt: state.at, target, purpose: 'fictional_qa', status: 'review_authorized',
        receiptConfirmed: true, consentCurrent: allowed }];
    },
  };
  const open = (patch, signal = new AbortController().signal) =>
    readDirectConversation({ ...binding, ...patch }, signal);
  const view = await open();
  assert.equal(checks, 2);
  assert.equal(reads, 1);
  assert.ok(Object.isFrozen(view) && Object.isFrozen(view.rows) && Object.isFrozen(view.rows[0]));
  assert.ok(view.rows[0].text === 'The sink is leaking.' && view.rows[2].text === '[details withheld]');
  for (const change of [{ reviewerRef: hex() }, { archiveRef: hex() }, { reviewKey: hex() }, { deleteAt: deleteAt + 1 },
    { digest: hex() }]) {
    assert.ok(await open({ target: { ...target, ...change } }) === null);
  }
  assert.equal(reads, 1);
  assert.ok(await open({ key: createSecretKey(randomBytes(32)) }) === null);
  const original = rows.get(reviewKey);
  for (const change of [{ digest: hex() }, { extra: 1 }, { content: original.content.slice(1) },
    { reviewKey: hex() }, { deleteAt: deleteAt + 1 }]) {
    assert.ok(await open({ read: () => [{ ...original, ...change }] }) === null);
  }
  assert.ok(await open({ read: () => [original, original] }) === null);
  assert.ok(await open({ read: () => { throw new Error('private'); } }) === null);
  assert.ok(await open({ read: () => { allowed = false; return [original]; } }) === null);
  allowed = true;
  assert.ok(await open({ read: () => { state.at = deleteAt; return [original]; } }) === null);
  const before = reads;
  assert.ok(await open() === null);
  assert.equal(reads, before);
});

test('a private review timeout cannot extend shutdown or revoke a verified close', async t => {
  const s = setup();
  const { state, f, actions, connect, exchange, read } = s;
  const worker = await connect(t);
  await exchange();
  state.at = NOW + 32000;
  await s.finishCarrier();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  state.beforeControl = action => {
    if (action === 'review') {
      started.resolve();
      return release.promise;
    }
  };
  const closing = f.close();
  try {
    await started.promise;
    assert.equal(await worker.shutdown(), 'reconciliation_pending');
    assert.equal(actions.some(row => row.action === 'stop'), false);
    assert.equal((await read('terminal')).verified, true);
  } finally { release.resolve(); }
  assert.equal(await closing, 'closed');
});
