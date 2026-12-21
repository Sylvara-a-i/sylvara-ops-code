'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const challenge = require('./alias-challenge');

const load = compileFunction(readFileSync(require.resolve('./development-mail-challenge-entry'), 'utf8'),
  ['module', 'require', 'process', 'Date']);

// Exercise the actual Advanced I/O entry, signed-body parser and challenge
// handler. Only the private source, clock, SDK and storage are synthetic.
function fixture() {
  const projectId = '101', origin = 'https://demo.development.catalystserverless.com';
  const installed = Object.freeze({ target: 'demo_mail_challenge', projectId, origin,
    sourceRevision: '1'.repeat(40), hostSha256: '2'.repeat(64) });
  const opensAt = Date.UTC(2026, 0, 1);
  const binding = { projectId, origin, enrollmentId: 'a'.repeat(64), ruleDigest: 'b'.repeat(64),
    enrollmentDigest: 'c'.repeat(64), challengeId: 'd'.repeat(64), opensAt, expiresAt: opensAt + 60000 };
  const { registration, operation, reference } = challenge.challengeScope(binding);
  const source = { OPERATION_KEY: registration, OWNER: randomUUID(), ROWID: '1',
    CONTENT: randomBytes(384).toString('base64url') };
  const keys = { mailFrom: 'sender@example.invalid', qaMailbox: 'qa@example.invalid',
    signingKey: randomBytes(48), proofKey: randomBytes(32) };
  binding.enrollmentDigest = challenge.reviewDigest(binding, source, keys);
  const approval = Object.freeze({ target: installed.target, sourceRevision: installed.sourceRevision,
    binding: Object.freeze(binding) });
  const state = { env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, at: opensAt + 1000, approval,
    decision: approval, ready: true, reads: 0, attempts: 0, writes: 0, rows: [source], copies: [], actors: [] };
  state.host = Object.freeze({
    currentChallenge(...args) {
      assert.equal(args.length, 0);
      return state.decision;
    },
    async readCandidate(...args) {
      assert.equal(args.length, 1);
      assert.ok(args[0] instanceof AbortSignal && !args[0].aborted);
      const signingKey = Buffer.from(keys.signingKey), proofKey = Buffer.from(keys.proofKey);
      state.copies.push(signingKey, proofKey);
      state.onCandidate?.();
      return { ...keys, signingKey, proofKey };
    },
  });
  const app = {
    config: { projectId, environment: 'Development', projectKey: 'fixture' },
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    zcql: () => ({ executeZCQLQuery() {
      state.reads++;
      state.onRead?.();
      return state.rows.map(row => ({ DemoMailEnrollmentV1: { ...row } }));
    } }),
  };
  async function insert(target, row, verify) {
    state.attempts++;
    assert.equal(target.app, app);
    assert.equal(row.OPERATION_KEY, operation);
    state.onDispatch?.();
    verify();
    state.writes++;
    if (state.uncertain) throw Error('missing reply');
    state.rows.push({ ...row, ROWID: '2' });
    return 'success';
  }
  const clock = { now: () => state.at };
  state.cold = () => {
    const entry = {};
    load(entry, name => {
      if (name === './development-private-source') return { loadPrivateSource(target) {
        assert.equal(target, installed.target);
        return { binding: installed, host: state.host };
      } };
      if (name === './catalyst-insert') return { developmentSdkReady: () => state.ready };
      if (name === './alias-challenge') return { ...challenge, createAliasChallenge(options) {
        assert.deepEqual(Object.keys(options).sort(), ['initialize', 'readCandidate', 'ready', 'settings']);
        return challenge.createAliasChallenge({ ...options, version: '24.22.1', now: clock.now, insert });
      } };
      if (name === 'zcatalyst-sdk-node') return { initialize(host, options) {
        state.sdkHost = host;
        state.actors.push(options);
        return app;
      } };
      return require(name);
    }, { env: state.env }, clock);
    return entry.exports;
  };
  const handle = state.cold();
  state.post = async (handler = handle, url = '/server/demo_mail/arrival') => {
    const raw = Buffer.from(JSON.stringify({ fromAddress: keys.mailFrom, toAddress: keys.qaMailbox,
      subject: 'Demo internal QA request ' + reference, receivedTime: opensAt + 500 }));
    const headers = {
      host: new URL(origin).host, 'x-zc-projectid': projectId, 'x-zc-environment': 'Development',
      'content-length': String(raw.length), 'content-type': 'application/json',
      'x-hook-signature': createHmac('sha256', keys.signingKey).update(raw).digest('base64'),
    };
    const req = Object.assign(Readable.from([raw]), { method: 'POST', url, headers,
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
      rawHeaders: Object.entries(headers).flat() });
    state.prepare?.(req);
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
    await handler(req, res);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body, JSON.stringify({ accepted: res.statusCode === 200 }));
    assert.ok(state.copies.every(copy => copy.every(byte => byte === 0)));
    return res.statusCode;
  };
  return state;
}

test('challenge SDK receives only the original Catalyst context, never Mail headers or raw data', async () => {
  const f = fixture();
  assert.equal(await f.post(), 200);
  assert.deepEqual(Object.keys(f.sdkHost), ['headers']);
  assert.deepEqual(Object.keys(f.sdkHost.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
  assert.ok(Object.isFrozen(f.sdkHost) && Object.isFrozen(f.sdkHost.headers));
  const conflict = fixture();
  conflict.prepare = req => req.headersDistinct['x-zc-projectid'].push('102');
  assert.equal(await conflict.post(), 409);
  assert.equal(conflict.actors.length, 0);
  assert.equal(conflict.reads, 0);
  assert.equal(conflict.attempts, 0);
});

test('the installed challenge can wait for authority, then stores exactly one proof across warm and cold callbacks', async () => {
  const f = fixture();
  f.decision = null;
  assert.equal(await f.post(), 409);
  f.decision = f.approval;
  f.at -= 2000;
  assert.equal(await f.post(), 409);
  f.at += 2000;
  assert.equal(await f.post(undefined, '/register'), 409);
  assert.equal(f.copies.length, 0);
  assert.equal(await f.post(), 200);
  assert.deepEqual(f.actors, [{ scope: 'admin' }]);
  assert.equal(f.reads, 2);
  assert.equal(await f.post(), 409);
  assert.equal(await f.post(f.cold(), '/arrival'), 409);
  assert.equal(f.attempts, 1);
  assert.equal(f.rows.length, 2);
});

test('the challenge entry refuses wrong roles, revision, scope, environment and unreviewed capabilities before keys', async () => {
  const f = fixture();
  const { approval, host } = f;
  const { binding } = approval;
  f.decision = { ...approval };
  assert.equal(await f.post(), 409);
  for (const decision of [{ target: 'demo_mail_arrival' }, { sourceRevision: '2'.repeat(40) },
    { diagnostic: true }, { binding: { ...binding } }, ...[{ projectId: '102' },
      { origin: 'https://other.development.catalystserverless.com' }, { expiresAt: binding.expiresAt + 1 }]
      .map(change => ({ binding: Object.freeze({ ...binding, ...change }) }))]) {
    f.decision = Object.freeze({ ...approval, ...decision });
    assert.equal(await f.post(), 409);
  }
  f.decision = approval;
  f.host = Object.freeze({ ...host, readCandidate: host.currentChallenge });
  assert.equal(await f.post(), 409);
  f.host = host;
  f.ready = false;
  assert.equal(await f.post(), 409);
  f.ready = true;
  f.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  assert.equal(await f.post(), 409);
  assert.equal(f.copies.length, 0);
  assert.equal(f.reads, 0);
});

test('a warm challenge cannot switch private hosts or recover authority from a different scope', async () => {
  const f = fixture();
  f.onCandidate = () => { f.decision = null; };
  assert.equal(await f.post(), 409);
  assert.equal(f.copies.length, 2);
  f.onCandidate = null;
  f.decision = f.approval;
  const host = f.host;
  f.host = Object.freeze({ ...host });
  assert.equal(await f.post(), 409);
  f.host = host;
  f.decision = Object.freeze({ ...f.approval,
    binding: Object.freeze({ ...f.approval.binding, challengeId: 'e'.repeat(64) }) });
  assert.equal(await f.post(), 409);
  assert.equal(f.copies.length, 2);
  assert.equal(f.attempts, 0);
});

test('withdrawal, replacement or expiry at the last SDK guard blocks writing', async () => {
  for (const point of ['onCandidate', 'onRead', 'onDispatch']) {
    const f = fixture();
    f[point] = () => {
      if (point === 'onCandidate') f.decision = null;
      if (point === 'onRead') f.decision = Object.freeze({ ...f.approval,
        binding: Object.freeze({ ...f.approval.binding, challengeId: 'e'.repeat(64) }) });
      if (point === 'onDispatch') f.at = f.approval.binding.expiresAt;
    };
    assert.equal(await f.post(), 409);
    assert.equal(f.copies.length, 2);
    assert.equal(f.attempts, Number(point === 'onDispatch'));
    assert.equal(f.writes, 0);
  }
});

test('a missing reply with no proof never creates a fresh challenge handler on a warm worker', async () => {
  const f = fixture();
  f.uncertain = true;
  assert.equal(await f.post(), 409);
  assert.equal(await f.post(), 409);
  assert.equal(f.attempts, 1);
  assert.equal(f.writes, 1);
  assert.equal(f.rows.length, 1);
});
