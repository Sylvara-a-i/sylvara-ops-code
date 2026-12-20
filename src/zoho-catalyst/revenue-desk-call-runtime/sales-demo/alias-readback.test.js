'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { existsSync } = require('node:fs');
const { resolve } = require('node:path');
const { createHmac, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { readAliasChallengeRows, aliasReviewSlots, readAliasChallengeFromUser, aliasPrincipalRef } = require('./alias-readback');
const { registration } = require('./alias-enrollment');
const { wrapRegistration } = require('./alias-event');
const { reviewAliasChallengeSend, verifyAliasChallengeArrival } = require('./alias-review');
const { createAliasChallenge, challengeReference } = require('./alias-challenge');
const { challengeClaim } = require('./alias-challenge-send');

const TABLE = 'DemoMailEnrollmentV1';
const projectId = '101', enrollmentId = 'a'.repeat(64), at = Date.UTC(2026, 0, 1);
const slots = aliasReviewSlots(projectId, enrollmentId);
const query = 'SELECT ROWID, OPERATION_KEY, OWNER, CONTENT FROM ' + TABLE
  + " WHERE OPERATION_KEY = '" + slots.registration + "' OR OPERATION_KEY = '" + slots.claim
  + "' OR OPERATION_KEY = '" + slots.proof + "' LIMIT 4";
const rowId = i => String(1234567890123456789n + BigInt(i));
const held = { message: 'Mail challenge readback unavailable.' };

function fixture(phase = 'registration') {
  const approval = Object.freeze({ projectId, enrollmentId, readerRef: 'b'.repeat(64), writerRef: 'c'.repeat(64),
    phase, opensAt: at, expiresAt: at + 120000 });
  const rows = Object.values(slots).map((key, index) => ({ [TABLE]: { ROWID: rowId(index),
    OPERATION_KEY: key, OWNER: randomUUID(), CONTENT: index ? 'd'.repeat(64) : 's'.repeat(512) } }));
  const state = { now: at, queries: [], result: phase === 'registration' ? rows.slice(0, 1) : rows };
  const reader = { projectId, principalRef: approval.readerRef, environment: 'Development',
    table: TABLE, readOnly: true, expiresAt: at + 90000, async executeZCQLQuery(sql) {
      state.queries.push(sql);
      await state.during?.();
      return state.result;
    } };
  const settings = { enabled: true, reader, approval, now: () => state.now, timeoutMs: 1000 };
  return { state, reader, approval, settings, rows, read: () => readAliasChallengeRows(settings) };
}

const sdk = resolve(__dirname, '../functions/revenue_desk_call_gateway/node_modules/zcatalyst-sdk-node');

function reviewer(phase = 'registration') {
  const f = fixture(phase);
  const { state } = f;
  const user = { org_id: '303', user_id: '404', zuid: '505', is_confirmed: true, status: 'ACTIVE',
    role_details: { role_id: '606', role_name: 'Mail Reviewer' } };
  const approval = Object.freeze({ ...f.approval, readerRef: aliasPrincipalRef(user.zuid), writerRef: aliasPrincipalRef('707') });
  const access = Object.freeze({ tableId: '111', orgId: user.org_id, userId: user.user_id, roleId: user.role_details.role_id,
    roleName: user.role_details.role_name, revision: '8'.repeat(64), expiresAt: at + 90000 });
  const role = { role_id: access.roleId, role_name: access.roleName, project_details: { id: projectId } };
  const other = { role_id: '707', role_name: 'App User', project_details: { id: projectId } };
  const grant = { approval, access, environment: 'Development',
    table: { table_name: TABLE, table_id: access.tableId, project_id: { id: projectId } },
    permissions: [{ ...role, table_permissions: ['SELECT'] }, { ...other, table_permissions: [] }],
    scopes: [{ ...other, table_scope: 'USER' }, { ...role, table_scope: 'ORG' }] };
  const events = [];
  async function identity() {
    events.push('identity');
    await state.onUser?.();
    return structuredClone(user);
  }
  async function select(sql) {
    events.push('query');
    return f.reader.executeZCQLQuery(sql);
  }
  const app = { config: Object.freeze({ projectId, environment: 'Development' }),
    authenticateRequest() { throw new Error('no network'); },
    credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
    userManagement: () => users, zcql: () => db };
  const users = { requester: { app, send: identity }, getCurrentUser: identity };
  const db = { requester: { app, send: select }, executeZCQLQuery: select };
  const settings = { enabled: true, app, access, approval, now: f.settings.now, timeoutMs: 1000,
    async readAccess(ref, signal) {
      events.push('permissions');
      assert.deepEqual(ref, { projectId, tableId: access.tableId, enrollmentId, phase });
      assert.ok(Object.isFrozen(ref) && signal instanceof AbortSignal && !signal.aborted);
      state.signal = signal;
      await state.onAccess?.();
      return structuredClone(state.grants);
    } };
  state.grants = [grant];
  return { ...f, events, settings, app, user, grant, users, db, identity, select,
    read: () => readAliasChallengeFromUser(settings, () => !state.disabled) };
}

test('SDK 3.4.0 checks the current user on both sides of one restricted query',
  { skip: !existsSync(resolve(sdk, 'package.json')) && 'gateway SDK is not installed' }, async () => {
    const { CatalystApp } = require(resolve(sdk, 'lib/catalyst-app'));
    const f = reviewer('arrival');
    const app = new CatalystApp({ projectId, environment: 'Development', credential: {
      ...f.app.credential, getToken() { throw new Error('no network'); } } });
    Object.freeze(app.config);
    f.settings.app = app;
    app.userManagement().requester.send = async req => {
      assert.equal(req.path, '/project-user/current');
      assert.equal(req.user, 'user');
      return { data: { data: await f.identity() } };
    };
    app.zcql().requester.send = async req => {
      assert.equal(req.path, '/query');
      assert.equal(req.user, 'user');
      return { data: { data: await f.select(req.data.query) } };
    };
    const result = await f.read();
    assert.deepEqual(f.events, ['identity', 'permissions', 'query', 'identity', 'permissions']);
    assert.deepEqual(f.state.queries, [query]);
    assert.deepEqual(result, f.rows.map(entry => entry[TABLE]));
    assert.ok(Object.isFrozen(result) && result.every(Object.isFrozen) && f.state.signal.aborted);
  });

test('an unconfirmed user, a broad or missing grant and admin fallback never read the table', async () => {
  for (const change of [
    f => { f.settings.enabled = false; }, f => { f.state.disabled = true; },
    f => { f.settings.approval = Object.freeze({ ...f.settings.approval, writerRef: f.settings.approval.readerRef }); },
    f => { f.app.config = Object.freeze({ projectId, environment: 'Production' }); },
    f => { f.app.config = Object.freeze({ ...f.app.config, projectId: '909' }); },
    f => { f.app.credential.strictScope = false; }, f => { f.app.credential.getCurrentUser = () => 'admin'; },
    f => { f.app.credential.getCurrentUserType = () => 'admin'; }, f => { f.db.requester.app = {}; },
    f => { f.user.org_id = '808'; }, f => { f.user.user_id = '808'; }, f => { f.user.zuid = '707'; },
    f => { f.user.zaaid = '808'; }, f => { f.settings.readAccess = f.users.getCurrentUser; },
    f => { f.user.is_confirmed = false; }, f => { f.user.status = 'INACTIVE'; },
    f => { f.user.role_details.role_id = '808'; }, f => { f.user.role_details.role_name = 'Other'; },
    f => { f.settings.access = { ...f.settings.access }; },
    f => { f.settings.access = f.grant.access = Object.freeze({ ...f.settings.access, roleName: 'App Administrator' });
      f.user.role_details.role_name = 'App Administrator'; },
    f => { f.grant.scopes[1].table_scope = 'GLOBAL'; }, f => { f.grant.scopes[1].table_scope = 'USER'; },
    f => { f.grant.permissions[0].table_permissions.push('INSERT'); }, f => { f.grant.table.table_name = 'Other'; },
    f => { f.grant.table.table_id = '909'; }, f => { f.grant.table.project_id.id = '909'; },
    f => { f.grant.permissions[0].project_details.id = '909'; }, f => { f.grant.scopes[1].role_name = 'Different'; },
    f => { f.grant.scopes.push(f.grant.scopes[1]); }, f => { f.grant.permissions.pop(); },
    f => { f.grant.scopes[1].role_id = '808'; }, f => { f.grant.permissions[0].table_permissions = []; },
    f => { f.grant.permissions[0].extra = 'unfiltered'; }, f => { f.grant.environment = 'Production'; },
    f => { f.state.grants.push(f.grant); }, f => { f.state.grants = []; },
    f => { f.state.onAccess = () => { f.settings.readAccess = () => [f.grant]; }; },
    f => { f.state.onUser = () => { f.state.now = f.settings.access.expiresAt; }; },
  ]) {
    const f = reviewer();
    change(f);
    await assert.rejects(f.read(), held);
    assert.equal(f.state.queries.length, 0);
  }
});

test('a changed reviewer, SDK, permissions or deadline cannot release the original rows', async () => {
  for (const change of [
    f => { f.user.role_details.role_id = '909'; }, f => { f.user.zuid = '707'; },
    f => { f.grant.permissions[0].table_permissions.push('INSERT'); }, f => { f.state.grants = []; },
    f => { f.grant.scopes[1].table_scope = 'GLOBAL'; }, f => { f.grant.table.table_id = '222'; },
    f => { f.grant.access = { ...f.settings.access, revision: '9'.repeat(64) }; },
    f => { f.settings.app = { ...f.app }; }, f => { f.app.credential = { ...f.app.credential }; },
    f => { f.app.authenticateRequest = () => {}; },
    f => { f.db.executeZCQLQuery = () => []; }, f => { f.users.requester.send = () => f.user; },
    f => { f.state.onAccess = () => { f.state.now += 1000; }; },
    f => { f.state.onAccess = () => { throw new Error('private response'); }; },
    f => { f.state.onAccess = () => { f.settings.enabled = false; }; },
  ]) {
    const f = reviewer('arrival');
    f.state.during = () => change(f);
    await assert.rejects(f.read(), held);
    assert.deepEqual(f.state.queries, [query]);
  }
});

test('one timeout covers the identity, grant, query and final review, including late SDK completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of [1, 2, 3, 4, 5]) {
    const f = reviewer(), started = Promise.withResolvers(), late = Promise.withResolvers();
    // The last review must still honor the shorter independent grant.
    if (stage === 5) {
      f.settings.access = Object.freeze({ ...f.settings.access, expiresAt: at + 200 });
      f.grant.access = f.settings.access;
    }
    f.state.onUser = f.state.onAccess = f.state.during = () => {
      if (f.events.length === stage) { started.resolve(); return late.promise; }
    };
    const result = assert.rejects(f.read(), held);
    await started.promise;
    t.mock.timers.tick(stage === 5 ? 200 : 1000);
    await result;
    late.resolve();
    await new Promise(done => setImmediate(done));
    assert.equal(f.events.length, stage);
    assert.equal(f.state.queries.length, Number(stage >= 3));
    if (f.state.signal) assert.ok(f.state.signal.aborted);
  }
});

test('SDK 3.4.0 ZCQL exposes nested projected rows, preserving identifiers and excluding all other fields',
  { skip: !existsSync(resolve(sdk, 'package.json')) && 'gateway SDK is not installed' }, async () => {
    assert.equal(require(resolve(sdk, 'package.json')).version, '3.4.0');
    const { ZCQL } = require(resolve(sdk, 'lib/zcql/zcql'));
    const f = fixture('arrival');
    // Exercise the installed query method. Only the requester is synthetic.
    const requests = [];
    const client = Object.create(ZCQL.prototype);
    client.requester = { async send(req) {
      requests.push(req);
      return { data: { status: 'success', data: [...f.rows].reverse() } };
    } };
    f.reader.executeZCQLQuery = client.executeZCQLQuery.bind(client);
    const result = await f.read();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/query');
    assert.equal(requests[0].user, 'user');
    assert.deepEqual(requests[0].data, { query });
    assert.ok(Object.isFrozen(result) && result.every(Object.isFrozen));
    assert.deepEqual(result, f.rows.map(row => row[TABLE]));
    f.rows[0][TABLE].ROWID = '11';
    assert.equal(result[0].ROWID, rowId(0));
  });

test('independent registration and post-window readbacks feed the two private reviews', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const enrollment = { projectId, enrollmentId, origin: 'https://demo.development.catalystserverless.com',
    ruleDigest: 'e'.repeat(64), opensAt: at - 60000, expiresAt: at,
    wrappingKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
  const first = reviewer();
  const row = first.rows[0][TABLE];
  const source = registration(enrollment);
  assert.equal(source.operation, row.OPERATION_KEY);
  const signing = randomBytes(32).toString('base64url'), proof = randomBytes(32);
  const keySecret = randomBytes(32).toString('base64url');
  const sign = raw => createHmac('sha256', signing).update(raw).digest('base64');
  const empty = Buffer.from('{}');
  row.CONTENT = wrapRegistration(empty, ['x-hook-secret', signing, 'x-hook-signature', sign(empty)],
    publicKey, source.label(row.OWNER));
  const mailFrom = 'from@example.invalid', qaMailbox = 'to@example.invalid';
  const candidate = () => ({ signingKey: Buffer.from(signing), proofKey: Buffer.from(proof), mailFrom, qaMailbox });
  const observedRuleDigest = enrollment.ruleDigest;
  const { binding, approval } = reviewAliasChallengeSend({
    enrollment, rows: await first.read(), observedRuleDigest, privateKey, proofKey: Buffer.from(proof),
    mailFrom, qaMailbox, opensAt: at, expiresAt: at + 60000, now: at,
  }, { orgId: '201', connectionLinkName: 'synthetic', environment: 'Development', dataCenter: 'US',
    scope: 'ZohoCatalyst.email.CREATE', senderVerified: true, domainVerified: true, builtIn: true, retries: 0 }, keySecret);
  const claim = { ...challengeClaim(binding, approval.intent, keySecret, randomUUID()), ROWID: rowId(1) };
  const after = reviewer('arrival');
  after.state.now = binding.expiresAt;
  after.state.result = [{ [TABLE]: claim }, { [TABLE]: row }];
  // Reuse the signed callback to create only the proof, never an actual email.
  const verified = [{ [TABLE]: row }];
  const receive = createAliasChallenge({
    settings: { enabled: true, binding, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, timeoutMs: 1000 },
    version: '24.22.1', ready: () => true, now: () => at + 500, readCandidate: candidate,
    initialize: () => ({ config: { projectId, environment: 'Development' },
      credential: { strictScope: true, getCurrentUser: () => 'admin' },
      zcql: () => ({ executeZCQLQuery: async () => verified }) }),
    async insert(_, item) {
      const result = { [TABLE]: { ...item, ROWID: rowId(2) } };
      verified.push(result);
      after.state.result.unshift(result);
      return 'success';
    },
  });
  const raw = Buffer.from(JSON.stringify({ subject: 'Demo internal QA request ' + challengeReference(binding),
    fromAddress: mailFrom, toAddress: qaMailbox, receivedTime: at + 300 }));
  const request = Object.assign(Readable.from([raw]), { method: 'POST', url: '/arrival', rawHeaders: [
    'host', new URL(binding.origin).host, 'x-zc-projectid', projectId, 'x-zc-environment', 'Development',
    'content-type', 'application/json', 'x-hook-signature', sign(raw),
  ] });
  const response = { setHeader() {}, end() {} };
  await receive(request, response);
  assert.equal(response.statusCode, 200);
  const observed = async challengeReceivedTime => verifyAliasChallengeArrival({ binding, approval, keySecret,
    rows: await after.read(), candidate: candidate(), observedRuleDigest, challengeReceivedTime, now: after.state.now });
  assert.equal(await observed(String(at + 300)), true);
  assert.deepEqual(first.state.queries, [query]);
  assert.deepEqual(after.state.queries, [query]);
  assert.equal(await observed(), false);
  assert.equal(await observed(String(at + 301)), false);
  claim.CONTENT = 'f'.repeat(64);
  assert.equal(await observed(String(at + 300)), false);
});

test('reject disabled, broad, unverified, cross-project or expired read capabilities before querying', async () => {
  for (const change of [
    f => { f.settings.enabled = false; }, f => { f.settings.keySecret = 'unexpected'; },
    f => { f.settings.approval = { ...f.approval }; }, f => { f.settings.timeoutMs = 5001; },
    f => { f.reader.environment = 'Production'; }, f => { f.reader.projectId = '303'; },
    f => { f.reader.table = 'DifferentTable'; }, f => { f.reader.principalRef = f.approval.writerRef; },
    f => { f.reader.readOnly = false; }, f => { delete f.reader.readOnly; },
    f => { f.reader.submit = () => {}; }, f => { f.reader.expiresAt = at; }, f => { f.state.now--; },
    f => { f.settings.approval = Object.freeze({ ...f.approval, writerRef: f.approval.readerRef }); },
    f => { f.settings.approval = Object.freeze({ ...f.approval, enrollmentId: 'malformed' }); },
    f => { f.settings.approval = Object.freeze({ ...f.approval, expiresAt: at }); },
    f => { f.settings.approval = Object.freeze({ ...f.approval, phase: 'all' }); },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.read(), held);
    assert.equal(f.state.queries.length, 0);
  }
});

test('wrong response shapes, overflow, partial data or reused identities never reach review', async () => {
  for (const change of [
    rows => rows.pop(), rows => rows.push(rows[1]), rows => { rows[2] = rows[1]; },
    rows => { rows[1] = rows[1][TABLE]; }, rows => { rows[2] = { other: rows[2][TABLE] }; },
    rows => { rows[1].other = {}; }, rows => { rows[0][TABLE].extra = 'private'; },
    rows => { rows[0][TABLE].CONTENT = 'b'.repeat(64); }, rows => { rows[1][TABLE].CONTENT = ''; },
    rows => { rows[1][TABLE].ROWID = Number(rowId(1)); }, rows => { delete rows[0][TABLE].OWNER; },
    rows => { rows[1][TABLE].ROWID = rowId(0); }, rows => { rows[1][TABLE].OWNER = rows[0][TABLE].OWNER; },
    rows => { rows[1][TABLE].OPERATION_KEY = 'd'.repeat(64); }, rows => { delete rows[0]; },
  ]) {
    const f = fixture('arrival');
    change(f.rows);
    await assert.rejects(f.read(), held);
  }
  for (const select of [rows => [], rows => rows.slice(1, 2), rows => rows.slice(0, 2), rows => rows]) {
    const f = fixture();
    f.state.result = select(f.rows);
    await assert.rejects(f.read(), held);
  }
});

test('mid-read revocation, replacement, timeout or provider errors stay private and never retry', async t => {
  for (const change of [
    f => { f.reader.principalRef = f.approval.writerRef; }, f => { f.settings.enabled = false; },
    f => { f.settings.reader = { ...f.reader }; }, f => { f.settings.approval = { ...f.approval }; },
    f => { f.reader.readOnly = false; }, f => { f.reader.executeZCQLQuery = () => {}; },
    f => { f.reader.submit = () => {}; }, f => { f.settings.keySecret = 'unexpected'; },
    f => { f.reader.expiresAt++; }, f => { f.state.now = f.reader.expiresAt; },
    f => { f.state.now--; }, f => { f.state.now += 1000; }, () => { throw new Error('private provider response'); },
  ]) {
    const f = fixture();
    f.state.during = () => change(f);
    await assert.rejects(f.read(), held);
    assert.deepEqual(f.state.queries, [query]);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const late = Promise.withResolvers();
  f.state.during = () => late.promise;
  const result = assert.rejects(f.read(), held);
  t.mock.timers.tick(1000);
  await result;
  late.resolve();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(f.state.queries, [query]);
});
