'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createVisitOwner, isVisitOwner } = require('./index');
const { fixture, unassignedVisit, parent } = require('./test-fixture');

const signal = () => new AbortController().signal;
const register = (target, voice = target.f.voice()) =>
  createVisitOwner({ enabled: true, visits: [{ assignment: target.options, voice }] }, target.offline);

test('the host must register one genuine worker for the approved release', () => {
  const target = unassignedVisit();
  const { options, f, offline } = target;
  const voice = f.voice();
  const entry = { assignment: options, voice };
  assert.equal(createVisitOwner(), undefined);
  assert.equal(createVisitOwner({ enabled: 'true', visits: [entry] }), undefined);
  for (const visits of [[], [entry, entry], [{ ...entry, operator: options.selector.operator }]]) {
    assert.throws(() => createVisitOwner({ enabled: true, visits }, offline));
  }
  for (const other of [{ ...voice }, f.sender(), f.voice({ mode: 'dedicated' }),
    f.voice({ carrier: { ...f.options.carrier, project: 'proj_changed' } })]) {
    assert.throws(() => register(target, other));
  }
  assert.equal(f.db.rows.size, 0);
});

test('only an exact authenticated selector may request a bind or Stop', async () => {
  const target = unassignedVisit();
  const { options: { selector }, f, state, inserts } = target;
  const owner = register(target);
  assert.deepEqual(Object.keys(owner).sort(), ['assign', 'stop']);
  assert.ok(Object.isFrozen(owner));
  assert.equal(isVisitOwner(owner), true);
  assert.equal(isVisitOwner({ ...owner }), false);
  assert.equal(isVisitOwner(new Proxy(owner, {})), false);
  assert.equal(isVisitOwner(f.voice()), false);
  for (const input of [null, { ...selector, projectId: '102' }, { ...selector, operator: 'c'.repeat(64) },
    { ...selector, revision: 'd'.repeat(64) }, { ...selector, visitKey: f.link.visitKey }, f.scope,
    { ...selector, get operator() { return selector.operator; } }]) {
    assert.equal(await owner.assign(input, signal()), 'held');
    assert.equal(await owner.stop(input, signal()), 'stop_unconfirmed');
  }
  for (const args of [[], [AbortSignal.abort()], [signal(), {}]]) {
    assert.equal(await owner.assign(selector, ...args), 'held');
    assert.equal(await owner.stop(selector, ...args), 'stop_unconfirmed');
  }
  state.approval = false;
  assert.equal(await owner.assign(selector, signal()), 'held');
  assert.equal(f.db.rows.size + inserts.length, 0);
  state.approval = true;
  assert.equal(await owner.assign({ ...selector }, signal()), 'prepared');
  assert.equal(await register(target).assign(selector, signal()), 'verified');
  assert.equal(inserts.length, 1);
  assert.equal(state.requests.length + state.end.length + state.messages.length, 0);
});

test('after tablet Stop, contain only the original connected revision on the shared effects store', async () => {
  const { options, offline, f, state, inserts } = unassignedVisit();
  const other = fixture('b', f.db, { secondLine: true });
  const { selector, source, selected, reader, readApproval, review, now } = other.delivery;
  const assignment = { ...options, selector, source, selected, reader, readApproval, review, now };
  const voice = f.voice();
  const owner = createVisitOwner({ enabled: true, visits: [
    { assignment: options, voice }, { assignment, voice: other.voice() },
  ] }, offline);
  assert.equal(await owner.assign(options.selector, signal()), 'prepared');
  assert.equal(await owner.assign(selector, signal()), 'verified');
  await f.dial();
  assert.equal(await voice.incoming(f.incoming()), 'attached');
  await f.screen();
  state.active = false;
  state.head = 'c'.repeat(64);
  state.approval = false;
  assert.equal(await owner.assign(options.selector, signal()), 'held');
  for (let i = 0; i < 2; ++i) {
    assert.equal(await owner.stop(options.selector, signal()), 'restoration_pending');
  }
  assert.deepEqual(state.end, [parent]);
  assert.equal(state.requests.filter(item => item.path.endsWith('/hangup')).length, 1);
  assert.equal(await f.read(), null);
  assert.equal(await owner.assign(selector, signal()), 'verified');
  assert.equal((await other.read()).revision, selector.revision);
  assert.equal(other.state.end.length + other.state.requests.length, 0);
  assert.equal(inserts.length, 1);
});

test('Stop during preparation prevents a later link and closes a cold preparation attempt', async () => {
  const target = unassignedVisit();
  const { state, inserts, options: { selector }, receipts } = target;
  const owner = register(target);
  let stopped;
  state.beforeWrite = async () => { stopped = await owner.stop(selector, signal()); };
  assert.equal(await owner.assign(selector, signal()), 'held');
  assert.equal(stopped, 'restoration_pending');
  assert.equal(inserts.length, 0);
  assert.equal((await receipts())[1], null);
  assert.equal(await register(target).assign(selector, signal()), 'held');
});

test('a canceled wait never cancels containment or reports a successful restoration', async () => {
  const target = unassignedVisit();
  const { selector } = target.options;
  const owner = register(target);
  const attempt = new AbortController();
  const result = owner.stop(selector, attempt.signal);
  attempt.abort();
  assert.equal(await result, 'stop_unconfirmed');
  assert.equal(await owner.stop(selector, signal()), 'restoration_pending');
  assert.equal(await register(target).assign(selector, signal()), 'held');
});

test('failure of both the durable veto and its independent fallback remains unconfirmed', async () => {
  const target = unassignedVisit();
  const { f, options: { selector } } = target;
  let attempts = 0;
  const owner = register(target, f.voice({ suspendVisit() { attempts++; throw new Error('synthetic failure'); } }));
  f.db.state.unavailable = true;
  try {
    assert.equal(await owner.stop(selector, signal()), 'stop_unconfirmed');
    assert.equal(attempts, 1);
    assert.equal(f.state.active, true);
  } finally { f.db.state.unavailable = false; }
});
