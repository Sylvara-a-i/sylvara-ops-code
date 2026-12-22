'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { bindDirectReaders } = require('./direct-readers');

function fixture(environment = 'Development') {
  const projectId = '11';
  const state = { reads: [] };
  function client() {
    return {
      config: Object.freeze({ projectId, environment }),
      credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
      zcql() {
        state.prepare?.();
        return { async executeZCQLQuery(sql) {
          state.reads.push(sql);
          await state.pending;
          return ['observed'];
        } };
      },
    };
  }
  return { options: { reader: client(), effectAuditor: client(), projectId }, state };
}

test('both read-only wrappers require independent Development user credentials on the selected project', async () => {
  const { options, state } = fixture();
  const bound = bindDirectReaders(options);
  assert.ok(Object.isFrozen(bound));
  for (const role of ['reader', 'effectAuditor']) {
    const client = bound[role];
    assert.ok(Object.isFrozen(client));
    assert.deepEqual(Object.keys(client), ['config', 'credential', 'zcql']);
    assert.deepEqual(await client.zcql().executeZCQLQuery(role), ['observed']);
  }
  assert.deepEqual(state.reads, ['reader', 'effectAuditor']);
  assert.throws(() => bindDirectReaders({ ...options, projectId: '22' }));
  options.effectAuditor.credential = options.reader.credential;
  assert.throws(() => bindDirectReaders(options));
  assert.throws(bound.current);
});

test('both SDK Development spellings preserve strict user scope and the original config', async () => {
  for (const environment of ['Development', 'development']) {
    const { options, state } = fixture(environment);
    const bound = bindDirectReaders(options);
    assert.equal(bound.reader.config, options.reader.config);
    assert.deepEqual(await bound.reader.zcql().executeZCQLQuery('read'), ['observed']);
    options.effectAuditor.credential.getCurrentUserType = () => 'admin';
    assert.throws(() => bindDirectReaders(options));
    await assert.rejects(bound.reader.zcql().executeZCQLQuery('blocked'));
    assert.deepEqual(state.reads, ['read']);
  }
});

test('unexpected SDK environments fail at binding and on drift before a query', async () => {
  for (const environment of ['Production', 'production', 'DEVELOPMENT', 'DeVelopment', 'development ', null]) {
    const { options, state } = fixture();
    const bound = bindDirectReaders(options);
    state.prepare = () => {
      options.effectAuditor.config = Object.freeze({ projectId: options.projectId, environment });
    };
    await assert.rejects(bound.reader.zcql().executeZCQLQuery('blocked'));
    assert.deepEqual(state.reads, []);
    assert.throws(() => bindDirectReaders(options));
  }
});

test('drift during query preparation blocks execution even when the other user changed', async () => {
  const { options, state } = fixture();
  const bound = bindDirectReaders(options);
  state.prepare = () => { options.reader.credential.strictScope = false; };
  await assert.rejects(bound.effectAuditor.zcql().executeZCQLQuery('audit'));
  assert.deepEqual(state.reads, []);
});

test('only the arrival binding exposes an enrollment reader and its guard covers every role', async () => {
  const { options, state } = fixture();
  assert.deepEqual(Object.keys(bindDirectReaders(options)), ['reader', 'effectAuditor', 'current']);
  options.enrollmentAuditor = { ...options.reader, credential: { ...options.reader.credential } };
  const bound = bindDirectReaders(options);
  assert.ok(Object.isFrozen(bound.enrollmentAuditor));
  await bound.enrollmentAuditor.zcql().executeZCQLQuery('proof');
  options.enrollmentAuditor.credential.getCurrentUserType = () => 'user';
  for (const role of ['reader', 'effectAuditor', 'enrollmentAuditor']) {
    await assert.rejects(bound[role].zcql().executeZCQLQuery('blocked'));
  }
  assert.deepEqual(state.reads, ['proof']);
});

test('host revocation or reader replacement during an awaited lookup withholds its result', async () => {
  for (const revoke of ['host', 'auditor']) {
    const { options, state } = fixture();
    let active = true;
    const bound = bindDirectReaders(options, () => assert.ok(active));
    const pending = Promise.withResolvers();
    state.pending = pending.promise;
    const result = bound.reader.zcql().executeZCQLQuery('read');
    assert.deepEqual(state.reads, ['read']);
    if (revoke === 'host') active = false;
    else options.effectAuditor.credential = { ...options.effectAuditor.credential };
    pending.resolve();
    await assert.rejects(result);
    assert.throws(bound.current);
    await assert.rejects(bound.effectAuditor.zcql().executeZCQLQuery('audit'));
    assert.deepEqual(state.reads, ['read']);
  }
});
