'use strict';

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const test = require('node:test');
const { compileFunction } = require('node:vm');
const { fixture } = require('../direct-voice/test-fixture');
const { deliveryVisit } = require('../direct-voice/visit');
const { qualifiedAlias, devOrigin, qaMailbox, mailFrom } = require('./demo-fixture');

const load = compileFunction(readFileSync(require.resolve('./development-direct-arrival-entry'), 'utf8'),
  ['module', 'require', 'process', 'Date']);
const binding = Object.freeze({ projectId: '101', origin: devOrigin, sourceRevision: '1'.repeat(40) });

async function delivered(id = 'a', db, options) {
  const f = fixture(id, db, options);
  if (id === 'a') await f.corrected();
  else {
    const call = { service: 'Water heaters', service_address: '22 Example Street 00012',
      zip: '00012', issue: 'No hot water' };
    await f.connect();
    f.state.at += 3000;
    assert.equal(await f.tool(1, false, { ...call, callback_confirmed: false }), 'received');
    f.state.at += 7000;
    assert.equal(await f.tool(2, true, call), 'received');
    f.state.at += 10000;
  }
  await f.hangup();
  await f.close();
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  return f;
}

// Only deployment, SDK initialization and the insert transport are replaced.
// The enrollment challenge, signed bytes, visit and effect rows are real fixtures.
async function mount(f, alias = undefined) {
  const { qualification, candidate, query, read, rows } = alias ?? await qualifiedAlias(qaMailbox);
  const { enabled, now, mode, ...settings } = f.delivery;
  const { release } = deliveryVisit(settings);
  const credential = role => ({ strictScope: true, getCurrentUser: () => role, getCurrentUserType: () => role });
  const state = { ready: true, initialized: 0, enrolled: 0, writes: 0 };
  const effectAuditor = { ...f.db.options.auditor, credential: credential('user') };
  const enrollmentAuditor = { config: effectAuditor.config, credential: credential('user'),
    zcql: () => ({ executeZCQLQuery(sql) {
      assert.equal(sql, query);
      state.enrolled++;
      state.duringEnrollment?.();
      return read();
    } }) };
  Object.freeze(qualification.binding);
  const source = Object.freeze({ ...settings, origin: binding.origin, sourceRevision: binding.sourceRevision,
    release, effectAuditor, enrollmentAuditor,
    qualification: Object.freeze(qualification), separateKeys: Object.freeze([]) });
  const env = { SYLVARA_DIRECT_ARRIVAL: 'enabled', X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const versions = { node: '24.24.0' };
  const sdk = { initialize(invocation, scope) {
    state.initialized++;
    assert.deepEqual(scope, { scope: 'admin' });
    assert.deepEqual(Object.keys(invocation.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
    state.writer = { config: { projectId: '101', environment: 'development', projectKey: 'synthetic' },
      credential: credential('admin'), authenticateRequest() {}, datastore() {} };
    return state.writer;
  } };
  function resolve(name) {
    if (name === './development-private-source') return { loadPrivateSource(target) {
      assert.equal(target, 'demo_direct_arrival');
      return { binding, host: Object.freeze({ resolveDirectArrival(...args) {
        assert.equal(args.length, 0);
        return state.source ?? source;
      } }) };
    } };
    if (name === './catalyst-insert') return { developmentSdkReady: () => state.ready };
    if (name === 'zcatalyst-sdk-node') return sdk;
    if (name === './catalyst-effect-insert') return { async insertEffectOnce(writer, row, beforeWrite, confirmAlias) {
      assert.equal(writer.app, state.writer);
      assert.equal(row.KIND, 'alias_arrival');
      await state.beforeWrite?.();
      assert.equal(beforeWrite(), true);
      assert.equal(await confirmAlias(), true);
      assert.equal(beforeWrite(), true);
      state.writes++;
      const result = await f.db.insert(f.db.options.writer, row);
      state.afterWrite?.();
      return result;
    } };
    return require(name);
  }
  function sign(message = f.state.messages[0], receivedTime = now()) {
    const raw = Buffer.from(JSON.stringify({ fromAddress: mailFrom, toAddress: qaMailbox,
      subject: 'Demo internal QA request ' + message.operationKey, receivedTime }));
    const signature = createHmac('sha256', candidate.signingKey).update(raw).digest('base64');
    return { raw, signature };
  }
  async function post(event = sign(), url = '/arrival') {
    const entry = {};
    load(entry, resolve, { env, versions }, { now });
    const headers = { host: new URL(devOrigin).host, 'x-zc-environment': 'development', 'x-zc-projectid': '101',
      'content-type': 'application/json', 'x-hook-signature': event.signature };
    const req = Object.assign(Readable.from([event.raw]), { headers, method: 'POST', url,
      rawHeaders: Object.entries(headers).flat(),
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])) });
    state.request = req;
    state.prepare?.(req);
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, end(body) { this.body = body; } };
    await entry.exports(req, res);
    assert.ok([200, 409].includes(res.statusCode));
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.body, JSON.stringify({ accepted: res.statusCode === 200 }));
    return res.statusCode;
  }
  return { state, source, env, versions, post, sign, rows, candidate };
}

test('the signed original alias records one exact arrival across both callback paths and a cold replay', async () => {
  const f = await delivered();
  const { post, sign, state } = await mount(f);
  const at = ++f.state.at;
  const event = sign();
  assert.equal(await post(event, '/server/demo_mail/arrival'), 200);
  assert.equal(await post(event), 200);
  assert.equal(state.writes, 1);
  assert.equal(f.count('alias_arrival'), 1);
  const { delivery } = await f.read();
  assert.equal(delivery.sylvaraObservedAt, at);
  assert.equal(delivery.receivedAt, undefined);
  ++f.state.at;
  assert.equal(await post(), 409);
  assert.equal(state.writes, 1);
  assert.equal(f.state.messages.length, 1);
});

test('only the enabled, reviewed Development source and original callback host can open the writer', async () => {
  const f = await delivered();
  const { post, state, env, versions, source } = await mount(f);
  for (const [target, key, value] of [
    [env, 'SYLVARA_DIRECT_ARRIVAL', 'true'], [env, 'X_ZOHO_CATALYST_ENVIRONMENT', 'Production'],
    [versions, 'node', '24.22.0'], [state, 'ready', false],
  ]) {
    const original = target[key];
    target[key] = value;
    assert.equal(await post(), 409);
    target[key] = original;
  }
  assert.equal(await post(undefined, '/server/demo_direct_arrival/arrival'), 409);
  state.prepare = req => {
    req.headers.host = 'other.development.catalystserverless.com';
    req.headersDistinct.host = [req.headers.host];
  };
  assert.equal(await post(), 409);
  state.prepare = req => req.headersDistinct['x-zc-projectid'].push('101');
  assert.equal(await post(), 409);
  state.prepare = req => req.rawHeaders.push('host', req.headers.host);
  assert.equal(await post(), 409);
  state.prepare = null;
  for (const patch of [{ release: 'b'.repeat(64) }, { sourceRevision: '2'.repeat(40) },
    { selector: { ...source.selector, projectId: '102' } }, { origin: 'https://example.invalid' },
    { qualification: source.qualification.binding }, { separateKeys: [] }, { writer: {} }, { submit() {} },
    { readInbox() {} }, { carrier: {} }, { readConfirmation: source.readApproval }]) {
    state.source = Object.freeze({ ...source, ...patch });
    assert.equal(await post(), 409);
  }
  assert.equal(state.initialized, 0);
  assert.equal(state.writes, 0);
});

test('bad signatures and unqualified or reused enrollment material fail before request lookup', async () => {
  const f = await delivered();
  const { post, sign, state, source, rows, candidate } = await mount(f);
  const initial = f.db.state.reads;
  const event = sign();
  assert.equal(await post({ ...event, raw: Buffer.concat([event.raw, Buffer.from(' ')]) }), 409);
  assert.equal(state.enrolled, 0);
  state.source = Object.freeze({ ...source, separateKeys: Object.freeze([candidate.signingKey]) });
  assert.equal(await post(), 409);
  state.source = source;
  rows.pop();
  assert.equal(await post(), 409);
  assert.equal(state.enrolled, 1);
  assert.equal(f.db.state.reads, initial);
  assert.equal(state.writes, 0);
});

test('a revoked, stopped or expired visit never accepts a signed callback', async () => {
  const f = await delivered();
  const { post, state } = await mount(f);
  f.state.approval = false;
  assert.equal(await post(), 409);
  f.state.approval = true;
  f.state.active = false;
  assert.equal(await post(), 409);
  f.state.active = true;
  f.state.at = f.delivery.source.route.expiresAt;
  assert.equal(await post(), 409);
  assert.equal(state.writes, 0);
});

test('a late authenticated event from A cannot create or replace the receipt for B on the same alias', async () => {
  const alias = await qualifiedAlias(qaMailbox);
  const a = await delivered();
  const prior = await mount(a, alias);
  const event = prior.sign();
  const b = await delivered('b', a.db, { laterVisit: 40000 });
  prior.state.beforeWrite = () => { a.state.head = b.scope.revision; };
  assert.equal(await prior.post(event), 409);
  assert.equal(a.state.head, b.scope.revision);
  assert.equal(prior.state.writes, 0);
  const { post, sign, state } = await mount(b, alias);
  assert.equal(await prior.post(event), 409);
  assert.equal(await post(event), 409);
  const delayed = sign(a.state.messages[0]);
  assert.equal(await post(delayed), 409);
  assert.equal(state.enrolled, 2);
  assert.equal(b.count('alias_arrival'), 0);
  assert.equal(await post(), 200);
  const before = await b.read();
  assert.equal(before.delivery.sylvaraObservedAt, b.state.at);
  assert.equal(await post(delayed), 409);
  assert.deepEqual(await b.read(), before);
  assert.equal(b.count('alias_arrival'), 1);
  assert.equal(state.writes, 1);
});

test('losing any reader or the invocation during enrollment or final SDK authentication prevents the insert', async () => {
  const f = await delivered();
  const { post, source, state } = await mount(f);
  const { enrollmentAuditor, effectAuditor, reader } = source;
  for (const other of [effectAuditor, reader]) {
    state.source = Object.freeze({ ...source, enrollmentAuditor: { ...enrollmentAuditor, credential: other.credential } });
    assert.equal(await post(), 409);
  }
  state.source = source;
  assert.equal(state.enrolled, 0);
  state.duringEnrollment = () => { reader.credential.strictScope = false; };
  assert.equal(await post(), 409);
  reader.credential.strictScope = true;
  state.duringEnrollment = null;
  let attempts = 0;
  for (const change of [
    () => { state.writer.credential = { ...state.writer.credential }; },
    () => { state.request.headers['x-zc-projectid'] = '102'; },
    () => { state.request.rawHeaders.push('host', state.request.headers.host); },
    () => { state.request.emit('aborted'); },
    ...[reader, effectAuditor, enrollmentAuditor].map(client => () => { client.credential = { ...client.credential }; }),
  ]) {
    state.beforeWrite = () => { attempts++; change(); };
    assert.equal(await post(), 409);
  }
  assert.equal(attempts, 7);
  assert.equal(state.writes, 0);
  assert.equal(f.count('alias_arrival'), 0);
});

test('Stop during SDK authentication blocks the original alias receipt', async () => {
  const f = await delivered();
  const { post, state } = await mount(f);
  state.beforeWrite = () => { f.state.active = false; };
  assert.equal(await post(), 409);
  assert.equal(f.state.active, false);
  assert.equal(state.writes, 0);
  assert.equal(f.count('alias_arrival'), 0);
});

test('the final mail and visit reads cannot release a changed winner or a stopped visit', async () => {
  for (const change of ['winner', 'visit']) {
    const f = await delivered();
    const { post, state } = await mount(f);
    const [key] = [...f.db.rows].find(([, row]) => row.KIND === 'notification');
    state.beforeWrite = () => {
      if (change === 'winner') f.db.rows.delete(key);
      else f.db.state.onNotificationRead = () => { f.state.active = false; };
    };
    assert.equal(await post(), 409);
    assert.equal(state.writes, 0);
    assert.equal(f.count('alias_arrival'), 0);
    if (change === 'visit') assert.equal(f.state.active, false);
  }
});

test('a changed invocation after insert or at response holds acknowledgement and never repeats a write', async () => {
  const f = await delivered();
  const { post, state } = await mount(f);
  state.afterWrite = () => { state.writer.credential.strictScope = false; };
  assert.equal(await post(), 409);
  assert.equal(state.writes, 1);
  state.afterWrite = null;
  state.prepare = req => {
    const remove = req.removeListener;
    req.removeListener = function (name, callback) {
      if (name === 'aborted' && req.readableEnded) state.writer.credential.strictScope = false;
      return remove.call(this, name, callback);
    };
  };
  assert.equal(await post(), 409);
  state.prepare = null;
  assert.equal(await post(), 200);
  assert.equal(state.writes, 1);
});
