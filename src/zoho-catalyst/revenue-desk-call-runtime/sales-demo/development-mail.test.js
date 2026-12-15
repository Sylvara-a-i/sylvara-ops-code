'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { keySecret, qaMailbox, mailFrom, NOW } = require('./demo-fixture');
const { requestRow } = require('./development-mail-proof');
const { developmentMailKeys, developmentMailIntent,
  readDevelopmentDelivery, runDevelopmentMail } = require('./development-mail');

const binding = { projectId: '101', poolId: '202', expiresAt: new Date(NOW - 60_000).toISOString() };
const row = { ROWID: '301', ...requestRow(binding) };
const keys = developmentMailKeys(row, binding);
const ok = data => Response.json({ status: { code: 200, description: 'success' }, data });

// Only mock HTTP and datastore edges. A POST never populates the inbox.
// Native routing, permissions and readback require independent acceptance.
function fixture() {
  const state = { at: NOW, proof: row, rows: [], posts: [], reads: [], tables: [], queries: [] };
  const now = () => state.at;
  const writer = { datastore: () => ({ table(name) {
    state.tables.push(name);
    return { async insertRow(item) {
      if (state.rows.some(r => r.OPERATION_KEY === item.OPERATION_KEY || r.CALL_KEY === item.CALL_KEY)) {
        throw new Error('duplicate');
      }
      state.rows.push({ ...item, ROWID: String(302 + state.rows.length) });
      state.onInsert?.(item);
    } };
  } }) };
  const auditor = { zcql: () => ({ async executeZCQLQuery(query) {
    state.queries.push(query);
    return [state.proof, ...state.rows].map(item => ({ DemoVoiceEffectsV1: { ...item } }));
  } }) };
  const identity = { environment: 'Development', dataCenter: 'US', expiresAt: NOW + 120000 };
  const outbound = { ...identity, connectionId: 'send', accountId: '100', address: mailFrom,
    scope: 'ZohoMail.messages.CREATE', soleRecipient: qaMailbox, fetch(url, init) {
      const body = JSON.parse(init.body);
      state.posts.push(body);
      if (state.lost) throw new Error('unconfirmed');
      return ok({ ...body, messageId: '401' });
    } };
  const audit = { ...identity, connectionId: 'audit', accountId: '200', address: qaMailbox,
    scope: 'ZohoMail.messages.READ', dedicated: true, inboxFolderId: '300', forwardingDisabled: true,
    fetch(url, init) {
      state.reads.push(init.method);
      if (!state.mailbox) return ok([]);
      if (url.endsWith('/content')) return ok({ messageId: '402', content: state.mailbox.content });
      return ok([{ messageId: '402', subject: state.mailbox.subject, folderId: '300', fromAddress: mailFrom,
        toAddress: qaMailbox, ccAddress: 'Not Provided', receivedTime: String(NOW + 1000),
        hasAttachment: '0', hasInline: 'false' }]);
    } };
  const mail = { enabled: true, environment: 'Development', dataCenter: 'US', keySecret, mailFrom, qaMailbox,
    senderAccountId: '100', inboxAccountId: '200', inboxFolderId: '300', outbound, audit };
  const authority = { approved: true, projectId: binding.projectId, notBefore: NOW, expiresAt: NOW + 60000,
    messageKey: developmentMailIntent({ row, binding, mail }) };
  const run = (mode, overrides = {}) => runDevelopmentMail({ row, binding, writer, auditor, now, mail,
    authority: { ...authority, mode }, ...overrides });
  const read = (rows = state.rows) => readDevelopmentDelivery({ row, binding, rows, now, mail });
  return { state, run, read, mail, authority, writer };
}

test('one sterile notification, independently read inbox and separately observed office acknowledgment', async () => {
  const { state, run, read } = fixture();
  assert.deepEqual(read(), { status: 'not_sent' });
  const accepted = { status: 'accepted', providerAcceptedAt: NOW };
  assert.deepEqual(await run('submit'), accepted);
  assert.deepEqual(read(), accepted);
  assert.deepEqual(state.reads, []);
  const [message] = state.posts;
  assert.match(message.content, /Synthetic Development.*\nDrains - Fictional slow drain/);
  assert.doesNotMatch(JSON.stringify(message), /Alex|Example Lane|5550109|555-0107/);
  assert.equal(message.toAddress, qaMailbox);
  assert.equal(message.mailFormat, 'plaintext');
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
  for (const drift of [{ inboxRef: 'wrong' }, { at: NOW }, { operationKey: 'wrong' }, { officeRef: inboxRef }]) {
    await run('reconcile', { readOffice: async () => [{ ...ack, ...drift }] });
    assert.deepEqual(read(), delivered);
  }
  const acknowledged = { ...delivered, acknowledgedAt: NOW + 2000 };
  assert.deepEqual(await run('reconcile', { readOffice: async () => [ack] }), acknowledged);
  assert.deepEqual(await run('submit'), acknowledged);
  assert.deepEqual(read(), acknowledged);
  assert.ok(state.tables.every(name => name === 'DemoVoiceEffectsV1'));
  assert.deepEqual(state.rows.map(r => r.OPERATION_KEY), Object.values(keys));
  assert.ok(state.queries.every(query => [row.OPERATION_KEY, ...Object.values(keys)].every(key => query.includes(key))));
  assert.doesNotMatch(JSON.stringify(state.rows), /Fictional|example.invalid|office-proof/);
  assert.equal(state.posts.length, 1);
});

test('lost POST response survives restart and remains uncertain even when independent receipt is later proved', async () => {
  const { state, run, read } = fixture();
  state.lost = true;
  assert.deepEqual(await run('submit'), { status: 'uncertain' });
  assert.deepEqual(await run('submit'), { status: 'uncertain' });
  state.at += 2000;
  state.mailbox = state.posts[0];
  const expected = { status: 'uncertain', receivedAt: NOW + 1000 };
  assert.deepEqual(await run('reconcile'), expected);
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

test('no authority, shared connections, changed binding or mismatched proof block all side effects', async () => {
  const { run, state, writer, authority, mail } = fixture();
  assert.deepEqual(readDevelopmentDelivery({ row, binding, rows: [] }), { status: 'held' });
  for (const overrides of [{ authority: null }, { auditor: writer }, { binding: { ...binding, projectId: '102' } },
    { row: { ...row, CONTENT: '{}' } }, { mail: undefined }, { mail: { ...mail, enabled: false } },
    { mail: { ...mail, environment: 'Production' } }, { mail: { ...mail, audit: mail.outbound } },
    { mail: { ...mail, audit: { ...mail.audit, forwardingDisabled: false } } },
    { mail: { ...mail, inboxAccountId: mail.senderAccountId } }, { mail: { ...mail, audit: null } },
    ...[{ approved: false }, { notBefore: NOW + 1 }, { expiresAt: NOW }, { expiresAt: NOW + 7200001 },
      { messageKey: 'wrong' }, { projectId: '202' }].map(drift => ({ authority: { ...authority, mode: 'submit', ...drift } }))]) {
    assert.deepEqual(await run('submit', overrides), { status: 'held' });
  }
  for (const proof of [{ ...row, ROWID: '302' }, { ...row, CONTENT: '{}' }, { ...requestRow(binding), ROWID: row.ROWID }]) {
    state.proof = proof;
    assert.deepEqual(await run('submit'), { status: 'held' });
  }
  assert.deepEqual([state.posts.length, state.tables.length, state.reads.length], [0, 0, 0]);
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
