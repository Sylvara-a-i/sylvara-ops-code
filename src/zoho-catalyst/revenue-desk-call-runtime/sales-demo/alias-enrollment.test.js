'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const { constants, createHash, createHmac, generateKeyPairSync, privateDecrypt, randomBytes } = require('node:crypto');
const { createEnrollment, registration } = require('./alias-enrollment');

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const opensAt = Date.UTC(2026, 0, 1);
const host = 'demo.development.catalystserverless.com';
const binding = { projectId: '101', origin: 'https://' + host, enrollmentId: 'a'.repeat(64),
  ruleDigest: 'b'.repeat(64), opensAt, expiresAt: opensAt + 300000,
  wrappingKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const operation = digest('demo-mail-registration/1', binding.projectId, binding.enrollmentId);
const query = "SELECT * FROM DemoMailEnrollmentV1 WHERE OPERATION_KEY = '" + operation + "' LIMIT 2";
const candidate = randomBytes(48).toString('base64url');

function fixture() {
  const state = { at: opensAt, binding: { ...binding }, ready: true, rows: [], queries: [], writes: [], starts: [] };
  const app = { config: { projectId: binding.projectId, environment: 'Development', projectKey: 'fixture' },
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    zcql: () => ({ async executeZCQLQuery(sql) {
      state.queries.push(sql);
      const found = state.rows.map(row => ({ DemoMailEnrollmentV1: { ...row } }));
      return state.read ? state.read(found) : found;
    } }) };
  state.app = app;
  state.worker = () => createEnrollment({ binding: state.binding, version: '24.22.1',
    now: () => state.at, ready: () => state.ready,
    initialize(req, options) {
      state.sdkHost = req;
      state.starts.push(options);
      return app;
    },
    async insert(target, row, beforeWrite) {
      state.beforePull?.(beforeWrite);
      state.writes.push(row);
      if (target.app !== app || target.projectId !== binding.projectId || !Object.isFrozen(target)
        || !Object.isFrozen(row)) throw new Error('wrong target');
      if (state.rows.length) return 'duplicate';
      if (state.reject) throw new Error(candidate);
      state.rows.push({ ...row, ROWID: '1' });
      return state.afterInsert ? state.afterInsert() : 'success';
    } });
  return state;
}

async function post(worker, { text = '{"event":"synthetic setup"}', signed = text, secret = candidate,
  extra = [], headers = {}, request = {}, setup = true } = {}) {
  const raw = Buffer.from(text);
  const fields = { host, 'x-zc-projectid': '101', 'x-zc-environment': 'Development',
    ...(setup ? { 'x-hook-secret': secret } : {}),
    'x-hook-signature': createHmac('sha256', secret).update(signed).digest('base64'),
    'content-length': String(raw.length), ...headers };
  const req = Object.assign(Readable.from([raw.subarray(0, 2), raw.subarray(2)]), {
    method: 'POST', url: '/server/demo_mail/arrival', rawHeaders: [...Object.entries(fields).flat(), ...extra],
    headers: fields, headersDistinct: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, [v]])), ...request });
  const output = [], responseHeaders = {};
  const res = { setHeader(name, value) { responseHeaders[name] = value; }, end(value) { output.push(value); } };
  await worker(req, res);
  assert.ok([200, 409].includes(res.statusCode));
  assert.deepEqual(responseHeaders, { 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  assert.deepEqual(output, [JSON.stringify({ accepted: res.statusCode === 200 })]);
  return res.statusCode;
}

test('enrollment initializes the SDK without the registration secret, signature or message stream', async () => {
  const f = fixture();
  assert.equal(await post(f.worker()), 200);
  assert.deepEqual(Object.keys(f.sdkHost), ['headers']);
  assert.deepEqual(Object.keys(f.sdkHost.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
  assert.ok(Object.isFrozen(f.sdkHost) && Object.isFrozen(f.sdkHost.headers));
  for (const request of [{ headersDistinct: {} }, { headers: { adminToken: 'unexpected' } }]) {
    const cold = fixture();
    assert.equal(await post(cold.worker(), { request }), 409);
    assert.equal(cold.starts.length, 0);
    assert.equal(cold.writes.length, 0);
  }
});

test('setup stores only a wrapped candidate, bound to the exact owner, project, rule, window and public key', async () => {
  const f = fixture();
  assert.equal(await post(f.worker()), 200);
  assert.deepEqual(f.starts, [{ scope: 'admin' }]);
  assert.deepEqual(f.queries, [query, query]);
  assert.equal(f.writes.length, 1);
  const [row] = f.writes;
  assert.deepEqual(Object.keys(row).sort(), ['CONTENT', 'OPERATION_KEY', 'OWNER']);
  assert.equal(row.OPERATION_KEY, operation);
  assert.match(row.OWNER, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.match(row.CONTENT, /^[A-Za-z0-9_-]{512}$/);
  assert.ok(!JSON.stringify(row).includes(candidate));
  const label = (scope, owner) => Buffer.from(digest('demo-mail-wrap/1', operation, owner, scope.origin,
    scope.ruleDigest, scope.opensAt, scope.expiresAt, scope.wrappingKey), 'hex');
  const unwrap = oaepLabel => privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256', oaepLabel }, Buffer.from(row.CONTENT, 'base64url'));
  const expected = label(binding, row.OWNER);
  assert.deepEqual(registration(binding).label(row.OWNER), expected);
  assert.ok(unwrap(expected).equals(Buffer.from(candidate)));
  assert.throws(() => unwrap(label(binding, 'other')));
  for (const patch of [{ ruleDigest: 'c'.repeat(64) }, { origin: 'https://other.development.catalystserverless.com' },
    { opensAt: opensAt + 1 }, { expiresAt: opensAt + 2 }]) {
    const changed = { ...binding, ...patch };
    assert.equal(registration(changed).operation, operation);
    assert.throws(() => unwrap(label(changed, row.OWNER)));
  }
  assert.throws(() => unwrap(label({ ...binding, wrappingKey: '' }, row.OWNER)));
});

test('invalid or broader scope, noncanonical keys and unsupported runtimes cannot arm enrollment', () => {
  const weak = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
  for (const patch of [{ projectId: '0101' }, { origin: 'https://demo.catalystserverless.com' },
    { origin: binding.origin + '/' }, { enrollmentId: binding.ruleDigest }, { ruleDigest: '' },
    { expiresAt: opensAt }, { expiresAt: binding.expiresAt + 1 }, { wrappingKey: binding.wrappingKey + ' ' },
    { wrappingKey: weak.export({ format: 'der', type: 'spki' }).toString('base64') }, { submit() {} }]) {
    assert.throws(() => registration({ ...binding, ...patch }));
  }
  for (const version of ['22.22.1', '24.22.0', '24.23.0-beta']) assert.throws(() => createEnrollment({ binding, version }));
});

test('invalid metadata, signatures, duplicate fields or altered bytes fail before any SDK operation', async () => {
  const f = fixture();
  const worker = f.worker();
  for (const headers of [{ host: 'other.' + host }, { 'x-zc-projectid': '102' }, { 'x-zc-environment': 'Production' },
    { 'x-hook-secret': '' }, { 'x-hook-signature': '' }, { 'content-length': '0' }]) {
    assert.equal(await post(worker, { headers }), 409);
  }
  for (const extra of [['X-Hook-Secret', candidate], ['X-Hook-Signature', 'bad'], ['Authorization', 'bad'],
    ['Cookie', 'bad'], ['content-encoding', 'gzip']]) assert.equal(await post(worker, { extra }), 409);
  for (const request of [{ url: '/arrival?test' }, { method: 'GET' }, { body: {} }, { rawBody: Buffer.alloc(0) },
    { rawTrailers: ['trailer', 'bad'] }]) assert.equal(await post(worker, { request }), 409);
  for (const invalid of [{ signed: 'different' }, { secret: 'x'.repeat(31) }, { secret: 'x'.repeat(257) },
    { text: 'x'.repeat(8193) }]) assert.equal(await post(worker, invalid), 409);
  assert.equal(f.starts.length, 0);
  assert.equal(await post(worker, { text: '', request: { url: '/arrival' } }), 200);
});

test('warm and cold replay cannot replace a winner, including a changed rule on the same slot', async () => {
  const f = fixture();
  const worker = f.worker();
  assert.equal(await post(worker), 200);
  assert.equal(await post(worker), 409);
  f.binding.ruleDigest = 'c'.repeat(64);
  assert.equal(await post(f.worker(), { secret: randomBytes(32).toString('hex') }), 409);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.queries, [query, query, query]);
});

test('simultaneous empty reads still allow only one winner across workers or on one instance', async () => {
  for (const shared of [false, true]) {
    const f = fixture();
    const gate = Promise.withResolvers();
    f.read = async found => {
      if (f.queries.length === 2) gate.resolve();
      await gate.promise;
      return found;
    };
    const first = f.worker();
    assert.deepEqual((await Promise.all([post(first), post(shared ? first : f.worker())])).sort(), [200, 409]);
    assert.equal(f.rows.length, 1);
    assert.equal(f.writes.length, shared ? 1 : 2);
  }
});

test('expiry during enrollment login prevents the first body pull and spends the attempt', async () => {
  const f = fixture();
  let attempts = 0;
  f.beforePull = check => {
    assert.equal(check(), true);
    attempts++;
    f.at = binding.expiresAt;
    check();
  };
  const worker = f.worker();
  assert.equal(await post(worker), 409);
  f.at = opensAt;
  assert.equal(await post(worker), 409);
  assert.equal(attempts, 1);
  assert.equal(f.writes.length, 0);
});

test('lost replies reconcile only the complete immutable candidate and never repeat the local attempt', async () => {
  for (const outcome of ['lost', 'unknown', 'duplicate', 'rejected', 'missing', 'multiple', 'invalid', 'OWNER', 'CONTENT',
    'OPERATION_KEY', 'ROWID']) {
    const f = fixture();
    const worker = f.worker();
    f.reject = outcome === 'rejected';
    f.afterInsert = () => {
      if (outcome === 'lost') throw new Error(candidate);
      if (outcome === 'missing') f.rows.length = 0;
      if (outcome === 'multiple') f.rows.push(f.rows[0]);
      if (Object.hasOwn(f.rows[0] ?? {}, outcome)) f.rows[0][outcome] = '';
      return ['unknown', 'duplicate', 'invalid'].includes(outcome) ? outcome : 'success';
    };
    assert.equal(await post(worker), ['lost', 'unknown'].includes(outcome) ? 200 : 409, outcome);
    assert.equal(await post(worker), 409);
    assert.equal(f.writes.length, 1);
  }
});

test('preimage, project, permission, binding and clock drift prevent insertion', async () => {
  for (const change of [
    f => { f.ready = false; }, f => { f.at--; }, f => { f.at += 4500; }, f => { f.at = binding.expiresAt; },
    f => { f.binding.ruleDigest = 'c'.repeat(64); }, f => { f.app.config = { ...f.app.config }; },
    f => { f.app.credential.strictScope = false; }, f => { f.app.credential.getCurrentUser = () => 'user'; },
    () => { throw new Error(candidate); }, () => ({}), () => [{ DemoMailEnrollmentV1: { ROWID: '1' } }],
  ]) {
    const f = fixture();
    f.read = () => change(f) ?? [];
    assert.equal(await post(f.worker()), 409);
    assert.equal(f.writes.length, 0);
  }
  for (const at of [opensAt - 1, binding.expiresAt]) {
    const f = fixture();
    f.at = at;
    assert.equal(await post(f.worker()), 409);
    assert.equal(f.starts.length, 0);
  }
});

test('the deadline cancels a pending preimage even if the clock source stalls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  f.read = () => { started.resolve(); return pending.promise; };
  const response = post(f.worker());
  await started.promise;
  t.mock.timers.tick(4500);
  assert.equal(await response, 409);
  pending.resolve([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.length, 0);
});

test('expiry or a failed read after the insert cannot acknowledge or rearm the attempt', async () => {
  for (const expiry of [false, true]) {
    const f = fixture();
    f.afterInsert = () => {
      if (expiry) f.at += 4500;
      else f.read = () => { throw new Error(candidate); };
      return 'success';
    };
    const worker = f.worker();
    assert.equal(await post(worker), 409);
    delete f.read;
    assert.equal(await post(worker), 409);
    assert.equal(f.writes.length, 1);
    assert.equal(f.rows.length, 1);
  }
});

test('private review joins the exact wrapped setup to a separate signed challenge without exposing keys', async () => {
  const { reviewAliasEnrollment } = require('./alias-review');
  const { createAliasChallenge, challengeReference, verifyChallengeProof } = require('./alias-challenge');
  const f = fixture();
  assert.equal(await post(f.worker()), 200);
  const first = f.rows[0];
  const material = { mailFrom: 'from@example.invalid', qaMailbox: 'to@example.invalid',
    signingKey: Buffer.from(candidate), proofKey: randomBytes(32) };
  const readCandidate = () => ({ ...material,
    signingKey: Buffer.from(material.signingKey), proofKey: Buffer.from(material.proofKey) });
  const review = change => {
    const proofKey = change?.proofKey ?? Buffer.from(material.proofKey);
    try {
      return reviewAliasEnrollment({ enrollment: binding, rows: f.rows, observedRuleDigest: binding.ruleDigest,
        privateKey, proofKey, mailFrom: material.mailFrom, qaMailbox: material.qaMailbox,
        opensAt: binding.expiresAt, expiresAt: binding.expiresAt + 60000, now: binding.expiresAt, ...change });
    } finally { assert.ok(proofKey.every(byte => !byte)); }
  };
  for (const change of [
    { proofKey: Buffer.alloc(32) }, { rows: [] }, { rows: [first, first] }, { rows: [{ ...first, OWNER: 'not-an-owner' }] },
    { rows: [{ ...first, CONTENT: randomBytes(384).toString('base64url') }] },
    { enrollment: { ...binding, origin: 'https://other.development.catalystserverless.com' } },
    { observedRuleDigest: 'c'.repeat(64) }, { now: binding.expiresAt - 1 }, { privateKey: publicKey },
    { expiresAt: binding.expiresAt + 60001 }, { qaMailbox: material.mailFrom }, { mailFrom: '' },
  ]) assert.throws(() => review(change), { message: 'Mail enrollment review unavailable.' });

  const pin = review();
  assert.ok(Object.isFrozen(pin));
  assert.equal(Object.keys(pin).length, 8);
  for (const value of [candidate, material.mailFrom, material.qaMailbox, first.CONTENT, binding.wrappingKey]) {
    assert.ok(!JSON.stringify(pin).includes(value));
  }
  const at = pin.opensAt + 1000;
  const settings = { enabled: true, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, binding: pin, timeoutMs: 4500 };
  const handler = createAliasChallenge({ settings, readCandidate, initialize: () => f.app,
    version: '24.22.1', now: () => at, ready: () => true,
    async insert(_, row) { f.rows.push({ ...row, ROWID: '2' }); return 'success'; } });
  const text = JSON.stringify({ fromAddress: material.mailFrom, toAddress: material.qaMailbox,
    subject: 'Demo internal QA request ' + challengeReference(pin), receivedTime: at });
  assert.equal(await post(handler, { text, setup: false, headers: { 'content-type': 'application/json' } }), 200);
  assert.equal(verifyChallengeProof({ binding: pin, rows: f.rows, candidate: readCandidate(),
    challengeReceivedTime: String(at) }), true);
  assert.throws(() => review(), { message: 'Mail enrollment review unavailable.' });
});
