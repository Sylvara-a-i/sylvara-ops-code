'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDirectAssignment } = require('./assignment');
const { unassignedVisit: setup } = require('./test-fixture');

test('assignment is disabled and excludes carrier, AI, Mail and caller-selected options', async () => {
  const { options, offline, open, inserts, f } = setup();
  assert.equal(createDirectAssignment(), undefined);
  assert.equal(createDirectAssignment({ ...options, enabled: false }), undefined);
  for (const key of ['carrier', 'policy', 'readCall', 'submit', 'mailFrom', 'webhookSecret', 'insertAssignment']) {
    assert.throws(() => createDirectAssignment({ ...options, [key]: 'unavailable' }, offline));
  }
  assert.throws(() => createDirectAssignment(options, { ...offline, offline: false }));
  assert.deepEqual(Object.keys(open()), ['bind']);
  assert.equal(await open().bind({}), 'held');
  assert.equal(inserts.length + f.db.rows.size, 0);
});

test('only one optional signal can cancel preparation before the original approval read', async () => {
  const { open, options, f, inserts } = setup();
  let approvals = 0;
  const read = options.readApproval;
  options.readApproval = (...args) => { approvals++; return read(...args); };
  const worker = open();
  const { signal } = new AbortController();
  for (const args of [[undefined], [null], [{}], [AbortSignal.abort()], [signal, {}], [signal, signal]]) {
    assert.equal(await worker.bind(...args), 'held');
  }
  assert.equal(approvals + f.db.rows.size + inserts.length, 0);
  assert.equal(await worker.bind(signal), 'prepared');
  assert.equal(await worker.bind(), 'verified');
});

test('a cancellation during independent link readback cannot finish or retry a partial assignment', async () => {
  const { open, options, receipts, state, inserts, value } = setup();
  const attempt = new AbortController();
  const read = options.reader.zcql;
  options.reader.zcql = () => ({ async executeZCQLQuery(sql) {
    const rows = await read().executeZCQLQuery(sql);
    if (state.assigned && sql.startsWith('SELECT * FROM DemoDirectVisitsV1')) attempt.abort();
    return rows;
  } });
  assert.equal(await open().bind(attempt.signal), 'held');
  assert.equal(attempt.signal.aborted, true);
  assert.deepEqual(await receipts(), [value, null]);
  assert.equal(await open().bind(), 'held');
  assert.equal(inserts.length, 1);
});

for (const mode of ['alias', 'dedicated']) {
  test(mode + ' preparation binds the original tablet and is read-only on a cold replay', async () => {
    const { f, open, inserts, state, receipts, value } = setup(mode);
    assert.equal(await f.read(), null);
    assert.equal(await open().bind(), 'prepared');
    assert.deepEqual(await receipts(), [value, value]);
    const before = f.db.state.attempts.slice();
    assert.equal(await open().bind(), 'verified');
    assert.deepEqual(f.db.state.attempts, before);
    assert.equal(inserts.length, 1);
    assert.deepEqual(JSON.parse(state.assigned.CONTENT), f.link);
    assert.equal((await f.read()).revision, f.scope.revision);
    assert.equal(state.messages.length + state.commands.length + state.requests.length, 0);
  });
}

test('only the original worker can reconcile its own lost link response', async () => {
  const { open, state, receipts, inserts, value } = setup();
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  state.lost = true;
  state.afterWrite = async () => { paused.resolve(); await resume.promise; };
  const winner = open().bind();
  await Promise.race([paused.promise, winner.then(() => assert.fail('Did not reach the link insert'))]);
  try {
    assert.deepEqual(await receipts(), [value, null]);
    assert.equal(await open().bind(), 'held');
  } finally { resume.resolve(); }
  assert.equal(await winner, 'prepared');
  assert.equal(await open().bind(), 'verified');
  assert.equal(inserts.length, 1);
});

test('an unexplained link appearing before body dispatch is never adopted', async () => {
  const { open, state, row, offline, receipts } = setup();
  offline.insertAssignment = () => {
    state.assigned = { ROWID: '2', ...row };
    return 'unknown';
  };
  assert.equal(await open().bind(), 'held');
  assert.equal(await open().bind(), 'held');
  assert.equal((await receipts())[1], null);
});

test('a changed reader cannot receive a late reconciliation query', async () => {
  const { open, options, state, receipts } = setup();
  let queries = 0;
  state.afterWrite = () => { options.reader.zcql = () => { queries++; throw new Error('Unavailable'); }; };
  assert.equal(await open().bind(), 'held');
  assert.equal(queries, 0);
  assert.equal((await receipts())[1], null);
});

test('a missing, conflicting or unprepared link is never adopted or reinserted', async () => {
  for (const outcome of ['foreign', 'preexisting', 'duplicate', 'missing', 'altered']) {
    const { open, state, receipts, inserts, row } = setup();
    if (outcome === 'preexisting' || outcome === 'foreign') {
      state.assigned = { ROWID: '2', ...row };
      if (outcome === 'foreign') state.assigned.CONTENT = '{}';
    }
    state.duplicate = outcome === 'duplicate';
    state.noWrite = outcome === 'missing';
    if (outcome === 'altered') state.afterWrite = () => { state.assigned.CONTENT = '{}'; };
    assert.equal(await open().bind(), 'held');
    assert.equal(await open().bind(), 'held');
    assert.equal((await receipts())[1], null);
    assert.equal(inserts.length, ['foreign', 'preexisting'].includes(outcome) ? 0 : 1);
  }
  const completed = setup();
  assert.equal(await completed.open().bind(), 'prepared');
  completed.state.assigned = null;
  assert.equal(await completed.open().bind(), 'held');
  assert.equal(completed.inserts.length, 1);
});

test('a changed project, approval, original visit or read role fails closed', async () => {
  for (const change of [
    f => { f.state.approval = false; },
    f => { f.state.grant.release = 'b'.repeat(64); },
    f => { f.state.grant.observedAt = f.state.at - 1; },
    f => { f.state.head = 'b'.repeat(64); },
    f => { f.state.active = false; },
    f => { f.options.selector.revision = 'c'.repeat(64); },
    f => { f.options.selected.services.length = 0; },
    f => { f.options.reader.credential.strictScope = false; },
    f => { f.options.reader.credential.getCurrentUser = () => 'admin'; },
    f => { f.options.writer.credential.getCurrentUserType = () => 'user'; },
    f => { f.options.writer.config = Object.freeze({ ...f.options.writer.config, projectId: '102' }); },
    f => { f.options.writer.config = Object.freeze({ ...f.options.writer.config, environment: 'Production' }); },
  ]) {
    const target = setup();
    const worker = target.open();
    change(target);
    assert.equal(await worker.bind(), 'held');
    assert.equal(target.inserts.length + target.f.db.rows.size, 0);
  }
});

test('the original owner and veto must still agree after the last approval before Link', async () => {
  for (const loss of ['owner', 'revoked']) {
    const { f, open, options, state, journal, permit, inserts, receipts } = setup();
    const read = options.readApproval;
    let changed = false;
    options.readApproval = async (...args) => {
      if (!changed && f.db.rows.size === 1 && !state.assigned) {
        changed = true;
        if (loss === 'owner') f.db.rows.delete(f.db.rows.keys().next().value);
        else await journal.claim('revoked', permit, true);
      }
      return read(...args);
    };
    assert.equal(await open().bind(), 'held');
    assert.equal(changed, true);
    assert.equal(inserts.length, 0);
    assert.equal((await receipts())[1], null);
  }
});

test('Stop, revocation and expiry between writes prevent publication', async () => {
  for (const stage of ['before-link', 'after-link', 'revoke', 'expired', 'credential']) {
    const { f, open, options, state, journal, permit, inserts, receipts } = setup();
    const read = options.readApproval;
    options.readApproval = (...args) => {
      if (stage === 'before-link' && f.db.rows.size) state.active = false;
      return read(...args);
    };
    if (stage === 'after-link') state.afterWrite = () => { state.active = false; };
    if (stage === 'revoke') state.afterWrite = () => journal.claim('revoked', permit, true);
    if (stage === 'expired') state.beforeWrite = () => { state.at = options.source.route.expiresAt; };
    if (stage === 'credential') state.beforeWrite = () => { options.writer.credential.strictScope = false; };
    assert.equal(await open().bind(), 'held');
    assert.equal((await receipts())[1], null);
    assert.equal(inserts.length, ['after-link', 'revoke'].includes(stage) ? 1 : 0);
    assert.equal(await f.read(), null);
  }
});
