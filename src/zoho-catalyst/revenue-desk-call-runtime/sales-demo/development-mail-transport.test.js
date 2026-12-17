'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { intakeDigest, launchOperationKey } = require('../launch-catch-handoff');
const { preparePlan } = require('./evidence');
const { notifyOnce, notification } = require('./notifications');
const { createDevelopmentMailSender } = require('./development-mail-transport');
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
  return { app, env, state, row, config, build, send };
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
