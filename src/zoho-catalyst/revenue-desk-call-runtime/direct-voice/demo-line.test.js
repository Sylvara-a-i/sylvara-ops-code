'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { createDemoLine, createVisitControl, isVisitOwner } = require('./index');
const { createOperatorClient } = require('./operator-link');
const { createLiveLine } = require('./live-host');
const { fixture, pendingAssignment, sharedJournal, NOW, disputed, finalNumber } = require('./test-fixture');
const { hash } = require('../sales-demo/visit-journal');
const { signingMaterial } = require('./wire-fixture');
const { split } = require('./split-fixture');

function consecutive(withOperator = false) {
  const material = signingMaterial();
  const mounted = {};
  const entries = new Map();
  const a = fixture('a', undefined, { material, prepared: false });
  const rows = [a.start];
  const close = { ROWID: '3', EVENT_KIND: 'visit', OPERATION_KEY: a.start.REVISION_KEY,
    CONTENT: JSON.stringify({ operator: a.scope.operator, at: NOW + 32005, visit: null }) };
  close.REVISION_KEY = hash(JSON.stringify(['visit', close.OPERATION_KEY, close.CONTENT]));
  function entry(f) {
    f.options.reader.zcql = sharedJournal(rows);
    f.state.afterWrite = () => {
      const row = { ...f.state.assigned, ROWID: String(rows.length + 1) };
      assert.ok(!rows.some(r => row.OPERATION_KEY === r.OPERATION_KEY || row.REVISION_KEY === r.REVISION_KEY));
      rows.push(row);
    };
    const worker = split(f, mounted);
    const pending = pendingAssignment(f);
    entries.set(pending.options.writer, pending.offline);
    const voice = worker.authority();
    const entry = { assignment: pending.options, voice };
    if (withOperator) entry.operatorLink = { url: 'https://authority.example.invalid/operator',
      credential: randomBytes(32).toString('hex'), timeoutMs: 4000 };
    return { ...worker, pending, entry, live: worker.render() };
  }
  const first = entry(a);
  const makeNext = (laterVisit = 40000, changes = {}) => entry(fixture('b', a.db,
    { material, prepared: false, laterVisit, previous: close.REVISION_KEY, ...changes }));
  const second = makeNext();
  const open = (initial = first.entry) => createDemoLine({ enabled: true, initial },
    { offline: true, insertAssignment: (target, ...args) => entries.get(target.app).insertAssignment(target, ...args) });
  const line = mounted.line = open();
  const live = createLiveLine({ enabled: true, initial: first.live });
  const signal = () => AbortSignal.timeout(4000);
  function remote(worker, handle = request => mounted.line.operatorHandle(request)) {
    const { url, credential, timeoutMs } = worker.entry.operatorLink;
    const { release, now } = worker.settings;
    const selector = Object.freeze({ ...worker.entry.assignment.selector });
    const target = Object.freeze({ selector, url, release, credential });
    return createOperatorClient({ enabled: true, now, timeoutMs, resolve: () => target },
      { offline: true, async fetchImpl(address, init) {
        const response = await handle(new Request(address, init));
        return Object.defineProperty(response, 'url', { value: address });
      } });
  }
  const owner = worker => withOperator ? remote(worker) : line.owner;
  const link = worker => owner(worker).assign(worker.entry.assignment.selector, signal());
  const stop = worker => {
    if (worker === first && !rows.includes(close)) rows.push(close, second.f.start);
    return owner(worker).stop(worker.entry.assignment.selector, signal());
  };
  const replace = (worker = second, host = line) => host.advance(first.entry.voice, worker.entry, signal());
  const update = (worker = second.live) => live.advance(first.live, worker, signal());
  // Both independently hosted processes reload from the same approved
  // choices, without copying a session or an in-memory authorization.
  async function reload() {
    const prior = first.authority();
    const oldLive = first.render();
    const cold = open({ ...first.entry, voice: prior });
    const next = second.authority();
    assert.equal(await cold.advance(prior, { ...second.entry, voice: next }, signal()), 'selected');
    mounted.line = cold;
    const live = createLiveLine({ enabled: true, initial: oldLive });
    assert.equal(await live.advance(oldLive, second.render(), signal()), 'selected');
    return live;
  }
  return { first, second, signal, makeNext, open, line, live, link, stop, replace, update, reload, remote };
}

async function demonstration(worker, live, late, callerFirst = false) {
  const { f, state, dial, carrier, incoming, screen, authority } = worker;
  await dial();
  if (late) {
    // A real signature and the same fixed URLs are insufficient to switch
    // the new assignment back to the earlier customer or consume its call.
    await late.incoming(live);
    await late.carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
    await late.carrier('leg', { CallStatus: 'failed', SequenceNumber: '2' });
    assert.equal(state.requests.length, 0);
    assert.equal(await late.run('stop', late.actions.find(row => row.action === 'attach').payload), 'held');
  }
  assert.equal((await incoming(live)).status, 204);
  await screen();
  state.at += 3000;
  assert.equal(await f.tool(1, false, { callback_number: late ? finalNumber : disputed,
    callback_confirmed: false }), 'received');
  state.at += 7000;
  if (late) state.confirmed.callbackNumber = disputed;
  assert.equal(await f.tool(2, true, late ? { callback_number: disputed, service: 'Water heaters',
    service_address: '22 Example Street 00012', zip: '00012', issue: 'No hot water' } : {}), 'received');
  state.at += 10000;
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  assert.equal(await f.close(), 'closed');
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  state.child = { ...state.completed, duration: '20' };
  if (!callerFirst) await bridgeResult(worker, true);
  await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await authority().settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  assert.equal(state.requests.length, 1);
  assert.equal(state.messages.length, 1);
  return f.read();
}

function bridgeResult({ f, carrier }, bridged) {
  const child = new URLSearchParams(f.twilio('leg').rawBody.toString()).get('CallSid');
  const sip = JSON.parse(f.incoming().rawBody).data.sip_headers.find(h => h.name === 'Call-ID').value;
  return carrier('exit', { DialCallStatus: 'completed', DialCallSid: child, DialSipCallId: sip, DialBridged: String(bridged) });
}

test('a signed bridge denial vetoes reuse even after a completed caller-first request and operator Stop', async () => {
  for (const denial of ['none', 'before', 'after']) {
    const { first, second, live, link, stop, replace, open } = consecutive();
    assert.equal(await link(first), 'prepared');
    assert.equal((await demonstration(first, live, null, true)).request.callbackNumber, finalNumber);
    if (denial === 'before') await bridgeResult(first, false);
    assert.equal(await stop(first), 'restoration_pending');
    if (denial === 'after') await bridgeResult(first, false);
    const expected = denial === 'none' ? 'selected' : 'held';
    assert.equal(await replace(), expected, denial);
    assert.equal(await replace(second, open()), expected, denial + ' after restart');
    assert.equal(first.state.messages.length, 1);
    assert.equal(second.pending.inserts.length, 0);
  }
});

test('one demo number and project serve two exact signed visits without inheriting a session, receipt or Stop', async () => {
  const { first, second, line, live, signal, link, replace, update, stop, reload } = consecutive();
  assert.equal(createDemoLine(), undefined);
  assert.equal(createLiveLine(), undefined);
  assert.equal(isVisitOwner(line.owner), true);
  assert.equal(Object.hasOwn(line, 'operatorHandle'), false);
  assert.equal(await link(first), 'prepared');
  assert.equal(await replace(), 'held');
  assert.equal(await update(), 'held');
  assert.equal((await demonstration(first, live)).request.callbackNumber, finalNumber);
  assert.equal(await replace(), 'held');
  assert.equal(await stop(first), 'restoration_pending');
  assert.equal(await replace(), 'selected');
  assert.equal(await update(), 'held');
  assert.equal(await link(second), 'prepared');
  assert.equal(await update(first.render()), 'held');
  assert.equal(await update(second.render({ project: 'proj_other' })), 'held');
  assert.equal(await update(), 'selected');
  assert.equal(await replace(), 'held');
  assert.equal(await stop(first), 'stop_unconfirmed');
  assert.equal(await live.advance(first.live, second.live, signal()), 'held');
  assert.equal(await first.run('handoff', {}), 'held');
  const restarted = await reload();
  assert.match(await first.carrier('inbound'), /<Hangup/);
  const result = await demonstration(second, restarted, first);
  assert.equal(second.pending.inserts.length, 1);
  assert.equal(result.request.callbackNumber, disputed);
  assert.equal(result.request.issue, 'No hot water');
  assert.equal(await first.f.read(), null);
  assert.equal(await first.f.dispatch(), 'held');
  await first.f.receive();
  assert.equal((await second.f.read()).delivery.sylvaraObservedAt, undefined);
  await second.f.receive();
  assert.equal((await second.f.read()).delivery.sylvaraObservedAt, second.state.at);
  assert.equal(second.f.count('request'), 2);
  assert.equal(second.f.count('notification'), 2);
  assert.equal(await stop(second), 'restoration_pending');
});

test('a standalone operator can Link only the first Start, including when a successor cannot take the line', async () => {
  const { first, second, remote, signal, open, link, stop, replace } = consecutive(true);
  function standalone(worker) {
    const { assignment, voice, operatorLink } = worker.entry;
    const handle = createVisitControl({ enabled: true, assignment, voice, link: operatorLink }, worker.pending.offline);
    return remote(worker, handle).assign(assignment.selector, signal());
  }
  assert.equal(await standalone(first), 'prepared');
  assert.equal(await link(first), 'verified');
  await first.dial();
  assert.equal(await stop(first), 'restoration_pending');
  assert.equal(await replace(), 'held');
  assert.equal(await link(second), 'held');
  assert.equal(await standalone(second), 'held');
  assert.equal(await open(second.entry).owner.assign(second.pending.options.selector, signal()), 'held');
  assert.equal(second.pending.inserts.length, 0);
  assert.deepEqual(await second.pending.receipts(), [null, null]);
});

test('private operator handoff pins the receiver and reads back the same winner on a cold line', async () => {
  const { first, second, line, live, signal, open, link, stop, replace, update, reload } = consecutive(true);
  const { assignment, voice, operatorLink } = second.entry;
  const change = overrides => ({ assignment, voice, operatorLink: { ...operatorLink, ...overrides } });
  assert.equal(await link(first), 'prepared');
  await demonstration(first, live);
  assert.equal(await stop(first), 'restoration_pending');
  assert.equal(await link(second), 'held');
  for (const entry of [{ assignment, voice }, change({ url: operatorLink.url + '/other' }),
    change({ credential: first.entry.operatorLink.credential }), change({ credential: first.settings.link.credential }),
    change({ credential: second.settings.link.credential }), change({ url: second.settings.link.url })]) {
    assert.equal(await line.advance(first.entry.voice, entry, signal()), 'held');
  }
  assert.equal(await replace(), 'selected');
  const replica = open();
  assert.equal(await replica.advance(first.entry.voice, change({ credential: randomBytes(32).toString('hex') }),
    signal()), 'held');
  assert.equal(await replace(second, replica), 'selected');
  assert.equal(await stop(first), 'stop_unconfirmed');
  assert.equal(await update(), 'held');
  assert.equal(await link(second), 'prepared');
  assert.equal(await update(), 'selected');
  const restarted = await reload();
  assert.equal(await link(second), 'verified');
  assert.equal(second.pending.inserts.length, 1);
  assert.equal(await stop(first), 'stop_unconfirmed');
  assert.equal((await demonstration(second, restarted, first)).request.callbackNumber, disputed);
  assert.equal(await stop(second), 'restoration_pending');
});

test('only one replacement can own a closed demo line across workers and another process can read it back', async () => {
  const { first, second, live, link, replace, makeNext, open, stop } = consecutive();
  await link(first);
  await demonstration(first, live);
  await stop(first);
  assert.equal(await replace(makeNext(41000, { secondLine: true })), 'held');
  assert.equal(await replace(makeNext(42000, { material: signingMaterial() })), 'held');
  assert.equal(await replace(makeNext(33000)), 'held');
  second.state.approval = false;
  assert.equal(await replace(), 'held');
  second.state.approval = true;
  // Both cold hosts see the same signed Start. Only one private link
  // credential can own the next slot, even for identical business data.
  const other = makeNext();
  const outcomes = await Promise.all([replace(second, open()), replace(other, open())]);
  assert.deepEqual([...outcomes].sort(), ['held', 'selected']);
  const winner = outcomes[0] === 'selected' ? second : other;
  const loser = winner === second ? other : second;
  assert.equal(await replace(loser, open()), 'held');
  assert.equal(await replace(winner, open()), 'selected');
  assert.equal(loser.pending.inserts.length + winner.pending.inserts.length, 0);
});

test('a stopped call without independent terminal evidence cannot release the same line', async () => {
  const { first, link, replace, stop } = consecutive();
  await link(first);
  await first.dial();
  await stop(first);
  assert.equal(await replace(), 'held');
});

test('a surviving reservation without the original request cannot release a stopped line', async () => {
  const { first, live, link, replace, stop } = consecutive();
  await link(first);
  await demonstration(first, live);
  await stop(first);
  const rows = first.f.db.rows;
  const [key] = [...rows].find(([, row]) => row.KIND === 'request');
  assert.equal(rows.delete(key), true);
  assert.equal(await replace(), 'held');
});

test('a delayed inbound Call from the ambiguous opening second does not consume the new visit', async () => {
  const f = fixture('b', undefined, { laterVisit: 40007 });
  const { carrier } = split(f);
  assert.match(await carrier('inbound'), /<Hangup/);
  f.state.at += 1000;
  f.state.rest = { date_created: new Date(f.state.at).toUTCString() };
  assert.match(await carrier('inbound'), /<Play>/);
});

test('a host shutdown wins over an in-flight line replacement without spending the successor', async () => {
  const { first, second, live, link, stop, replace, signal } = consecutive();
  await link(first);
  await demonstration(first, live);
  assert.equal(await live.shutdown(), 'reconciliation_pending');
  await stop(first);
  assert.equal(await replace(), 'selected');
  await link(second);
  const prior = first.render();
  const cold = createLiveLine({ enabled: true, initial: prior });
  const update = () => cold.advance(prior, second.live, signal());
  let shutdown;
  second.state.afterControl = action => {
    if (action === 'handoff') shutdown = cold.shutdown();
  };
  assert.equal(await update(), 'held');
  assert.equal(cold.shutdown(), shutdown);
  assert.equal(await shutdown, 'no_local_session');
  assert.equal(await update(), 'held');
  assert.deepEqual(second.actions.map(row => row.action), ['handoff']);
  assert.equal(second.state.requests.length + second.state.end.length, 0);
});

test('a lost handoff reply cannot switch the Live host until it reads back the same approved Link', async () => {
  const { first, second, live, link, replace, update, stop } = consecutive();
  await link(first);
  await demonstration(first, live);
  await stop(first);
  assert.equal(await replace(), 'selected');
  await link(second);
  second.state.lostAction = 'handoff';
  assert.equal(await update(), 'held');
  assert.equal(second.state.requests.length, 0);
  second.state.lostAction = null;
  second.state.approval = false;
  assert.equal(await update(), 'held');
  second.state.approval = true;
  assert.equal(await update(), 'selected');
  assert.equal(second.pending.inserts.length, 1);
  assert.equal(second.state.requests.length + second.state.messages.length, 0);
});
