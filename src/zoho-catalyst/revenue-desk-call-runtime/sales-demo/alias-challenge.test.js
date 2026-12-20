'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { createAliasChallenge, challengeReference, reviewDigest, verifyChallengeProof } = require('./alias-challenge');

const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const seal = (key, ...values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
const origin = 'https://demo.development.catalystserverless.com';
const projectId = '101', enrollmentId = 'a'.repeat(64), opensAt = Date.UTC(2026, 0, 1);
const registration = digest('demo-mail-registration/1', projectId, enrollmentId);
const operation = digest('demo-mail-challenge/1', projectId, enrollmentId);
const expiresAt = opensAt + 60000;
const challengeReceivedTime = String(opensAt + 500);

function fixture() {
  const binding = { projectId, origin, enrollmentId, opensAt, expiresAt,
    ruleDigest: 'b'.repeat(64), challengeId: 'c'.repeat(64) };
  const source = { ROWID: '1', OPERATION_KEY: registration, OWNER: randomUUID(),
    CONTENT: randomBytes(384).toString('base64url') };
  const credentials = { signingKey: randomBytes(48), proofKey: randomBytes(32),
    mailFrom: 'sender@example.invalid', qaMailbox: 'qa@example.invalid' };
  binding.enrollmentDigest = reviewDigest(binding, source, credentials);
  const state = { rows: [source], reads: 0, writes: 0, at: opensAt + 1000, keys: [] };
  const app = {
    config: { projectId, environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ async executeZCQLQuery(query) {
      state.reads++;
      assert.equal(query, "SELECT * FROM DemoMailEnrollmentV1 WHERE OPERATION_KEY = '" + registration
        + "' OR OPERATION_KEY = '" + operation + "' LIMIT 3");
      const snapshot = state.rows.map(row => ({ DemoMailEnrollmentV1: { ...row } }));
      await state.onRead?.();
      return snapshot;
    } }),
  };
  const options = {
    version: '24.22.1', now: () => state.at, ready: () => true,
    settings: { enabled: true, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, binding, timeoutMs: 4500 },
    initialize(req, params) { assert.deepEqual(params, { scope: 'admin' }); return app; },
    async readCandidate() {
      const signingKey = Buffer.from(credentials.signingKey), proofKey = Buffer.from(credentials.proofKey);
      state.keys.push(signingKey, proofKey);
      return { ...credentials, signingKey, proofKey };
    },
    async insert(writer, row) {
      state.writes++;
      assert.equal(writer.app, app);
      assert.equal(writer.projectId, projectId);
      if (state.rows.some(r => r.OPERATION_KEY === row.OPERATION_KEY)) return 'duplicate';
      state.rows.push({ ...row, ROWID: '2' });
      return 'success';
    },
  };
  const cold = () => createAliasChallenge(options);
  async function post(handler, event = {}, edit = () => {}) {
    const raw = Buffer.from(JSON.stringify({ fromAddress: credentials.mailFrom, toAddress: credentials.qaMailbox,
      subject: 'Demo internal QA request ' + challengeReference(binding), receivedTime: opensAt + 500, ...event }));
    const req = Object.assign(Readable.from([raw.subarray(0, 3), raw.subarray(3)]), {
      method: 'POST', url: '/server/demo_mail/arrival', rawHeaders: Object.entries({
        host: new URL(origin).host, 'x-zc-projectid': projectId, 'x-zc-environment': 'Development',
        'content-length': String(raw.length), 'content-type': 'application/json',
        'x-hook-signature': createHmac('sha256', credentials.signingKey).update(raw).digest('base64'),
      }).flat(),
    });
    edit(req);
    const res = { setHeader() {}, end(value) { this.body = value; } };
    await handler(req, res);
    assert.equal(res.body, JSON.stringify({ accepted: res.statusCode === 200 }));
    return res.statusCode;
  }
  return { state, options, binding, source, credentials, app, cold, post };
}

test('disabled unless explicitly scoped to a pinned Development challenge of at most 60 seconds', () => {
  assert.equal(createAliasChallenge(), undefined);
  for (const change of [{ expiresAt: expiresAt + 1 }, { opensAt: expiresAt }, { origin: 'https://example.invalid' },
    { projectId: '' }, { challengeId: enrollmentId }, { request: 'demo_' + enrollmentId }]) {
    const f = fixture();
    Object.assign(f.binding, change);
    assert.throws(f.cold);
  }
  const f = fixture();
  f.options.version = '24.22.0';
  assert.throws(f.cold);
});

test('persists one sealed challenge proof, never a receipt, then rejects replay and replacement challenges', async () => {
  const { post, cold, state, binding, credentials, source } = fixture();
  const handler = cold(), original = { ...source };
  assert.equal(await post(handler, {}, req => { req.url = '/arrival'; }), 200);
  const reference = 'demo_' + digest('demo-mail-challenge-subject/1', projectId, enrollmentId, binding.challengeId);
  assert.equal(challengeReference(binding), reference);
  assert.ok(state.keys.length === 2 && state.keys.every(key => key.every(byte => byte === 0)));
  const { OWNER } = state.rows[1];
  assert.match(OWNER, /^[a-f0-9-]{36}$/);
  assert.deepEqual(state.rows, [original, { ROWID: '2', OPERATION_KEY: operation, OWNER,
    CONTENT: seal(credentials.proofKey, 'demo-mail-challenge-proof/2', operation, OWNER, binding.enrollmentDigest,
      reference, opensAt + 500) }]);
  assert.equal(await post(handler), 409);
  assert.equal(await post(cold()), 409);
  binding.challengeId = 'd'.repeat(64);
  binding.enrollmentDigest = reviewDigest(binding, source, credentials);
  assert.equal(await post(cold()), 409);
  assert.equal(state.writes, 1);
});

test('only the exact independent folder time verifies the signed challenge and older proofs stay held', async () => {
  const { post, cold, state, binding, credentials, options } = fixture();
  assert.equal(await post(cold(), { sentDateInGMT: opensAt }), 200);
  const [registration, proof] = state.rows;
  async function verify(value) {
    const candidate = await options.readCandidate();
    const verified = verifyChallengeProof({ binding, rows: [registration, proof], candidate,
      challengeReceivedTime: value });
    assert.ok(candidate.signingKey.every(byte => !byte) && candidate.proofKey.every(byte => !byte));
    return verified;
  }
  assert.equal(await verify(challengeReceivedTime), true);
  for (const value of [undefined, null, Number(challengeReceivedTime), [challengeReceivedTime],
    '0' + challengeReceivedTime, challengeReceivedTime + '.0', challengeReceivedTime + ' ', '1e12',
    String(opensAt), String(opensAt + 499), String(opensAt + 501), String(state.at), String(expiresAt)]) {
    assert.equal(await verify(value), false);
  }
  proof.CONTENT = seal(credentials.proofKey, 'demo-mail-challenge-proof/1', operation, proof.OWNER,
    binding.enrollmentDigest, challengeReference(binding));
  assert.equal(await verify(challengeReceivedTime), false);
  assert.equal(state.writes, 1);
});

test('independent readback after restart consumes each key copy and rejects altered or transplanted proofs', async () => {
  const { post, cold, state, binding, options } = fixture();
  assert.equal(await post(cold()), 200);
  state.at = expiresAt + 1;
  const [registration, proof] = state.rows;
  const reads = state.reads;
  for (const change of [
    undefined, item => { item.proof.OWNER = randomUUID(); },
    item => { item.registration.ROWID = '3'; },
    item => { item.proof.ROWID = registration.ROWID; }, item => { item.proof.CONTENT = '0'.repeat(64); },
    item => { item.registration.CONTENT = randomBytes(384).toString('base64url'); },
    item => { item.registration.OWNER = randomUUID(); }, item => { item.candidate.signingKey.fill(1); },
    item => { item.candidate.proofKey.fill(1); }, item => { item.binding.projectId = '202'; },
    item => {
      item.binding.challengeId = 'e'.repeat(64);
      item.binding.enrollmentDigest = reviewDigest(item.binding, item.registration, item.candidate);
    },
  ]) {
    const candidate = await options.readCandidate();
    const item = { binding: { ...binding }, registration: { ...registration }, proof: { ...proof }, candidate };
    change?.(item);
    assert.equal(verifyChallengeProof({ binding: item.binding, rows: [item.proof, item.registration], candidate,
      challengeReceivedTime }), !change);
    assert.ok(candidate.signingKey.every(byte => !byte) && candidate.proofKey.every(byte => !byte));
  }
  for (const rows of [[], [registration], [proof, proof], [registration, proof, proof]]) {
    assert.equal(verifyChallengeProof({ binding, rows, candidate: await options.readCandidate(), challengeReceivedTime }), false);
  }
  assert.equal(state.reads, reads);
  assert.equal(state.writes, 1);
});

test('rejects setup, proxy drift, duplicate headers, unsigned bytes, full messages and real request references', async () => {
  const { post, cold, state } = fixture();
  const handler = cold();
  for (const edit of [req => { req.url = '/register'; }, req => { req.rawHeaders[3] = '202'; },
    req => { req.rawHeaders[5] = 'Production'; }, req => { req.rawHeaders[11] = randomBytes(32).toString('base64'); },
    req => req.rawHeaders.push('X-Hook-Secret', 'only-setup'), req => req.rawHeaders.push('Host', 'extra')]) {
    assert.equal(await post(handler, {}, edit), 409);
  }
  for (const event of [{ toAddress: 'other@example.invalid' }, { fromAddress: 'other@example.invalid' },
    { receivedTime: opensAt - 1 }, { sentDateInGMT: opensAt - 1 }, { receivedTime: state.at + 1 }, { content: 'body' },
    { subject: 'Demo internal QA request demo_' + digest('service-request', 'fictional') }]) {
    assert.equal(await post(handler, event), 409);
  }
  assert.equal(state.writes, 0);
  assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
});

test('challenge diagnostics are private, opt-in and silent before signature and exact subject match', async () => {
  const { options, state, post, cold } = fixture();
  const ordinary = cold();
  assert.equal(Object.hasOwn(ordinary, 'readDiagnostic'), false);
  assert.equal(await post(ordinary, { diagnostic: true }), 409);
  assert.equal(Object.hasOwn(ordinary, 'readDiagnostic'), false);
  assert.throws(() => createAliasChallenge({ ...options, diagnostic: () => {} }));
  const handler = createAliasChallenge({ ...options, diagnostic: true });
  assert.deepEqual(Object.keys(handler), []);
  for (const edit of [
    req => { req.url += '?diagnostic=true'; },
    req => req.rawHeaders.push('X-Hook-Secret', 'registration'),
    req => { req.rawHeaders[11] = randomBytes(32).toString('base64'); },
  ]) {
    assert.equal(await post(handler, { receivedTime: 'invalid' }, edit), 409);
    assert.equal(handler.readDiagnostic(), undefined);
  }
  assert.equal(await post(handler, { subject: 'Demo internal QA request demo_' + 'f'.repeat(64) }), 409);
  assert.equal(handler.readDiagnostic(), undefined);
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
  assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
});

test('a signed challenge retains one fixed diagnostic without accepting incompatible events or clock offsets', async () => {
  for (const [event, result] of [
    [{ content: 'excluded' }, 'fields'],
    [{ receivedTime: undefined }, 'fields'],
    [{ toAddress: 'other@example.invalid' }, 'addresses'],
    [{ receivedTime: challengeReceivedTime }, 'time_format'],
    [{ receivedTime: opensAt / 1000 }, 'time_format'],
    [{ sentDateInGMT: opensAt + 501 }, 'time_order'],
    [{ sentDateInGMT: opensAt + 7 * 3600000 }, 'time_order'],
    [{ receivedTime: opensAt + 1001 }, 'time_window'],
    [{ sentDateInGMT: opensAt - 60000 }, 'time_window'],
    [{ sentDateInGMT: opensAt - 1 }, 'before_claim'],
  ]) {
    const { options, state, post } = fixture();
    const handler = createAliasChallenge({ ...options, diagnostic: true });
    assert.equal(await post(handler, event), 409);
    assert.equal(handler.readDiagnostic(), result);
    assert.equal(await post(handler, { receivedTime: null }), 409);
    assert.equal(handler.readDiagnostic(), result);
    assert.equal(state.reads, 0);
    assert.equal(state.writes, 0);
    assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
  }
});

test('matched means the original signed challenge parsed, even if its storage proof is held', async () => {
  for (const held of [true, false]) {
    const { state, options, post } = fixture();
    if (held) state.rows.length = 0;
    const handler = createAliasChallenge({ ...options, diagnostic: true });
    assert.equal(await post(handler, { sentDateInGMT: opensAt }), held ? 409 : 200);
    assert.equal(handler.readDiagnostic(), 'matched');
    assert.equal(state.writes, held ? 0 : 1);
    assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
  }
});

test('a whole-second send stamp cannot be rounded up to a later millisecond claim', async () => {
  const { options, binding, source, credentials, state, post } = fixture();
  binding.opensAt = opensAt + 450;
  binding.enrollmentDigest = reviewDigest(binding, source, credentials);
  const handler = createAliasChallenge({ ...options, diagnostic: true });
  assert.equal(await post(handler, { sentDateInGMT: opensAt, receivedTime: opensAt + 750 }), 409);
  assert.equal(handler.readDiagnostic(), 'before_claim');
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
});

test('requires independently pinned candidate, exact enrollment and scoped SDK before any insert', async () => {
  for (const edit of [
    f => { f.source.OWNER = randomUUID(); }, f => { f.source.CONTENT = randomBytes(384).toString('base64url'); },
    f => { f.source.ROWID = '3'; },
    f => { f.credentials.signingKey = Buffer.concat([f.credentials.signingKey, Buffer.alloc(1)]); },
    f => { f.source.OPERATION_KEY = operation; }, f => f.state.rows.push({ ...f.source }), f => f.state.rows.pop(),
    f => { f.credentials.proofKey = randomBytes(32); }, f => { f.credentials.signingKey = randomBytes(48); },
    f => { f.credentials.qaMailbox = 'changed@example.invalid'; }, f => { f.binding.ruleDigest = 'e'.repeat(64); },
    f => { f.app.config.projectId = '202'; }, f => { f.app.config.environment = 'Production'; },
    f => { f.app.credential.strictScope = false; }, f => { f.app.credential.getCurrentUser = () => 'user'; },
    f => { f.state.at = expiresAt; }, f => { f.state.onRead = () => { f.state.at += 4500; }; },
    f => { f.state.onRead = () => { f.options.settings.enabled = false; }; },
  ]) {
    const f = fixture();
    edit(f);
    assert.equal(await f.post(f.cold()), 409);
    assert.equal(f.state.writes, 0);
  }
});

test('a signed arrival cannot save proof after its approval expires during login', async () => {
  const f = fixture(), save = f.options.insert;
  let attempts = 0;
  f.options.insert = async (target, row, check) => {
    assert.equal(check(), true);
    attempts++;
    f.state.at = expiresAt;
    check();
    return save(target, row);
  };
  assert.equal(await f.post(f.cold()), 409);
  assert.equal(attempts, 1);
  assert.equal(f.state.writes, 0);
  assert.equal(f.state.rows.length, 1);
});

test('unknown outcomes reconcile only the exact winner and unchanged registration, with no warm retry', async () => {
  for (const mode of ['lost', 'unknown', 'empty', 'wrong owner', 'wrong proof', 'changed source', 'expired']) {
    const f = fixture(), save = f.options.insert;
    f.options.insert = async (...args) => {
      if (mode === 'empty') throw new Error('unconfirmed');
      await save(...args);
      if (mode === 'lost') throw new Error('unconfirmed');
      if (mode === 'wrong owner') f.state.rows[1].OWNER = randomUUID();
      if (mode === 'wrong proof') f.state.rows[1].CONTENT = '0'.repeat(64);
      if (mode === 'changed source') f.source.OWNER = randomUUID();
      if (mode === 'expired') f.state.at = expiresAt;
      return 'unknown';
    };
    const handler = f.cold();
    assert.equal(await f.post(handler), ['lost', 'unknown'].includes(mode) ? 200 : 409, mode);
    assert.equal(await f.post(handler), 409);
    if (mode !== 'empty') assert.equal(await f.post(f.cold()), 409);
    assert.equal(f.state.writes, mode === 'empty' ? 0 : 1);
  }
});

test('simultaneous contenders qualify exactly one owner', async () => {
  const { state, cold, post } = fixture(), gate = Promise.withResolvers();
  state.onRead = async () => {
    if (state.reads === 2) gate.resolve();
    await gate.promise;
  };
  assert.deepEqual((await Promise.all([post(cold()), post(cold())])).sort(), [200, 409]);
  assert.equal(state.writes, 2);
  assert.equal(state.rows.length, 2);
});

test('a timed out preflight cannot acquire the proof later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, cold, post } = fixture(), entered = Promise.withResolvers(), wait = Promise.withResolvers();
  state.onRead = () => { entered.resolve(); return wait.promise; };
  const pending = post(cold());
  await entered.promise;
  t.mock.timers.tick(4500);
  assert.equal(await pending, 409);
  wait.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.writes, 0);
});

test('timeout cancels the protected read and clears late buffers before any SDK access', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, cold, post, options } = fixture();
  const entered = Promise.withResolvers(), wait = Promise.withResolvers();
  const candidate = await options.readCandidate();
  options.readCandidate = signal => {
    entered.resolve(signal);
    return wait.promise;
  };
  const pending = post(cold());
  const signal = await entered.promise;
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(4500);
  assert.equal(await pending, 409);
  assert.equal(signal.aborted, true);
  wait.resolve(candidate);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(state.keys.every(key => key.every(byte => byte === 0)));
  assert.equal(state.reads, 0);
  assert.equal(state.writes, 0);
});
