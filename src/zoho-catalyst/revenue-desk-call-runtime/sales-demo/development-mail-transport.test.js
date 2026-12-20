'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { createHmac, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { intakeDigest, launchOperationKey } = require('../launch-catch-handoff');
const { preparePlan } = require('./evidence');
const { notifyOnce, notification } = require('./notifications');
const { createDevelopmentMailSender, createDevelopmentChallengeSender } = require('./development-mail-transport');
const { registration } = require('./alias-enrollment');
const { wrapRegistration, authenticateAliasEvent } = require('./alias-event');
const { reviewAliasChallengeSend, verifyAliasChallengeArrival } = require('./alias-review');
const { challengeReference, challengeScope, createAliasChallenge, verifyChallengeProof } = require('./alias-challenge');
const { company, NOW, keySecret, qaMailbox, mailFrom, mailTarget, catalystSender } = require('./demo-fixture');

const plan = preparePlan(company('a'), keySecret);
const { route } = plan;
const approval = Object.freeze({ ...mailTarget, environment: 'Development', dataCenter: 'US',
  scope: 'ZohoCatalyst.email.CREATE', connectionLinkName: 'synthetic_link', retries: 0,
  senderVerified: true, domainVerified: true, builtIn: true, mailFrom, qaMailbox,
  visitKey: route.visitKey, opensAt: route.opensAt, expiresAt: route.expiresAt });
const synthetic = 'Zoho-oauthtoken ' + 'synthetic'.repeat(3);
const winner = 'a'.repeat(64);

function setup(t) {
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const state = { at: NOW, reads: 0, posts: 0, assigned: true, winner, steps: [],
    grant: { headers: { Authorization: synthetic }, parameters: {} } };
  const app = { config: Object.freeze({ projectId: approval.projectId, environment: 'development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    connections: () => ({ async getConnectionCredentials(name) {
      state.steps.push('lookup');
      state.reads++;
      assert.equal(name, approval.connectionLinkName);
      await state.duringLookup?.();
      return state.grant;
    } }) };
  const now = () => state.at;
  const settings = { enabled: true, aliasOnly: true, approval, app, keySecret, now, timeoutMs: 500 };
  const build = (changes = {}) => createDevelopmentMailSender({ ...settings, ...changes }, {
    env, ready: () => state.ready !== false,
  });

  // Parse the real multipart body at the HTTPS boundary. No SDK, socket,
  // mailbox, or stored credential is used in these checks.
  t.mock.method(https, 'request', (url, init, receive) => {
    state.steps.push('post');
    state.posts++;
    state.postedAt = state.at;
    state.signal = init.signal;
    const request = new EventEmitter();
    request.end = body => {
      assert.equal(init.method, 'POST');
      assert.equal(init.agent, false);
      assert.equal(init.headers.Authorization, synthetic);
      assert.equal(init.headers.Environment, 'Development');
      assert.equal(init.headers['CATALYST-ORG'], approval.orgId);
      assert.equal(init.headers['Content-Length'], body.length);
      if (state.lost) return request.emit('error', new Error('synthetic transport error'));
      if (state.stalled) return;
      const sender = catalystSender({}, data => {
        state.sent = data;
        if (state.ackLost) return request.emit('error', new Error('synthetic lost acknowledgment'));
        const bytes = Buffer.from(JSON.stringify({ status: 'success', data: state.change?.(data) ?? data }));
        state.response = Object.assign(state.blockBody ? new Readable({ read() {} }) : Readable.from([bytes]),
          { statusCode: state.code ?? 200, headersDistinct: { 'content-type': [state.mime ?? 'application/json'] } });
        receive(state.response);
      });
      sender.fetch(String(url), { ...init, body }).catch(error => request.emit('error', error));
    };
    return request;
  });

  const intake = { issue: 'Slow drain', serviceAddress: '12 Fiction Lane', callbackNumber: '+12025550109' };
  const evidenceKey = 'b'.repeat(64);
  const row = { evidenceKey, conflict: 0, operationKey: launchOperationKey(keySecret, route.binding, route.journeyId),
    payloadDigest: intakeDigest(keySecret, intake, evidenceKey),
    report: JSON.stringify({ ...intake, action: 'internal_review', urgency: 'routine', callbackConfirmed: true,
      fit: 'in_area', callerName: 'Sample', summary: 'Synthetic fixture', service: 'Drains' }) };
  const ledger = { voice: { mailAvailable: () => true, transition: run => run() },
    claim(_, __, messageKey) { Object.assign(row, { messageKey, claimed: now(), status: 'pending' }); return 'token'; },
    current: () => row, active() { assert.equal(state.stopped, undefined); },
    settle(_, token, ref) { row.status = ref ? 'accepted' : 'uncertain'; row.providerRef = ref; } };
  const effects = { projectId: approval.projectId,
    async claimNotification(input) {
      if (state.claim) return null;
      state.claim = input;
      return async () => { state.steps.push('owner'); return winner; };
    },
    async verifyNotification(input) {
      state.steps.push('verify');
      assert.ok(Object.keys(state.claim).every(key => input[key] === state.claim[key]));
      return state.winner;
    },
    async commit() {} };
  const config = { keySecret, qaMailbox, mailFrom, now, timeoutMs: 500, telnyx: { effects } };
  const send = (sender = build()) => notifyOnce(plan, row, ledger, { ...config, ...sender }, {
    confirmAssignment: () => { state.steps.push('assignment'); return state.assigned; },
    confirmDispatch: () => {
      state.steps.push('assignment');
      state.duringRecheck?.();
      return state.assigned;
    },
    beforeSend: () => state.steps.push('persist'), afterSend() {} });
  return { app, env, state, row, config, build, send, now };
}

test('default off, strict immutable one-visit sender grant, no direct dispatch of a valid envelope', async t => {
  const { state, build, row, config } = setup(t);
  const packet = notification(plan, row, config);
  const options = { projectId: approval.projectId, payloadDigest: row.payloadDigest, signal: AbortSignal.timeout(500) };
  for (const sender of [createDevelopmentMailSender(), build({ enabled: 'true' }), build()]) {
    await assert.rejects(sender.submit(packet, options));
    assert.equal(sender.fetch, undefined);
    assert.equal(sender.readInbox, undefined);
  }
  assert.throws(() => build({ approval: { ...approval } }));
  for (const field of [{ aliasOnly: false }, { audit: {} }, { fetch() {} }]) assert.throws(() => build(field));
  for (const change of [{ environment: 'Production' }, { dataCenter: 'EU' }, { connectionLinkName: 'bad/path' },
    { scope: 'ZohoCatalyst.email.ALL' }, { retries: 1 }, { projectId: '902' }, { domainVerified: false },
    { senderVerified: false }, { builtIn: false }, { qaMailbox: mailFrom }, { mailFrom: 'a@b.c,other@b.c' },
    { opensAt: NOW + 1 }, { expiresAt: NOW }, { expiresAt: NOW + 900001 }, { extra: null }]) {
    assert.throws(() => build({ approval: Object.freeze({ ...approval, ...change }) }));
  }
  assert.equal(state.reads + state.posts, 0);
});

test('one durable winner gets one bounded POST, accepted only, with no inbox capability', async t => {
  const { state, row, build, send } = setup(t);
  const sender = build();
  assert.ok(Object.isFrozen(sender));
  assert.deepEqual(Object.keys(sender).sort(), ['mailAliasOnly', 'mailProjectId', 'submit']);
  await Promise.all([send(sender), send()]);
  await send();
  assert.deepEqual(state.steps, ['owner', 'assignment', 'persist', 'lookup', 'verify', 'assignment', 'post']);
  assert.equal(state.sent.from_email, mailFrom);
  assert.deepEqual(state.sent.to_email, [qaMailbox]);
  assert.equal(row.status, 'accepted');
  assert.match(row.providerRef, /^mail_[a-f0-9]{64}$/);
  assert.equal(row.inboxRef, undefined);
  assert.equal(state.signal.aborted, true);
});

test('a midsecond claim can receive the signed whole-second send time without changing either clock', async t => {
  const { state, row, send } = setup(t);
  state.at = NOW + 850;
  state.duringLookup = () => { state.at += 100; };
  t.mock.method(require('node:timers/promises'), 'setTimeout', async (ms, _, { signal }) => {
    assert.equal(signal.aborted, false);
    state.steps.push('wait ' + ms);
    state.at += ms;
  });
  await send();
  assert.equal(row.claimed, NOW + 850);
  assert.equal(state.postedAt, NOW + 1000);
  assert.deepEqual(state.steps.slice(-5), ['lookup', 'wait 50', 'verify', 'assignment', 'post']);
  const secret = randomBytes(32);
  const receivedTime = state.postedAt + 10;
  const raw = Buffer.from(JSON.stringify({ subject: state.sent.subject, fromAddress: mailFrom, toAddress: qaMailbox,
    sentDateInGMT: Math.floor(state.postedAt / 1000) * 1000, receivedTime }));
  const rawHeaders = ['x-hook-signature', createHmac('sha256', secret).update(raw).digest('base64')];
  const match = authenticateAliasEvent({ raw, rawHeaders, secret, from: mailFrom, to: qaMailbox, now: receivedTime });
  assert.deepEqual(match({ ...row, expiresAt: approval.expiresAt }), { observedAt: receivedTime });
  assert.equal(state.posts, 1);
});

test('no late alias send when the boundary cannot fit or authority changes during the wait', async t => {
  for (const fault of ['deadline', 'frozen', 'expired', 'lost owner', 'stop']) await t.test(fault, async t => {
    const { state, send, row } = setup(t);
    state.at = NOW + (fault === 'deadline' ? 500 : 850);
    const timer = t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => {
      if (fault !== 'frozen') state.at += fault === 'expired' ? 500 : ms;
      if (fault === 'lost owner') state.winner = 'd'.repeat(64);
      if (fault === 'stop') state.assigned = false;
    });
    await send();
    await send();
    assert.equal(timer.mock.callCount(), fault === 'deadline' ? 0 : 1);
    assert.equal(state.posts, 0);
    assert.equal(state.reads, 1);
    assert.equal(row.status, 'uncertain');
  });
});

test('different approval visit, envelope or sender cannot resolve a connection', async t => {
  for (const change of [{ visitKey: 'c'.repeat(64) }, { qaMailbox: 'other@example.invalid' }]) {
    const { state, row, build, send } = setup(t);
    await send(build({ approval: Object.freeze({ ...approval, ...change }) }));
    assert.equal(state.reads + state.posts, 0);
    assert.equal(row.status, 'uncertain');
  }
});

test('expired, revoked, drifted, logged or stale context after lookup cannot send', async t => {
  for (const change of [
    f => { f.state.at = approval.expiresAt; }, f => { f.state.at--; }, f => { f.state.at += 501; },
    f => { f.state.assigned = false; }, f => { f.state.stopped = true; }, f => { f.row.conflict = 1; },
    f => { f.state.winner = 'd'.repeat(64); }, f => { f.state.ready = false; },
    f => { f.env.DEBUG = '1'; }, f => { f.env.ZC_LOG_LVL = 'DEBUG'; },
    f => { f.app.config = Object.freeze({ ...f.app.config }); }, f => { f.app.credential.strictScope = false; },
  ]) {
    const f = setup(t);
    f.state.duringLookup = () => change(f);
    await f.send();
    assert.equal(f.state.reads, 1);
    assert.equal(f.state.posts, 0);
    assert.equal(f.row.status, 'uncertain');
  }
});

test('even the final assignment read may outlast a valid grant or return to a changed request', async t => {
  for (const change of [f => { f.state.at = approval.expiresAt; }, f => { f.env.DEBUG = '1'; },
    f => { f.row.payloadDigest = 'f'.repeat(64); }, f => { f.row.report += ' '; }, f => { f.row.claimed++; }]) {
    const f = setup(t);
    f.state.duringRecheck = () => change(f);
    await f.send();
    assert.equal(f.state.steps.at(-1), 'assignment');
    assert.equal(f.state.posts, 0);
    assert.equal(f.row.status, 'uncertain');
  }
});

test('an early status or media-type rejection closes even a stalled body without reading it', async t => {
  for (const change of [{ code: 429 }, { mime: 'text/html' }]) {
    const { state, row, send } = setup(t);
    Object.assign(state, change, { blockBody: true });
    await send();
    assert.equal(row.status, 'uncertain');
    assert.equal(state.posts, 1);
    assert.equal(state.response.destroyed, true);
  }
});

test('SDK response must match the verified singleton with no extra parameters or alternate headers', async t => {
  for (const grant of [{ parameters: { extra: true }, headers: { authorization: synthetic } },
    { parameters: {}, headers: { authorization: synthetic, Authorization: synthetic } },
    { parameters: {}, headers: { Authorization: 'incorrect' } }, { parameters: {}, headers: null },
    { parameters: {}, headers: { get Authorization() { throw new Error('invalid'); } } }]) {
    const { state, row, send } = setup(t);
    state.grant = grant;
    await send();
    assert.equal(row.status, 'uncertain');
    assert.equal(state.posts, 0);
  }
});

test('late lookup, lost response, redirect, missing echo or timeout spends the claim without retry', async t => {
  for (const failure of ['late', 'lost', 'redirect', 'echo', 'stalled']) {
    const { state, row, send, build } = setup(t);
    const pause = Promise.withResolvers();
    if (failure === 'late') state.duringLookup = () => pause.promise;
    if (failure === 'redirect') state.code = 307;
    if (failure === 'echo') state.change = data => ({ ...data, to_email: [] });
    state[failure] = true;
    await send(build({ timeoutMs: 50 }));
    pause.resolve();
    await new Promise(resolve => setImmediate(resolve));
    await send();
    assert.equal(row.status, 'uncertain');
    assert.equal(state.reads, 1);
    assert.equal(state.posts, failure === 'late' ? 0 : 1);
    if (state.signal) assert.equal(state.signal.aborted, true);
  }
});

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });

function challengeFixture(t) {
  const { state, now, env, app } = setup(t);
  const enrollment = { projectId: mailTarget.projectId, origin: 'https://demo.development.catalystserverless.com',
    enrollmentId: 'a'.repeat(64), ruleDigest: 'b'.repeat(64), opensAt: NOW - 300000, expiresAt: NOW,
    wrappingKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
  const source = registration(enrollment);
  const signingKey = randomBytes(36).toString('base64url');
  const proofKey = randomBytes(32);
  const signature = raw => createHmac('sha256', signingKey).update(raw).digest('base64');
  const raw = Buffer.from('{}'), owner = randomUUID();
  const row = { OPERATION_KEY: source.operation, ROWID: '1', OWNER: owner,
    CONTENT: wrapRegistration(raw, ['x-hook-secret', signingKey, 'x-hook-signature', signature(raw)],
      publicKey, source.label(owner)) };
  const rows = [{ ...row }];
  const grant = { orgId: mailTarget.orgId, connectionLinkName: 'synthetic_link', environment: 'Development',
    dataCenter: 'US', scope: 'ZohoCatalyst.email.CREATE', retries: 0,
    senderVerified: true, domainVerified: true, builtIn: true };
  const review = (secret = keySecret, change = {}, opensAt = NOW) => reviewAliasChallengeSend({ enrollment, rows: [row],
    observedRuleDigest: enrollment.ruleDigest, privateKey, proofKey: Buffer.from(proofKey), mailFrom, qaMailbox,
    opensAt, expiresAt: opensAt + 60000, now: NOW }, { ...grant, ...change }, secret);
  const reviewResult = review();
  const version = '24.22.1';
  const auditor = { config: Object.freeze({ ...app.config }), zcql: () => ({ async executeZCQLQuery(query) {
    state.steps.push('audit');
    const keys = [...query.matchAll(/OPERATION_KEY = '([a-f0-9]{64})'/g)].map(m => m[1]);
    assert.match(query, /^SELECT \* FROM DemoMailEnrollmentV1 WHERE /);
    assert.ok(query.endsWith(' LIMIT ' + (keys.length + 1)));
    const result = rows.filter(r => keys.includes(r.OPERATION_KEY)).map(r => ({ DemoMailEnrollmentV1: { ...r } }));
    await state.duringRead?.();
    return result;
  } }) };
  const settings = { ...reviewResult, enabled: true, aliasOnly: true, app, auditor, keySecret, now, timeoutMs: 500 };
  const dependencies = { env, ready: () => true, version, async insert(target, item) {
    assert.equal(target.app, app);
    assert.equal(target.projectId, enrollment.projectId);
    state.steps.push('claim');
    if (rows.some(r => r.OPERATION_KEY === item.OPERATION_KEY)) return 'duplicate';
    if (!state.discard) rows.push({ ...item, ROWID: String(rows.length + 1) });
    if (state.insertLost) throw new Error('synthetic loss');
    return 'success';
  } };
  const readCandidate = () => ({ signingKey: Buffer.from(signingKey), proofKey: Buffer.from(proofKey),
    mailFrom, qaMailbox });
  async function receive() {
    const { binding } = reviewResult;
    const listener = createAliasChallenge({ settings: { binding, enabled: true, env, timeoutMs: 500 },
      readCandidate, now, version, ready: dependencies.ready, insert: dependencies.insert,
      initialize: () => Object.assign(app, { zcql: auditor.zcql }) });
    const body = Buffer.from(JSON.stringify({ subject: state.sent.subject, receivedTime: now(),
      sentDateInGMT: Math.floor(state.postedAt / 1000) * 1000,
      fromAddress: state.sent.from_email, toAddress: state.sent.to_email[0] }));
    const request = Object.assign(Readable.from([body]), { method: 'POST', url: '/arrival', rawHeaders: [
      'host', new URL(enrollment.origin).host, 'x-zc-projectid', enrollment.projectId, 'x-zc-environment', 'Development',
      'content-type', 'application/json', 'x-hook-signature', signature(body),
    ] });
    const response = { setHeader() {}, end() {} };
    await listener(request, response);
    assert.equal(response.statusCode, 200);
    assert.equal(verifyChallengeProof({ binding, rows: [rows[0], rows[2]], candidate: readCandidate(),
      challengeReceivedTime: String(now()) }), true);
  }
  return { state, rows, settings, review, receive, readCandidate, dependencies, reusedKey: () => review(signingKey),
    cold: (change = {}) => createDevelopmentChallengeSender({ ...settings, ...change }, dependencies) };
}

test('one challenge claim survives lost insert acknowledgment, concurrent starts, restart and a new review', async t => {
  const { state, rows, settings, cold, receive, review } = challengeFixture(t);
  state.insertLost = true;
  state.at = NOW + 400;
  const one = cold(), peer = cold();
  assert.deepEqual((await Promise.all([one(), one(), peer()])).sort(), ['accepted', 'held', 'held']);
  assert.equal(rows.length, 2);
  assert.equal(state.reads, 1);
  assert.equal(state.posts, 1);
  assert.deepEqual(state.steps.slice(-3), ['lookup', 'audit', 'post']);
  assert.equal(state.sent.subject, 'Demo internal QA request ' + challengeReference(settings.binding));
  assert.deepEqual(state.sent.to_email, [qaMailbox]);
  assert.equal(state.sent.from_email, mailFrom);
  assert.match(state.sent.content, /^Synthetic delivery check only/);
  assert.doesNotMatch(JSON.stringify(rows[1]), /@|Synthetic|demo_/);
  assert.equal(await cold()(), 'held');
  const next = keySecret + '-changed';
  assert.equal(await cold({ ...review(next), keySecret: next })(), 'held');
  assert.equal(state.posts, 1);
  assert.equal(state.postedAt, NOW + 400);
  state.at = NOW + 700;
  await receive();
  assert.equal(rows.length, 3);
});

test('private three-slot review verifies signed arrival after an uncertain send without replacing the outcome', async t => {
  const { state, rows, settings, cold, receive, readCandidate } = challengeFixture(t);
  state.ackLost = true;
  state.at = NOW + 400;
  const result = await cold()();
  assert.equal(result, 'uncertain');
  state.at += 300;
  await receive();
  assert.equal(await cold()(), 'held');
  const { binding, approval } = settings;
  function verify(change) {
    const candidate = readCandidate();
    const input = { binding, approval: { ...approval }, keySecret, candidate, challengeReceivedTime: String(NOW + 700),
      observedRuleDigest: binding.ruleDigest, now: binding.expiresAt, rows: rows.map(row => ({ ...row })) };
    change(input);
    const verified = verifyAliasChallengeArrival(input);
    assert.ok(candidate.signingKey.every(byte => !byte) && candidate.proofKey.every(byte => !byte));
    return verified;
  }
  assert.equal(verify(input => input.rows.reverse()), true);
  for (const change of [
    input => { delete input.challengeReceivedTime; }, input => { input.challengeReceivedTime = String(NOW + 701); },
    input => input.rows.splice(0, 1), input => input.rows.splice(1, 1), input => input.rows.splice(2, 1),
    input => input.rows.push({ ...input.rows[1] }), input => { input.rows[1] = { ...input.rows[2] }; },
    input => { input.rows[1].ROWID = input.rows[0].ROWID; }, input => { input.rows[1].ROWID = 'invalid'; },
    input => { input.rows[1].OWNER = input.rows[2].OWNER; }, input => { input.rows[1].OWNER = randomUUID(); },
    input => { input.rows[1].OPERATION_KEY = 'f'.repeat(64); }, input => { input.rows[1].CONTENT = 'e'.repeat(64); },
    input => { input.rows[0].ROWID = '40'; }, input => { input.rows[2].CONTENT = 'b'.repeat(64); },
    input => { input.keySecret += '-wrong'; }, input => { input.candidate.proofKey.fill(1); },
    input => { input.candidate.signingKey.fill(2); }, input => { input.observedRuleDigest = 'c'.repeat(64); },
    input => { input.approval.orgId = '902'; }, input => { input.approval.expiresAt++; },
    input => { input.approval.qaMailbox = 'other@example.invalid'; }, input => { input.approval.retries = '0'; },
    input => { input.approval.intent = 'a'.repeat(64); }, input => { input.approval.extra = true; },
    input => { input.now--; },
  ]) assert.equal(verify(change), false);
  assert.equal(state.posts, 1);
  assert.equal(result, 'uncertain');
});

test('withdrawing the Mail challenge during login blocks both the claim body and the send', async t => {
  const { state, settings, rows, dependencies } = challengeFixture(t);
  const save = dependencies.insert;
  let attempts = 0;
  dependencies.insert = async (target, row, check) => {
    assert.equal(check(), true);
    attempts++;
    state.at = settings.binding.expiresAt;
    check();
    return save(target, row);
  };
  const send = createDevelopmentChallengeSender(settings, dependencies);
  assert.equal(await send(), 'held');
  assert.equal(attempts, 1);
  assert.equal(rows.length, 1);
  assert.equal(state.posts, 0);
});

test('disabled or unreviewed challenge sends cannot reach an email grant', async t => {
  const { state, settings, rows, cold, dependencies, review, reusedKey } = challengeFixture(t);
  assert.equal(createDevelopmentChallengeSender(), undefined);
  assert.equal(cold({ enabled: false }), undefined);
  assert.equal(await cold()({ subject: 'different' }), 'held');
  assert.throws(reusedKey);
  assert.throws(() => review(keySecret, {}, NOW + 1));
  assert.throws(() => cold({
    binding: Object.freeze({ ...settings.binding, opensAt: NOW + 1 }),
    approval: Object.freeze({ ...settings.approval, opensAt: NOW + 1 }),
  }));
  for (const change of [{ senderVerified: false }, { scope: 'ZohoCatalyst.email.ALL' }, { retries: 1 },
    { environment: 'Production' }, { headers: {} }, { orgId: 901 }, { connectionLinkName: 'bad path' }]) {
    assert.throws(() => review(keySecret, change));
  }
  for (const change of [{ auditor: settings.app }, { subject: 'different' }, { approval },
    { binding: { ...settings.binding } }, { binding: Object.freeze({ ...settings.binding, expiresAt: NOW + 60001 }) },
    { approval: Object.freeze({ ...settings.approval, scope: 'ZohoCatalyst.email.ALL' }) }]) {
    assert.throws(() => cold(change));
  }
  for (const change of [{ qaMailbox: 'other@example.invalid' }, { orgId: '902' },
    { connectionLinkName: 'unapproved' }, { intent: 'd'.repeat(64) }]) {
    assert.equal(await cold({ approval: Object.freeze({ ...settings.approval, ...change }) })(), 'held');
  }
  for (const change of [{ challengeId: 'e'.repeat(64) }, { ruleDigest: 'f'.repeat(64) }]) {
    assert.equal(await cold({ binding: Object.freeze({ ...settings.binding, ...change }) })(), 'held');
  }
  rows[0].OWNER = randomUUID();
  assert.equal(await cold()(), 'held');
  assert.equal(rows.length, 1);
  dependencies.version = '24.22.0';
  assert.throws(() => cold());
  assert.equal(state.reads + state.posts, 0);
});

test('claim drift, proof, deadline and withdrawal hold the original challenge before dispatch', async t => {
  for (const change of [
    f => { f.rows[1].CONTENT = 'a'.repeat(64); }, f => { f.rows[1].ROWID = '3'; },
    f => { f.rows[0].OWNER = randomUUID(); }, f => { f.settings.auditor.config = { ...f.settings.auditor.config }; },
    f => { f.settings.enabled = false; }, f => { f.state.at += 60000; },
    f => { f.rows.push({ ...f.rows[0], OPERATION_KEY: challengeScope(f.settings.binding).operation }); },
  ]) {
    const f = challengeFixture(t);
    f.state.duringLookup = () => change(f);
    const send = createDevelopmentChallengeSender(f.settings, f.dependencies);
    assert.equal(await send(), 'held');
    assert.equal(f.state.reads, 1);
    assert.equal(f.state.posts, 0);
  }
});

test('a late challenge preflight cannot reserve a send after timeout', async t => {
  const { state, rows, cold } = challengeFixture(t);
  const late = Promise.withResolvers();
  state.duringRead = () => late.promise;
  assert.equal(await cold({ timeoutMs: 20 })(), 'held');
  late.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.length, 1);
  assert.deepEqual(state.steps, ['audit']);
});

test('unreadable claim, timeout and lost response never result in a second send or a receipt', async t => {
  for (const failure of ['discard', 'timeout', 'lost', 'echo']) {
    const { state, cold, rows } = challengeFixture(t);
    const late = Promise.withResolvers();
    if (failure === 'timeout') state.duringLookup = () => late.promise;
    if (failure === 'echo') state.change = data => ({ ...data, to_email: [] });
    state[failure] = true;
    const attempted = ['lost', 'echo'].includes(failure);
    assert.equal(await cold({ timeoutMs: 80 })(), attempted ? 'uncertain' : 'held');
    late.resolve();
    await new Promise(resolve => setImmediate(resolve));
    if (failure !== 'discard') assert.equal(await cold()(), 'held');
    assert.equal(rows.length, failure === 'discard' ? 1 : 2);
    assert.equal(state.posts, Number(attempted));
  }
});
