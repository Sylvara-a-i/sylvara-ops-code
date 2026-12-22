'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const test = require('node:test');
const { demoEffects, mailboxSettings, company, NOW, keySecret, mailFrom, qaMailbox, finalNumber,
  qualifiedAlias, devOrigin } = require('./demo-fixture');
const { createDirectDelivery } = require('./direct-delivery');
const { takeAliasDispatch } = require('./notifications');
const { createZohoMailAdapter } = require('./zoho-mail');
const { createAliasEffects, createEffectRows } = require('./catalyst-effects');
const { authenticateAliasEvent } = require('./alias-event');
const { renderTablet } = require('./development-tablet');
const { preparePlan } = require('./evidence');
const { intake } = require('./telnyx-intake');
const { launchOperationKey, intakeDigest } = require('../launch-catch-handoff');

const offline = Object.freeze({ offline: true });

async function fixture(mode = 'alias', change = {}) {
  const db = demoEffects();
  const plan = preparePlan(company('a'), keySecret);
  const { route } = plan;
  const key = randomBytes(32);
  const operationKey = launchOperationKey(keySecret, route.binding, route.journeyId);
  const evidenceKey = 'a'.repeat(64);
  const facts = intake(plan, { caller_name: 'Alex Sample', customer_type: 'new', callback_number: finalNumber,
    callback_confirmed: true, service_address: '15 Fiction Lane 00010', zip: '00010', service: 'Drains',
    issue: 'Slow drain', urgency: 'routine', summary: 'Fictional visit', requested_action: 'callback',
    sensitive_data_detected: false, ...change });
  const { issue, callbackNumber, serviceAddress } = facts;
  const row = { operationKey, callKey: 'call_' + 'b'.repeat(64), evidenceKey, hangupAt: NOW + 2000,
    report: JSON.stringify({ ...facts, callbackConfirmed: true, confirmedAt: NOW + 1000 }),
    payloadDigest: intakeDigest(keySecret, { issue, callbackNumber, serviceAddress }, evidenceKey) };
  await db.store.commit('request', operationKey, row.payloadDigest, row.report);
  const state = { at: NOW + 3000, submitted: [], active: true };
  const now = () => state.at;
  const config = { enabled: true, mode, now, keySecret, qaMailbox, mailFrom, timeoutMs: 1500,
    confirmCurrent: (p, r) => state.active && p === plan && r === row };
  const read = (changes = {}) => createDirectDelivery({ ...config, effects: db.alias(false), ...changes }).read;
  const sender = (changes = {}) => createDirectDelivery({ ...config, effects: db.open(),
    async submit(packet, options) {
      const guard = takeAliasDispatch(packet, options, route.visitKey);
      await state.beforeDispatch?.();
      await guard(options.signal);
      state.submitted.push(packet.message);
      state.at += 20;
      if (state.lost) throw new Error('Uncertain submission');
      return { operationKey, messageKey: packet.messageKey, status: state.rejected ? 'rejected' : 'accepted',
        receiptRef: 'synthetic-reply' };
    }, ...changes }, offline);
  const receiver = () => createDirectDelivery({ ...config, effects: db.alias(true),
    authenticateArrival: (raw, rawHeaders) => authenticateAliasEvent({ raw, rawHeaders, secret: key,
      from: mailFrom, to: qaMailbox, now: now() }) }, offline);
  function receive(change = {}, valid = true) {
    const raw = Buffer.from(JSON.stringify({ fromAddress: mailFrom, toAddress: qaMailbox,
      receivedTime: now(), subject: 'Demo internal QA request ' + operationKey, ...change }));
    const signature = createHmac('sha256', valid ? key : randomBytes(32)).update(raw).digest('base64');
    return receiver().receive(plan, row, raw, ['x-hook-signature', signature]);
  }
  function dedicated(change = {}) {
    const { projectId, orgId, inboxAccountId, inboxFolderId, audit } = mailboxSettings({ state, config }, true);
    return { projectId, orgId, mailFrom, qaMailbox, inboxAccountId, inboxFolderId, audit, ...change };
  }
  function reconcile(changes = {}) {
    return createDirectDelivery({ ...config, effects: db.open(), readInbox: dedicated(), ...changes })
      .observeInbox(plan, row);
  }
  const count = kind => [...db.rows.values()].filter(item => item.KIND === kind).length;
  return { config, sender, read, receive, reconcile, dedicated, db, row, plan, state, now, count };
}

test('a phone-only display rejects any Mail role and a partial notification history even on final readback', async () => {
  const { config, row, plan, db, state } = await fixture();
  const settings = { ...config, mode: 'qualification', mailFrom: undefined, qaMailbox: undefined, effects: db.alias(false) };
  const make = extra => createDirectDelivery({ ...settings, ...extra }, offline);
  for (const extra of [{ mailFrom }, { qaMailbox }, { submit: assert.fail, effects: db.open() },
    { readInbox: assert.fail, effects: db.open() }, { authenticateArrival: assert.fail, effects: db.alias(true) }]) {
    assert.throws(() => make(extra));
  }
  const { read } = make();
  const { digest } = createEffectRows(keySecret);
  for (const kind of ['notification', 'submission', 'inbox', 'office', 'alias_arrival']) {
    const result = await read(plan, row);
    assert.deepEqual(result.delivery, { status: 'not_sent' });
    const key = digest('operation', kind, row.operationKey);
    db.rows.set(key, { OPERATION_KEY: key });
    await assert.rejects(read.recheck(result.request, AbortSignal.timeout(1500)), kind);
    await assert.rejects(read(plan, row), kind);
    db.rows.delete(key);
  }
  db.state.outcomesUnavailable = true;
  await assert.rejects(read(plan, row));
  assert.equal(state.submitted.length, 0);
});

test('the direct adapter is disabled by default and keeps its reader, sender and listener separate', async () => {
  const { db, config, sender } = await fixture();
  assert.equal(createDirectDelivery(), undefined);
  assert.equal(createDirectDelivery({ enabled: 'true' }), undefined);
  assert.deepEqual(Object.keys(sender()), ['dispatch']);
  assert.deepEqual(Object.keys(createDirectDelivery({ ...config, effects: db.alias(false) })), ['read']);
  for (const invalid of [{ effects: db.open() }, { effects: db.alias(true) },
    { effects: db.alias(false), authenticateArrival() {} }, { effects: db.alias(true), submit() {}, authenticateArrival() {} },
    { effects: db.open(), readInbox() {} }, { effects: db.alias(false), unknown: true }]) {
    assert.throws(() => createDirectDelivery({ ...config, ...invalid }));
  }
});

test('managed workers reject bare transport functions, even a valid unguarded Mail adapter', async () => {
  const { db, config, state } = await fixture();
  const { submit, readInbox } = createZohoMailAdapter(mailboxSettings({ state, config }, false));
  for (const role of [{ submit }, { mode: 'dedicated', readInbox },
    { authenticateArrival: () => () => ({ observedAt: NOW }), effects: db.alias(true) }]) {
    assert.throws(() => createDirectDelivery({ ...config, effects: db.open(), ...role }));
  }
  assert.throws(() => createDirectDelivery({ ...config, effects: db.open(), submit,
    mailFrom: 'sender@example.org' }, offline));
  assert.throws(() => createDirectDelivery({ ...config, effects: createAliasEffects(db.options),
    authenticateArrival() {} }, offline));
  assert.equal(state.submitted.length, 0);
  assert.equal(db.state.attempts.includes('notification'), false);
});

test('a mismatched dedicated reader cannot reserve a slot or start an inbox lookup', async () => {
  const { plan, row, config, db, sender, dedicated, count } = await fixture('dedicated');
  await sender().dispatch(plan, row);
  let reads = 0;
  const grant = dedicated();
  grant.audit.fetch = () => { reads++; };
  const build = readInbox => createDirectDelivery({ ...config, effects: db.open(), readInbox });
  for (const patch of [{ projectId: '102' }, { mailFrom: 'other@example.invalid' },
    { qaMailbox: 'other@example.invalid' }, { inboxFolderId: '501' }, { inboxAccountId: '201' }]) {
    assert.throws(() => build({ ...grant, ...patch }));
  }
  const observer = build(grant);
  grant.audit.address = 'other@example.invalid';
  await assert.rejects(observer.observeInbox(plan, row));
  assert.equal(reads, 0);
  assert.equal(count('inbox_check'), 0);
});

test('only the current reviewed alias on this project can authenticate before loading the request', async () => {
  const { plan, row, config, db, sender, count, state } = await fixture();
  await sender().dispatch(plan, row);
  let loaded = 0;
  async function listener(recipient) {
    const { qualification, query, read, candidate } = await qualifiedAlias(recipient);
    const auditor = { config: db.options.auditor.config, zcql: () => ({ executeZCQLQuery(sql) {
      assert.equal(sql, query);
      return read();
    } }) };
    const authenticateArrival = { qualification, auditor, separateKeys: [randomBytes(32)] };
    const settings = { ...config, origin: devOrigin, effects: db.alias(true), authenticateArrival };
    const worker = createDirectDelivery(settings);
    const raw = Buffer.from(JSON.stringify({ fromAddress: mailFrom, toAddress: recipient,
      subject: 'Demo internal QA request ' + row.operationKey, receivedTime: state.at }));
    const signature = createHmac('sha256', candidate.signingKey).update(raw).digest('base64');
    const receive = (host = new URL(devOrigin).host, project = '101') => worker.receive(plan,
      async signal => { signal.throwIfAborted(); loaded++; return row; }, raw,
      ['host', host, 'x-zc-projectid', project, 'x-zc-environment', 'Development',
        'content-type', 'application/json', 'x-hook-signature', signature]);
    return { settings, qualification, receive };
  }
  const other = await listener('other@example.invalid');
  await assert.rejects(other.receive());
  const { settings, qualification, receive } = await listener(qaMailbox);
  assert.throws(() => createDirectDelivery({ ...settings, origin: 'https://other.development.catalystserverless.com' }));
  await assert.rejects(receive('other.development.catalystserverless.com'));
  await assert.rejects(receive(undefined, '102'));
  const { auditor } = settings.authenticateArrival;
  const original = auditor.zcql;
  auditor.zcql = () => original();
  await assert.rejects(receive());
  auditor.zcql = original;
  assert.equal(loaded, 0);
  let checks = 0;
  db.state.onNotificationRead = () => {
    if (++checks === 2) qualification.observedRuleDigest = 'a'.repeat(64);
  };
  await assert.rejects(receive());
  assert.equal(count('alias_arrival'), 0);
  assert.equal(loaded, 1);
  qualification.observedRuleDigest = qualification.binding.ruleDigest;
  assert.equal(await receive(), state.at);
  assert.equal(count('alias_arrival'), 1);
});

test('two overlapping workers, lost insert replies, signed alias arrival and cold projection stay on the assigned visit', async () => {
  const { db, config, read, sender, receive, row, plan, state, count } = await fixture();
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'held', aliasCheckpointMissing: true });
  let entered, release;
  const reserved = new Promise(resolve => { entered = resolve; });
  db.state.pauseAction = 'notification';
  db.state.pauseCommand = () => new Promise(resolve => { release = resolve; entered(); });
  const sending = sender().dispatch(plan, row);
  await reserved;
  try {
    assert.equal(await sender().dispatch(plan, row), 'replay');
    assert.equal(state.submitted.length, 0);
  } finally { release(); }
  db.state.lose = true;
  assert.equal(await sending, 'accepted');
  assert.equal(state.submitted.length, 1);
  assert.ok(state.submitted[0].content.includes(finalNumber));
  assert.deepEqual(state.submitted[0].to_email, [qaMailbox]);
  const waiting = await read()(plan, row);
  assert.deepEqual(waiting.delivery, { status: 'accepted', providerAcceptedAt: state.at, aliasOnly: true });
  state.at += 80;
  assert.equal(await receive(), state.at);
  assert.equal(await receive(), state.at);
  assert.equal(await sender().dispatch(plan, row), 'replay');
  assert.deepEqual(['request', 'notification', 'submission', 'alias_arrival'].map(count), [1, 1, 1, 1]);
  const result = await read()(plan, row);
  assert.equal(result.delivery.sylvaraObservedAt, state.at);
  assert.equal(result.delivery.receivedAt, undefined);
  const display = renderTablet({ ...result, assignment: 'linked', page: 'display', now: state.at,
    visit: { companyName: plan.companyName, expiresAt: plan.route.expiresAt } });
  for (const value of [finalNumber, '15 Fiction Lane 00010', 'Slow drain', 'Received by Sylvara',
    'Demo mailbox only', 'Office acknowledgment', 'Unconfirmed', 'Human follow-up', 'Unverified']) {
    assert.ok(display.includes(value), value);
  }
  for (const value of [qaMailbox, mailFrom, row.callKey, row.operationKey, '<form', '<button', 'Stop visit']) {
    assert.equal(display.includes(value), false);
  }
  // Even an otherwise authorized replacement cannot decrypt the first
  // visit's checkpoint or switch its transport and inherit the receipt.
  await assert.rejects(read({ ...config, mode: 'dedicated' })(plan, row));
  await assert.rejects(read({ confirmCurrent: () => true })({ ...plan,
    route: { ...plan.route, visitKey: 'c'.repeat(64) } }, row));
  state.active = false;
  await assert.rejects(read()(plan, row));
  await assert.rejects(receive());
  assert.equal(state.submitted.length, 1);
});

test('an ambiguous reply is reconcilable through a separate original-message reader with no second send', async () => {
  const { state, sender, read, reconcile, plan, row, count } = await fixture('dedicated');
  state.lost = true;
  assert.equal(await sender().dispatch(plan, row), 'uncertain');
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'uncertain' });
  state.arrived = ++state.at;
  assert.equal(await reconcile(), state.arrived);
  assert.equal(await reconcile(), state.arrived);
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'uncertain', receivedAt: state.arrived });
  assert.equal(await sender().dispatch(plan, row), 'replay');
  assert.equal(state.submitted.length, 1);
  assert.equal(count('inbox_check'), 1);
  assert.equal(count('inbox'), 1);
});

test('a definitive rejection stays failed across restart and cannot own a signed arrival or retry', async () => {
  const { state, sender, read, receive, plan, row, count } = await fixture();
  state.rejected = true;
  assert.equal(await sender().dispatch(plan, row), 'failed');
  assert.equal(await sender().dispatch(plan, row), 'replay');
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'failed' });
  await assert.rejects(receive());
  assert.equal(state.submitted.length, 1);
  assert.equal(count('alias_arrival'), 0);
});

test('an alias receipt cannot silently overtake a changing submission checkpoint', async () => {
  const { sender, read, plan, row, receive, db } = await fixture();
  await sender().dispatch(plan, row);
  await receive();
  // Simulate a pending snapshot that predates the final submission result.
  const [key, result] = [...db.rows].filter(([, value]) => value.KIND === 'call_progress').at(-1);
  db.rows.delete(key);
  db.state.onProgressBatch = () => db.rows.set(key, result);
  await assert.rejects(read()(plan, row));
  assert.equal((await read()(plan, row)).delivery.status, 'accepted');
});

test('a sealed submission without its classification cannot release an arrival or new attempt', async () => {
  const { sender, read, plan, row, state, receive, db, count } = await fixture();
  state.rejected = true;
  await sender().dispatch(plan, row);
  const [key] = [...db.rows].filter(([, value]) => value.KIND === 'call_progress').at(-1);
  db.rows.delete(key);
  assert.equal(count('submission'), 1);
  await assert.rejects(receive());
  await assert.rejects(read()(plan, row));
  await assert.rejects(sender().dispatch(plan, row));
  assert.equal(count('alias_arrival'), 0);
  assert.equal(state.submitted.length, 1);
});

test('a definitive rejection during the final visit check prevents alias and dedicated receipt disclosure', async () => {
  for (const mode of ['alias', 'dedicated']) for (const late of [false, true]) {
    const { sender, read, plan, row, state, receive, reconcile, db, count } = await fixture(mode);
    state.rejected = true;
    await sender().dispatch(plan, row);
    // Hold the genuine winning submission and result until the last check.
    const prior = [...db.rows].slice(-2);
    for (const [key] of prior) db.rows.delete(key);
    assert.equal(count('submission'), 0);
    if (mode === 'alias') await receive();
    else state.arrived = ++state.at;
    let calls = 0, restored = false;
    async function confirmCurrent() {
      // The last authority read follows the independent mail checkpoint.
      // Either side can reveal a delayed classification.
      const ready = mode === 'alias' || count('call_progress') === 2;
      if (ready && ++calls === (mode === 'alias' ? 2 : 1) + Number(late)) {
        for (const [key, record] of prior) db.rows.set(key, record);
        restored = true;
      }
      return true;
    }
    if (mode === 'alias') await assert.rejects(read({ confirmCurrent })(plan, row));
    else await assert.rejects(reconcile({ confirmCurrent }));
    assert.equal(restored, true);
    await assert.rejects(read()(plan, row));
    assert.equal(state.submitted.length, 1);
  }
});

test('an interrupted result write leaves a recoverable pending claim without a new send right', async () => {
  const { sender, read, plan, row, receive, db, state, count } = await fixture();
  db.state.rejectKind = 'submission';
  await assert.rejects(sender().dispatch(plan, row));
  db.state.rejectKind = null;
  assert.equal(await sender().dispatch(plan, row), 'replay');
  assert.equal(state.submitted.length, 1);
  assert.equal(count('submission'), 0);
  assert.equal(await receive(), state.at);
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'pending', aliasOnly: true,
    sylvaraObservedAt: state.at });
});

test('an invalid signature cannot initiate a lookup and the narrow arrival cannot cross subjects, senders or times', async () => {
  const { db, sender, receive, plan, row, count, state, read } = await fixture();
  await sender().dispatch(plan, row);
  const start = db.state.reads;
  await assert.rejects(receive({}, false));
  assert.equal(db.state.reads, start);
  for (const patch of [{ fromAddress: qaMailbox }, { toAddress: mailFrom }, { body: 'Synthetic text' },
    { subject: 'Demo internal QA request demo_' + 'd'.repeat(64) }, { receivedTime: row.hangupAt }]) {
    await assert.rejects(receive(patch), /Direct demo delivery unconfirmed/);
  }
  state.at += 60000;
  await assert.rejects(receive());
  assert.equal(count('alias_arrival'), 0);
  assert.equal((await read()(plan, row)).delivery.aliasWindowClosed, true);
});

test('a changed destination, altered callback, Stop, elapsed visit or missing authoritative row cannot release a message', async () => {
  for (const mutation of ['destination', 'callback', 'stop', 'expiry', 'request']) {
    const { state, db, sender, plan, row } = await fixture();
    const config = {};
    if (mutation === 'destination') config.qaMailbox = 'other@example.invalid';
    if (mutation === 'callback') row.report = row.report.replace(finalNumber, '+12025550108');
    if (mutation === 'stop') state.active = false;
    if (mutation === 'expiry') state.at = plan.route.expiresAt;
    if (mutation === 'request') db.rows.clear();
    await assert.rejects(sender(config).dispatch(plan, row));
    assert.equal(state.submitted.length, 0);
    assert.equal(db.state.attempts.includes('notification'), false);
  }
});

test('duplicate callback fields in the stored report and cancelled workers cannot start a notification', async () => {
  const { state, db, sender, plan, row } = await fixture();
  await assert.rejects(sender().dispatch(plan, row, AbortSignal.abort()));
  db.rows.clear();
  row.report = '{"callbackConfirmed":false,' + row.report.slice(1);
  await db.store.commit('request', row.operationKey, row.payloadDigest, row.report);
  await assert.rejects(sender().dispatch(plan, row));
  assert.equal(state.submitted.length, 0);
  assert.equal(db.state.attempts.includes('notification'), false);
});

test('Stop during a sender lookup spends the claim without sending and revocation during arrival hides the original request', async () => {
  const { state, sender, plan, row, count, read } = await fixture();
  state.beforeDispatch = () => { state.active = false; };
  assert.equal(await sender().dispatch(plan, row), 'held');
  assert.equal(state.submitted.length, 0);
  assert.equal(count('notification'), 1);
  await assert.rejects(read()(plan, row));
  state.active = true;
  assert.equal(await sender().dispatch(plan, row), 'replay');
  assert.deepEqual((await read()(plan, row)).delivery, { status: 'pending', aliasOnly: true });
  const next = await fixture();
  await next.sender().dispatch(next.plan, next.row);
  next.db.state.onNotificationRead = () => { next.state.active = false; };
  await assert.rejects(next.receive());
  assert.equal(next.count('alias_arrival'), 0);
});

test('a valid out-of-area request is visible without an outbound claim', async () => {
  const { sender, read, plan, row, count } = await fixture('alias', { zip: '00013', service_address: '12 Fiction Lane 00013' });
  assert.equal(await sender().dispatch(plan, row), 'not_sent');
  const observed = await read()(plan, row);
  assert.equal(observed.request.fit, 'out_of_area');
  assert.equal(observed.delivery.status, 'not_sent');
  assert.equal(count('notification'), 0);
});
