'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const { catalystSender, originalMail, mailTarget, keySecret, qaMailbox, mailFrom, NOW } = require('./demo-fixture');
const { requestRow } = require('./development-mail-proof');
const { readDevelopmentProof } = require('./development-delivery-proof');
const { developmentMailKeys, developmentMailIntent, readDevelopmentDelivery,
  pinDevelopmentDelivery } = require('./development-mail');

// Substitute only the already-tested SDK transport and environment in this
// module. No mutable process settings or production transport override.
const loadWorker = compileFunction(readFileSync(require.resolve('./development-mail'), 'utf8'),
  ['module', 'require', 'process']);

const binding = { projectId: '101', poolId: '202', expiresAt: new Date(NOW - 60_000).toISOString() };
const row = { ROWID: '301', ...requestRow(binding) };
const keys = developmentMailKeys(row, binding);
const ok = data => Response.json({ status: { code: 200, description: 'success' }, data });

// Only mock HTTP and datastore edges. A POST never populates the inbox.
// Native routing, permissions and readback require independent acceptance.
function fixture() {
  const state = { at: NOW, proof: row, rows: [], posts: [], reads: [], inserts: [], queries: [] };
  const now = () => state.at;
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const config = Object.freeze({ projectId: binding.projectId, environment: 'Development' });
  const writer = { config, datastore() { assert.fail('The retrying SDK insert must not be called.'); } };
  const auditor = { config, zcql: () => ({ async executeZCQLQuery(query) {
    state.queries.push(query);
    state.onRead?.();
    return [state.proof, ...state.rows].map(item => ({ DemoVoiceEffectsV1: { ...item } }));
  } }) };
  async function insertEffectOnce(target, item) {
    state.inserts.push(item.KIND);
    assert.ok(Object.isFrozen(target) && Object.isFrozen(item));
    assert.equal(target.app, writer);
    assert.equal(target.projectId, binding.projectId);
    if (state.rows.some(r => r.OPERATION_KEY === item.OPERATION_KEY || r.CALL_KEY === item.CALL_KEY)) return 'duplicate';
    if (!state.drop) state.rows.push({ ...item, ROWID: String(302 + state.rows.length) });
    return state.onInsert?.(item) ?? 'success';
  }
  const worker = {};
  loadWorker(worker, name => name === './catalyst-effect-insert' ? { insertEffectOnce } : require(name), { env });
  const { runDevelopmentMail } = worker.exports;
  const identity = { environment: 'Development', dataCenter: 'US', expiresAt: NOW + 120000 };
  const outbound = catalystSender(identity, data => {
    state.posts.push(data);
    if (state.lost) throw new Error('unconfirmed');
    return Response.json({ status: 'success', data });
  });
  const audit = { ...identity, retries: 0, connectionId: 'audit', accountId: '200', address: qaMailbox,
    scope: 'ZohoMail.messages.READ', dedicated: true, inboxFolderId: '300', forwardingDisabled: true,
    fetch(url, init) {
      state.reads.push(init.method);
      if (!state.mailbox) return ok([]);
      if (url.endsWith('/accounts/200/messages/402/originalmessage')) {
        return ok({ messageId: '402', content: originalMail(state.mailbox) });
      }
      return ok([{ messageId: '402', subject: state.mailbox.subject, folderId: '300', fromAddress: mailFrom,
        toAddress: qaMailbox, ccAddress: 'Not Provided', receivedTime: String(NOW + 1000),
        hasAttachment: '0', hasInline: 'false' }]);
    } };
  const mail = { enabled: true, environment: 'Development', dataCenter: 'US', keySecret, mailFrom, qaMailbox,
    ...mailTarget, inboxAccountId: '200', inboxFolderId: '300', outbound, audit };
  const authority = { approved: true, projectId: binding.projectId, notBefore: NOW, expiresAt: NOW + 60000,
    messageKey: developmentMailIntent({ row, binding, mail }) };
  const run = (mode, overrides = {}) => runDevelopmentMail({ row, binding, writer, auditor, now, mail,
    authority: { ...authority, mode }, ...overrides });
  const read = (rows = state.rows) => readDevelopmentDelivery({ row, binding, rows, now, mail });
  return { state, run, read, mail, authority, writer, auditor, env };
}

test('one sterile notification, independently read inbox and separately observed office acknowledgment', async () => {
  const { state, run, read, mail } = fixture();
  assert.deepEqual(read(), { status: 'not_sent' });
  const accepted = { status: 'accepted', providerAcceptedAt: NOW };
  assert.deepEqual(await run('submit'), accepted);
  assert.deepEqual(read(), accepted);
  assert.deepEqual(state.reads, []);
  const [message] = state.posts;
  assert.match(message.content, /Synthetic Development.*\nDrains - Fictional slow drain/);
  assert.doesNotMatch(JSON.stringify(message), /Alex|Example Lane|5550109|555-0107/);
  assert.deepEqual(message.to_email, [qaMailbox]);
  assert.equal(message.html_mode, false);
  assert.match(message.subject, /^Demo internal QA request demo_[a-f0-9]{64}$/);
  state.at += 2000;
  await run('reconcile');
  assert.deepEqual(read(), accepted);
  state.mailbox = { ...message, content: 'different' };
  await run('reconcile');
  assert.deepEqual(read(), accepted);
  state.mailbox = message;
  const delivered = { ...accepted, receivedAt: NOW + 1000 };
  assert.deepEqual(await run('reconcile'), delivered);
  assert.deepEqual(read(), delivered);
  const inboxRef = JSON.parse(state.rows[2].CONTENT)[1];
  const ack = { operationKey: message.subject.split(' ').at(-1), inboxRef,
    status: 'office_acknowledged', officeRef: 'office-proof', at: NOW + 2000 };
  for (const drift of [{ inboxRef: 'wrong' }, { at: NOW }, { operationKey: 'wrong' }, { officeRef: inboxRef },
    { officeRef: 'MaIl_123' }, { officeRef: 'INBOX_456' }]) {
    await run('reconcile', { readOffice: async () => [{ ...ack, ...drift }] });
    assert.deepEqual(read(), delivered);
  }
  const acknowledged = { ...delivered, acknowledgedAt: NOW + 2000 };
  assert.deepEqual(await run('reconcile', { readOffice: async () => [ack] }), acknowledged);
  assert.deepEqual(await run('submit'), acknowledged);
  assert.deepEqual(read(), acknowledged);
  assert.deepEqual(state.inserts, ['notification', 'submission', 'inbox', 'office']);
  assert.deepEqual(state.rows.map(r => r.OPERATION_KEY), Object.values(keys));
  assert.ok(state.queries.every(query => [row.OPERATION_KEY, ...Object.values(keys)].every(key => query.includes(key))));
  assert.doesNotMatch(JSON.stringify(state.rows), /Fictional|example.invalid|office-proof/);
  const now = () => state.at;
  const tablet = { job: binding, requestId: row.ROWID, requestOwner: row.OWNER,
    deliveryDigest: pinDevelopmentDelivery({ row, binding, rows: state.rows, mail, now }) };
  const reader = { config: Object.freeze({ projectId: binding.projectId, environment: 'Development' }),
    zcql: () => ({ executeZCQLQuery(sql) {
      assert.equal(sql, state.queries[0]);
      return [row, ...state.rows].reverse().map(effect => ({ DemoVoiceEffectsV1: { ...effect } }));
    } }) };
  const proof = await readDevelopmentProof(reader, tablet, now);
  assert.deepEqual(proof.delivery, acknowledged);
  assert.deepEqual(proof.request, JSON.parse(row.CONTENT));
  assert.equal(state.posts.length, 1);
});

test('lost POST response survives restart and remains uncertain even when independent receipt is later proved', async () => {
  const { state, run, read, mail } = fixture();
  state.lost = true;
  assert.deepEqual(await run('submit'), { status: 'uncertain' });
  assert.deepEqual(await run('submit'), { status: 'uncertain' });
  state.at += 2000;
  state.mailbox = state.posts[0];
  const expected = { status: 'uncertain', receivedAt: NOW + 1000 };
  assert.deepEqual(await run('reconcile', { mail: { ...mail, outbound: undefined } }), expected);
  assert.deepEqual(read(), expected);
  assert.equal(state.posts.length, 1);
  assert.deepEqual(state.rows.map(r => r.KIND), ['notification', 'inbox']);
});

test('independent contenders and lost datastore responses produce a single winner and no automatic resend', async () => {
  const { state, run, read, mail, authority } = fixture();
  state.onInsert = () => { throw new Error('response lost'); };
  await Promise.all([run('submit'), run('submit')]);
  assert.deepEqual(read(), { status: 'accepted', providerAcceptedAt: NOW });
  const rotated = { ...mail, keySecret: keySecret + '-rotated' };
  const messageKey = developmentMailIntent({ row, binding, mail: rotated });
  assert.deepEqual(await run('submit', { mail: rotated, authority: { ...authority, mode: 'submit', messageKey } }),
    { status: 'held' });
  assert.equal(state.posts.length, 1);
  assert.equal(state.rows.length, 2);
});

test('a lost insert response needs the exact winning row and a confirmed duplicate never authorizes mail', async () => {
  for (const [outcome, drop, status] of [
    ['unknown', false, 'accepted'], ['unknown', true, 'held'], ['success', true, 'held'],
    ['duplicate', false, 'held'], ['unexpected', false, 'held'],
  ]) {
    const { state, run } = fixture();
    state.drop = drop;
    state.onInsert = () => outcome;
    assert.deepEqual(await run('submit'), status === 'accepted' ? { status, providerAcceptedAt: NOW } : { status });
    assert.deepEqual(state.inserts, status === 'accepted' ? ['notification', 'submission'] : ['notification']);
    assert.equal(state.queries.length, state.inserts.length + 1);
    assert.equal(state.posts.length, status === 'accepted' ? 1 : 0);
  }
});

test('both independent clients and the host must be pinned to the same Development target before reading', async () => {
  const { writer, auditor, env, state, run } = fixture();
  for (const config of [undefined, { ...writer.config }, Object.freeze({ ...writer.config, projectId: '999' }),
    Object.freeze({ ...writer.config, environment: 'Production' })]) {
    for (const drift of [{ writer: { ...writer, config } }, { auditor: { ...auditor, config } }]) {
      assert.deepEqual(await run('submit', drift), { status: 'held' });
    }
  }
  for (const [name, value] of Object.entries({
    ZC_SECURE: 'OVERRIDE', NODE_DEBUG: 'http', ZC_LOG_LVL: 'DEBUG', NODE_TLS_REJECT_UNAUTHORIZED: '0',
    X_ZOHO_CATALYST_REQ_RETRY: '1', X_ZOHO_CATALYST_IS_LOCAL: 'true',
    X_ZOHO_CATALYST_CONSOLE_URL: 'https://other.invalid', X_ZOHO_CATALYST_ACCOUNTS_URL: 'https://other.invalid',
  })) {
    env[name] = value;
    assert.deepEqual(await run('submit'), { status: 'held' });
    delete env[name];
  }
  for (const host of [undefined, 'Production']) {
    env.X_ZOHO_CATALYST_ENVIRONMENT = host;
    assert.deepEqual(await run('submit'), { status: 'held' });
  }
  assert.deepEqual([state.queries.length, state.inserts.length, state.posts.length], [0, 0, 0]);
});

test('a replaced target, withdrawn authority or changed environment leaves the old claim spent', async () => {
  for (const stage of ['onRead', 'onInsert']) {
    for (const change of [
      f => { f.writer.config = Object.freeze({ ...f.writer.config }); },
      f => { f.auditor.config = Object.freeze({ ...f.auditor.config }); },
      f => { f.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
      f => { f.approval.approved = false; },
      f => { f.mail.projectId = '999'; },
    ]) {
      const f = fixture();
      f.approval = { ...f.authority, mode: 'submit' };
      f.state[stage] = () => change(f);
      assert.deepEqual(await f.run('submit', { authority: f.approval }), { status: 'held' });
      assert.deepEqual(f.state.inserts, stage === 'onInsert' ? ['notification'] : []);
      assert.deepEqual([f.state.queries.length, f.state.posts.length], [1, 0]);
    }
  }
});

test('authority withdrawn while reading office evidence prevents a new acknowledgment', async () => {
  const { state, run, authority } = fixture();
  await run('submit');
  state.at += 2000;
  state.mailbox = state.posts[0];
  const approval = { ...authority, mode: 'reconcile' };
  const result = await run('reconcile', { authority: approval, readOffice: async operationKey => {
    approval.approved = false;
    return [{ operationKey, inboxRef: JSON.parse(state.rows[2].CONTENT)[1],
      status: 'office_acknowledged', officeRef: 'voice-office', at: state.at }];
  } });
  assert.deepEqual(result, { status: 'held' });
  assert.deepEqual(state.inserts, ['notification', 'submission', 'inbox']);
  assert.equal(state.posts.length, 1);
});

test('no authority, shared connections, changed binding or mismatched proof block all side effects', async () => {
  const { run, state, writer, authority, mail } = fixture();
  assert.deepEqual(readDevelopmentDelivery({ row, binding, rows: [] }), { status: 'held' });
  for (const overrides of [{ authority: null }, { auditor: writer }, { binding: { ...binding, projectId: '102' } },
    { row: { ...row, CONTENT: '{}' } }, { mail: undefined }, { mail: { ...mail, enabled: false } },
    { mail: { ...mail, environment: 'Production' } }, { mail: { ...mail, audit: mail.outbound } },
    { mail: { ...mail, audit: { ...mail.audit, forwardingDisabled: false } } },
    { mail: { ...mail, projectId: '202' } }, { mail: { ...mail, readerOnly: true } },
    { mail: { ...mail, inboxAccountId: '999' } }, { mail: { ...mail, audit: null } },
    ...[{ approved: false }, { notBefore: NOW + 1 }, { expiresAt: NOW }, { expiresAt: NOW + 7200001 },
      { messageKey: 'wrong' }, { projectId: '202' }].map(drift => ({ authority: { ...authority, mode: 'submit', ...drift } }))]) {
    assert.deepEqual(await run('submit', overrides), { status: 'held' });
  }
  for (const proof of [{ ...row, ROWID: '302' }, { ...row, CONTENT: '{}' }, { ...requestRow(binding), ROWID: row.ROWID }]) {
    state.proof = proof;
    assert.deepEqual(await run('submit'), { status: 'held' });
  }
  assert.deepEqual([state.posts.length, state.inserts.length, state.reads.length], [0, 0, 0]);
});

test('expired or conflicting ownership after the insert never authorizes a send', async () => {
  for (const moved of [false, true]) {
    const { state, run } = fixture();
    state.onInsert = () => {
      if (moved) state.at += 61000;
      else state.rows[0].OWNER = row.OWNER;
    };
    assert.deepEqual(await run('submit'), { status: 'held' });
    assert.equal(state.posts.length, 0);
  }
});

test('orphaned, duplicate and tampered delivery records cannot reach the tablet', async () => {
  const { state, read, run } = fixture();
  await run('submit');
  const [claim, sent] = state.rows;
  for (const rows of [[sent], [claim, claim], [claim, sent, sent], [claim, { ...sent, CONTENT: '[]' }],
    [claim, { ...sent, ROWID: row.ROWID }], [claim, { ...sent, BINDING: claim.BINDING }]]) {
    assert.deepEqual(read(rows), { status: 'held' });
  }
});

test('only an authenticated delivery snapshot with a claim can be pinned for the tablet', async () => {
  for (const lost of [true, false]) {
    const { state, run, mail } = fixture();
    state.lost = lost;
    const pin = (rows = state.rows, overrides = {}) => pinDevelopmentDelivery({
      row, binding, rows, mail, now: () => state.at, ...overrides,
    });
    assert.throws(() => pin());
    await run('submit');
    const digest = pin();
    assert.match(digest, /^[a-f0-9]{64}$/);
    const [claim] = state.rows;
    for (const rows of [[claim, claim], [{ ...claim, CONTENT: '[]' }], [{ ...claim, SEAL: 'f'.repeat(64) }]]) {
      assert.throws(() => pin(rows));
    }
    assert.throws(() => pin(state.rows, { row: { ...row, ROWID: '991' } }));
    assert.throws(() => pin(state.rows, { mail: { ...mail, keySecret: keySecret + '-other' } }));
    state.at += 2000;
    state.mailbox = state.posts[0];
    await run('reconcile');
    assert.notEqual(pin(), digest);
    assert.equal(pin(), pin(state.rows.toReversed()));
    const copy = structuredClone(state.rows);
    assert.equal(pin(copy, { now: () => { copy[0].CONTENT = 'changed'; return state.at; } }), pin());
    assert.throws(() => pin(copy));
    assert.equal(state.posts.length, 1);
  }
});
