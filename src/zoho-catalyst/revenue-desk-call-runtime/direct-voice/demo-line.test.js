'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { createDemoLine, createVisitAnalytics, createVisitControl, createVisitDelivery, isVisitOwner } = require('./index');
const { createOperatorClient } = require('./operator-link');
const { createLiveLine, verifyLiveStart } = require('./live-host');
const { fixture, pendingAssignment, sharedJournal, NOW, disputed, finalNumber } = require('./test-fixture');
const { hash } = require('../sales-demo/visit-journal');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');
const { launchOperationKey } = require('../launch-catch-handoff');
const { directVisit } = require('./visit');
const { signingMaterial } = require('./wire-fixture');
const { split } = require('./split-fixture');

function stopRow(f, rowId, at) {
  const row = { ROWID: String(rowId), EVENT_KIND: 'visit', OPERATION_KEY: f.start.REVISION_KEY,
    CONTENT: JSON.stringify({ operator: f.scope.operator, at, visit: null }) };
  row.REVISION_KEY = hash(JSON.stringify(['visit', row.OPERATION_KEY, row.CONTENT]));
  return row;
}

function consecutive(withOperator = false, mode = 'alias') {
  const material = signingMaterial();
  const mounted = {};
  const entries = new Map();
  const a = fixture('a', undefined, { material, prepared: false, mode });
  const rows = [a.start];
  const close = stopRow(a, 3, NOW + 32005);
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
  const open = (initial = first.entry, previousRelease) => createDemoLine({ enabled: true, initial,
    ...(previousRelease !== undefined && { previousRelease }) },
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
    else if (rows.findLast(row => row.EVENT_KIND === 'visit') === worker.f.start) {
      rows.push(stopRow(worker.f, rows.length + 1, worker.state.at));
    }
    return owner(worker).stop(worker.entry.assignment.selector, signal());
  };
  function addThird() {
    const previous = rows.findLast(row => row.EVENT_KIND === 'visit').REVISION_KEY;
    const f = fixture('c', a.db, { material, prepared: false, laterVisit: 80000, previous });
    f.start.ROWID = String(rows.length + 1);
    rows.push(f.start);
    return entry(f);
  }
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
  return { first, second, signal, makeNext, open, line, live, link, stop, replace, update, reload, remote,
    addThird, rows, mounted };
}

async function demonstration(worker, live, late, callerFirst = false, correction = disputed) {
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
  if (late) state.confirmed.callbackNumber = correction;
  assert.equal(await f.tool(2, true, late ? { callback_number: correction, service: 'Water heaters',
    service_address: '22 Example Street 00012', zip: '00012', issue: 'No hot water' } : {}), 'received');
  state.at += 10000;
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  assert.equal(await f.close(), 'closed');
  await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  state.child = { ...state.completed, duration: '20' };
  if (!callerFirst) await bridgeResult(worker, true);
  await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await authority().settle(), 'stored');
  if (f.delivery.mode === 'qualification') {
    assert.equal(f.count('request'), 1);
    assert.equal(state.messages.length, 0);
    return;
  }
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

// Detect reads of either copy, even when the public result is correctly withheld.
async function watchRequest({ f, pending: { journal, permit } }) {
  const { callKey } = await journal.read('visit', permit);
  const { callOperation } = createEffectRows(f.options.keySecret);
  const final = callOperation(f.scope.projectId, 'progress/direct_event',
    'call_' + journal.seal('journal', 'final', callKey));
  assert.ok(f.db.rows.has(final));
  const reads = { intake: 0, request: 0 };
  f.db.state.onRead = key => {
    if (key === final) reads.intake++;
    if (f.db.rows.get(key)?.KIND === 'request') reads.request++;
  };
  return reads;
}

test('qualification record reads require a current approval before loading either copy', async () => {
  const { first, link, live, signal } = consecutive(false, 'qualification');
  assert.equal(await link(first), 'prepared');
  await demonstration(first, live);
  const { f } = first;
  const { mailFrom, qaMailbox, ...delivery } = f.delivery;
  const options = { ...delivery, effects: f.db.alias(false) };
  const analytics = createVisitAnalytics(options, { offline: true });
  const display = createVisitDelivery(options, { offline: true });
  const initial = await display.readResult(f.scope, f.link, signal());
  assert.ok(initial?.request);
  const allowed = await watchRequest(first);
  await analytics.readAnalytics();
  assert.ok(allowed.intake > 0 && allowed.request > 0);
  f.state.approval = false;
  const denied = await watchRequest(first);
  assert.equal(await analytics.readAnalytics(), null);
  assert.equal(await display.readResult.recheck(signal(), initial), false);
  assert.deepEqual(denied, { intake: 0, request: 0 });
});

test('revocation during the qualification record claim stops the second intake read', async () => {
  const f = fixture('a', undefined, { mode: 'qualification' });
  await f.corrected();
  await f.close();
  await f.hangup();
  const pending = pendingAssignment(f);
  const { plan: { route } } = directVisit(f.options);
  const { keySecret } = f.options;
  const operation = launchOperationKey(keySecret, route.binding, route.journeyId);
  const claim = createEffectRows(keySecret).callOperation(f.scope.projectId, 'progress/direct_event',
    'call_' + pending.journal.seal('journal', 'request', operation));
  const reads = await watchRequest({ f, pending });
  const observe = f.db.state.onRead;
  f.db.state.onRead = key => {
    if (key === claim && f.db.rows.has(key)) f.state.approval = false;
    if (!f.state.approval) observe(key);
  };
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(f.state.approval, false);
  assert.deepEqual(reads, { intake: 0, request: 0 });
  assert.equal(f.count('request'), 0);
  assert.ok(f.db.rows.has(claim));
});

test('a clock correction cannot defeat a qualification record Stop or cause another disconnect', async () => {
  const f = fixture('a', undefined, { mode: 'qualification' });
  const live = await f.corrected();
  f.state.at = NOW + 21000;
  assert.equal(await live.stop(), 'restoration_pending');
  assert.equal(f.state.end.length, 1);
  assert.equal(await f.voice().stop(), 'restoration_pending');
  assert.equal(f.state.end.length, 1);
  assert.equal(f.count('request'), 0);
});

test('a signed veto blocks retirement before reading the original request or final intake', async () => {
  const { first, live, link, stop, replace } = consecutive(false, 'qualification');
  assert.equal(await link(first), 'prepared');
  await demonstration(first, live, null, true);
  await bridgeResult(first, false);
  assert.equal(await stop(first), 'restoration_pending');
  const reads = await watchRequest(first);
  assert.equal(await replace(), 'held');
  assert.deepEqual(reads, { intake: 0, request: 0 });
});

test('a cold successor cannot extend the original phone-only record window', async () => {
  for (const phase of ['before', 'boundary', 'during']) {
    const { first, link, live, makeNext, replace, rows, open } = consecutive(true, 'qualification');
    assert.equal(await link(first), 'prepared');
    await demonstration(first, live);
    const previous = first.f.start.REVISION_KEY;
    const deadline = first.f.options.source.route.opensAt + 30 * 86400000;
    const next = makeNext(deadline - NOW - (phase === 'boundary' ? 0 : 1), { previous });
    rows.push(next.f.start);
    const reads = await watchRequest(first);
    const before = first.f.db.state.attempts.length;
    if (phase === 'during') {
      const observe = first.f.db.state.onRead;
      first.f.db.state.onRead = key => {
        observe(key);
        if (reads.intake) first.state.at = next.state.at = deadline;
      };
    }
    const host = open();
    const status = await replace(next, host);
    if (phase === 'before') {
      assert.equal(status, 'selected');
      assert.ok(reads.intake > 0 && reads.request > 0);
    } else {
      assert.equal(status, 'held');
      if (phase === 'boundary') {
        // The original worker can lag an independently observed deadline.
        // A later reader with an earlier clock cannot reopen that worker.
        const earlier = makeNext(deadline - NOW - 1, { previous });
        rows[rows.length - 1] = earlier.f.start;
        assert.equal(await replace(earlier, host), 'held');
      }
      assert.deepEqual(reads, { intake: phase === 'during' ? 1 : 0, request: 0 });
      assert.equal(first.f.db.state.attempts.length, before);
    }
    assert.equal(first.f.count('request'), 1);
  }
});

test('an expired qualification record cannot be reopened, but a cold operator can still veto it', async () => {
  const { first, link, live, open, remote, signal } = consecutive(true, 'qualification');
  assert.equal(await link(first), 'prepared');
  await demonstration(first, live);
  const reads = await watchRequest(first);
  first.state.at = first.f.options.source.route.opensAt + 30 * 86400000;
  const cold = open();
  const operator = remote(first, request => cold.operatorHandle(request));
  const { journal, permit } = first.pending;
  assert.equal(await operator.stop(first.entry.assignment.selector, signal()), 'restoration_pending');
  assert.equal(await journal.read('revoked', permit), true);
  assert.deepEqual(reads, { intake: 0, request: 0 });
  assert.equal(first.f.count('request'), 1);
});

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
  assert.equal(await first.carrier('inbound'), '<Response><Reject/></Response>');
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

test('three signed visits survive a cold restart without changing the prior channels or mixing receipts', async () => {
  const { first, second, live, line, signal, link, stop, replace, update, open, addThird, mounted, rows } = consecutive(true);
  const messages = new Set();
  async function finish(worker, host, late, number) {
    const view = await demonstration(worker, host, late, false, number);
    assert.equal(view.request.callbackNumber, number);
    assert.equal(view.delivery.sylvaraObservedAt, undefined);
    await worker.f.receive();
    assert.equal((await worker.f.read()).delivery.sylvaraObservedAt, worker.state.at);
    messages.add(worker.state.messages[0].operationKey);
    assert.equal(await stop(worker), 'restoration_pending');
    assert.equal(await worker.pending.journal.read('revoked', worker.pending.permit), true);
    assert.equal(await worker.f.read(), null);
  }
  const changed = entry => ({ ...entry, operatorLink: { ...entry.operatorLink,
    credential: randomBytes(32).toString('hex') } });
  const a = first.settings.release;
  const b = second.settings.release;
  // Read the real operator decision at the standalone worker boundary.
  // Each restart gets only the current worker and its predecessor digest.
  await assert.rejects(verifyLiveStart(first.render(), null, signal()));
  assert.equal(await link(first), 'prepared');
  await verifyLiveStart(first.render(), null, signal());
  assert.equal(await open(changed(first.entry)).owner.assign(first.pending.options.selector, signal()), 'held');
  await finish(first, live, null, finalNumber);
  await assert.rejects(verifyLiveStart(first.render(), null, signal()));
  assert.equal(await replace(second, open(changed(first.entry))), 'held');
  assert.equal(await replace(), 'selected');
  await assert.rejects(verifyLiveStart(second.render(), a, signal()));
  assert.equal(await link(second), 'prepared');
  await verifyLiveStart(second.render(), a, signal());
  assert.equal(await update(), 'selected');
  await finish(second, live, first, disputed);
  const third = addThird();
  const prior = { ...second.entry, voice: second.authority() };
  const candidate = { ...third.entry, voice: third.authority() };
  const advance = (initial, previousRelease) => open(initial, previousRelease)
    .advance(initial.voice, candidate, signal());
  assert.throws(() => open(prior, b));
  assert.equal(await advance(prior), 'held');
  assert.equal(await advance(prior, third.settings.release), 'held');
  assert.equal(await advance(changed(prior), a), 'held');
  assert.equal(await advance({ ...prior, voice: split(second.f).authority() }, a), 'held');
  assert.equal(await link(third), 'held');
  // Keep a valid current head and a completed phone call. Neither suffices
  // without the exact historical Link and Stop in the independent journal.
  const linkIndex = rows.findIndex(row => row.REVISION_KEY === second.pending.row.REVISION_KEY);
  const [originalLink] = rows.splice(linkIndex, 1);
  assert.equal(await advance(prior, a), 'held');
  rows.splice(linkIndex, 0, originalLink);
  const originalStop = rows.at(-2);
  rows[rows.length - 2] = { ...originalStop, CONTENT: originalStop.CONTENT + ' ' };
  assert.equal(await advance(prior, a), 'held');
  rows[rows.length - 2] = originalStop;
  assert.equal(await third.pending.journal.read('line_successor', b), null);
  assert.equal(third.pending.inserts.length, 0);

  // Start both processes from fresh workers. Only the pinned B→C transition
  // may be read back by another replica, including the original warm line.
  const cold = open(prior, a);
  assert.equal(await cold.advance(prior.voice, candidate, signal()), 'selected');
  assert.equal(await line.advance(second.entry.voice, changed(candidate), signal()), 'held');
  assert.equal(await line.advance(second.entry.voice, third.entry, signal()), 'selected');
  mounted.line = cold;
  assert.equal(await stop(first), 'stop_unconfirmed');
  assert.equal(await stop(second), 'stop_unconfirmed');
  const oldLive = second.render();
  const restarted = createLiveLine({ enabled: true, initial: oldLive });
  assert.equal(await restarted.advance(oldLive, third.live, signal()), 'held');
  assert.equal(await link(third), 'prepared');
  assert.equal(await restarted.advance(oldLive, third.live, signal()), 'selected');
  const replica = open(prior, a);
  assert.equal(await replica.advance(prior.voice, third.entry, signal()), 'selected');
  mounted.line = replica;
  assert.equal(await link(third), 'verified');
  await assert.rejects(verifyLiveStart(third.render(), a, signal()));
  await assert.rejects(verifyLiveStart(third.render(), null, signal()));
  await verifyLiveStart(third.render(), b, signal());
  await finish(third, restarted, second, '+12025550106');
  assert.equal(messages.size, 3);
  assert.equal(third.f.count('request'), 3);
  assert.equal(third.f.count('notification'), 3);
  for (const worker of [first, second, third]) assert.equal(worker.pending.inserts.length, 1);
});

test('a prepared Link cannot recreate a lost initial or successor channel decision', async () => {
  const { first, second, link, stop, replace, open, live } = consecutive(true);
  const id = first.settings.release;
  async function without(worker, kind, verify) {
    const { f, pending } = worker;
    const { callOperation } = createEffectRows(f.options.keySecret);
    const key = callOperation(f.scope.projectId, 'progress/direct_event', 'call_' + pending.journal.seal('journal', kind, id));
    const saved = f.db.rows.get(key);
    assert.ok(f.db.rows.delete(key));
    assert.equal(await link(worker), 'held');
    await verify();
    assert.equal(f.db.rows.has(key), false);
    f.db.rows.set(key, saved);
  }
  assert.equal(await link(first), 'prepared');
  await without(first, 'line_initial', async () => assert.equal(first.pending.inserts.length, 1));
  await demonstration(first, live);
  assert.equal(await stop(first), 'restoration_pending');
  assert.equal(await replace(), 'selected');
  assert.equal(await link(second), 'prepared');
  await without(second, 'line_successor', async () => {
    assert.equal(await replace(second, open()), 'held');
    assert.equal(await stop(second), 'restoration_pending');
  });
});

test('a direct replacement without Stop waits for the original signed visit to expire', async () => {
  const { first, link, live, makeNext, replace, rows } = consecutive(true);
  assert.equal(await link(first), 'prepared');
  await demonstration(first, live);
  const previous = first.f.start.REVISION_KEY;
  for (const [at, status] of [[200000, 'held'], [900000, 'selected']]) {
    const replacement = makeNext(at, { previous });
    rows.push(replacement.f.start);
    assert.equal(await replace(replacement), status);
    if (status === 'held') rows.pop();
  }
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
  assert.equal(await carrier('inbound'), '<Response><Reject/></Response>');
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
