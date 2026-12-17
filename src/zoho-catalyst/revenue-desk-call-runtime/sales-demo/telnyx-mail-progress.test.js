'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempDisposableSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { isDeepStrictEqual: same } = require('node:util');
const { company, NOW, keySecret, qaMailbox, mailFrom } = require('./demo-fixture');
const { openLedger, check } = require('./ledger');
const { preparePlan, assemble, evidenceDigest } = require('./evidence');
const { createProgress } = require('./telnyx-progress');
const { createMailProgress } = require('./telnyx-mail-progress');
const { notifyOnce, reconcile } = require('./notifications');
const { launchOperationKey } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

// Each host starts with an independent local ledger and the exact original
// request. Only encrypted checkpoints and effect readbacks survive a restart.
function fixture(t, response = 'accepted') {
  const plan = preparePlan(company('a'), keySecret);
  const seal = (...values) => keyedDigest(keySecret, 'synthetic-mail-test/1', values);
  const callKey = 'call_' + seal('session');
  const operationKey = launchOperationKey(keySecret, plan.route.binding, plan.route.journeyId);
  const mapping = { callKey, operationKey, admissionKey: seal('admission'), provider: 'telnyx',
    carrierCallRef: seal('call'), carrierLegRef: seal('leg'), consentReceiptRef: seal('consent') };
  const facts = JSON.stringify({ action: 'internal_review', urgency: 'routine', callbackConfirmed: true,
    fit: 'in_area', issue: 'Slow drain', serviceAddress: '12 Fiction Lane', callbackNumber: '+12025550109',
    callerName: 'Alex Sample', summary: 'Fictional fixture', service: 'Drains', requestedAction: 'callback' });
  const state = { at: NOW, sends: 0, writes: 0, batches: 0, winner: seal('owner') };
  const records = new Map(), proofs = new Map();
  const now = () => state.at;
  const effects = {
    projectId: '101',
    async claimNotification(binding) {
      if (state.binding) return null;
      state.binding = binding;
      return async () => state.winner;
    },
    async verifyNotification(row) {
      check(state.binding && Object.keys(state.binding).every(key => state.binding[key] === row[key]));
      return state.winner;
    },
    async commit(kind, operation, digest) {
      check(operation === operationKey && !proofs.has(kind));
      proofs.set(kind, digest);
      if (state.lost === kind) throw new Error('Uncertain write');
    },
    async verify(kind, operation, digest) {
      check(operation === operationKey && proofs.get(kind) === digest);
    },
    async recordProgress({ callKey: key, stage, content }) {
      check(key === callKey && ['mail_claim', 'mail_result', 'mail_inbox', 'mail_office'].includes(stage));
      if (!records.has(stage)) records.set(stage, { command: null, content });
      state.writes++;
      if (state.lost === stage) throw new Error('Uncertain write');
      return records.get(stage);
    },
    async readProgress({ callKey: key, stage }) {
      check(key === callKey);
      return records.get(stage) ?? null;
    },
    async readProgressBatch({ callKey: key, group }) {
      check(key === callKey && group === 'mail');
      state.batches++;
      if (state.offline) throw new Error('Mail evidence unavailable');
      return Object.freeze(Object.fromEntries(['mail_claim', 'mail_result', 'mail_inbox', 'mail_office']
        .map(stage => [stage, records.has(stage) ? records.get(stage) : null])));
    },
  };
  const config = { now, keySecret, qaMailbox, mailFrom, timeoutMs: 300, telnyx: { effects },
    async submit(packet) {
      state.sends++;
      if (state.pauseSubmission) await state.pauseSubmission();
      state.at += 10;
      state.packet = packet;
      if (response === 'lost') throw new Error('Uncertain submission');
      return { status: response, operationKey, messageKey: packet.messageKey, receiptRef: 'provider-result' };
    },
    async readInbox() {
      const { message } = state.packet;
      return [{ inboxRef: 'verified-inbox', receivedAt: now(), from: message.from_email, to: message.to_email,
        cc: [], bcc: [], subject: message.subject, content: message.content }];
    },
  };
  function host(change = {}) {
    const dir = mkdtempDisposableSync(join(tmpdir(), 'mail-recovery-'));
    const ledger = openLedger(join(dir.path, 'cache.demo.sqlite'), now,
      (_, admitted, ended, analyzed) => assemble(keySecret, admitted, ended, analyzed));
    t.after(() => { ledger.close(); dir.remove(); });
    const prepared = state.at;
    state.at = NOW;
    ledger.prepare(plan);
    ledger.voice.bind(plan, callKey, seal('identity'));
    ledger.admissions(plan).claim(mapping);
    for (const kind of ['call_ended', 'call_analyzed']) {
      const event = { kind, common: seal('terminal'), facts: kind === 'call_ended' ? null : facts };
      ledger.observe(plan, mapping, { ...event, digest: evidenceDigest(keySecret, event) });
    }
    state.at = prepared;
    function step(key, stage) {
      const row = ledger.voice.step(key, stage);
      if (!row) return null;
      check(row.seal === seal(key, stage, row.observation));
      return JSON.parse(row.observation);
    }
    function put(key, stage, value) {
      const text = JSON.stringify(value);
      return ledger.voice.append(key, stage, text, seal(key, stage, text));
    }
    const progress = createProgress({ effects, seal, release: 'synthetic' });
    const mail = createMailProgress({ config, ledger, progress, step, put, ...change });
    const current = () => ledger.current(plan);
    return { current, mail, progress, step, ledger,
      restore: () => mail.restore(plan, current()),
      send: () => notifyOnce(plan, current(), ledger, config, {
        confirmAssignment: async () => true,
        beforeSend: winner => mail.beforeSend(plan, current(), winner),
        afterSend: winner => mail.afterSend(plan, current(), winner),
        recordAcceptance: accepted => put(callKey, 'mail_accepted', accepted),
      }),
      async observeInbox() {
        await reconcile(plan, current(), ledger, config);
        await mail.saveInbox(plan, current());
      } };
  }
  return { state, records, proofs, callKey, plan, host };
}

test('each recovery reads a fresh mail group and holds on unavailable or incomplete results', async t => {
  const { host, state, records } = fixture(t);
  const reader = host();
  assert.equal((await reader.restore()).status, null);
  assert.equal(state.batches, 1);
  await host().send();
  state.offline = true;
  await assert.rejects(reader.restore, /Mail evidence unavailable/);
  state.offline = false;
  records.set('mail_office', undefined);
  await assert.rejects(reader.restore);
  const result = records.get('mail_result');
  records.set('mail_office', { ...result, command: {} });
  await assert.rejects(reader.restore);
  assert.equal(reader.current().status, null);
  records.delete('mail_office');
  assert.equal((await reader.restore()).status, 'accepted');
  assert.equal(state.batches, 5);
  assert.equal(state.sends, 1);
});

test('fresh and warm ledgers recover the winning claim time, acceptance and independent inbox without sending', async t => {
  const { host, callKey, records, state } = fixture(t);
  const initial = host();
  assert.equal((await initial.restore()).status, null);
  await initial.send();
  state.at += 2000;
  const second = host();
  assert.deepEqual(Object.keys(second.mail), ['beforeSend', 'afterSend', 'restore', 'saveInbox', 'reconcileOffice']);
  const result = await second.restore();
  assert.equal(result.claimed, NOW);
  assert.equal(result.status, 'accepted');
  assert.equal(result.inboxRef, null);
  assert.equal(second.step(callKey, 'mail_accepted').at, NOW + 10);
  assert.equal(result.acknowledgedAt, null);
  assert.ok(!Object.hasOwn(result, 'ownerToken'));
  await second.observeInbox();
  const writes = state.writes;
  const third = host();
  for (const cache of [initial, second, third, third]) {
    const row = await cache.restore();
    assert.equal(row.inboxRef, 'verified-inbox');
    assert.equal(row.receivedAt, state.at);
    assert.equal(row.officeRef, null);
    assert.equal(cache.step(callKey, 'mail_accepted').at, NOW + 10);
    await cache.send();
  }
  assert.equal(state.sends, 1);
  assert.equal(state.writes, writes);
  assert.equal(records.size, 3);
  for (const { content } of records.values()) assert.doesNotMatch(content, /Alex|Slow drain|provider-result|verified-inbox/);
  const claim = await initial.progress.load(callKey, 'mail_claim');
  assert.deepEqual(Object.keys(claim), ['winner', 'messageKey', 'claimed']);
});

test('office evidence survives lost confirmation and cannot regress or substitute a different receipt', async t => {
  const { host, plan, records, proofs, state } = fixture(t);
  const worker = host();
  await worker.send();
  await worker.observeInbox();
  const stale = host();
  const inbox = await stale.restore();
  state.at += 40;
  const ack = { operationKey: inbox.operationKey, status: 'office_acknowledged', inboxRef: inbox.inboxRef,
    officeRef: 'separate-office-event', at: state.at };
  const observe = records => worker.mail.reconcileOffice(plan, worker.current(), () => records, async () => {});
  assert.equal(await observe([]), false);
  for (const change of [{ at: inbox.receivedAt - 1 }, { at: state.at + 1 }, { officeRef: inbox.providerRef },
    { officeRef: inbox.inboxRef }, { inboxRef: 'another-inbox' }, { operationKey: 'another-request' },
    { status: 'sent' }, { followUp: true }]) await assert.rejects(observe([{ ...ack, ...change }]));
  await assert.rejects(observe([ack, ack]));
  assert.equal(proofs.has('office'), false);
  state.lost = 'mail_office';
  await assert.rejects(observe([ack]));
  assert.equal(worker.current().officeRef, null);
  assert.doesNotMatch(records.get('mail_office').content, /separate-office-event|verified-inbox/);
  for (const cache of [host(), worker, stale]) {
    const saved = await cache.restore();
    assert.equal(saved.officeRef, ack.officeRef);
    assert.equal(saved.acknowledgedAt, state.at);
    assert.equal(saved.receivedAt, inbox.receivedAt);
    await cache.send();
  }
  const proof = proofs.get('office');
  proofs.delete('office');
  const cold = host();
  await assert.rejects(cold.restore);
  assert.equal(cold.current().status, null);
  proofs.set('office', proof);
  for (const stage of ['mail_claim', 'mail_inbox', 'mail_office']) {
    const saved = records.get(stage);
    records.delete(stage);
    await assert.rejects(worker.restore);
    assert.equal(worker.current().officeRef, ack.officeRef);
    if (stage !== 'mail_office') await assert.rejects(host().restore);
    records.set(stage, saved);
  }
  for (const patch of [{ winner: 'a'.repeat(64) }, { messageKey: 'other' }, { inboxRef: 'other' },
    { officeRef: 'other' }, { acknowledgedAt: inbox.receivedAt }, { extra: true }]) {
    const reader = host({ progress: { ...worker.progress, async loadMail(key) {
      const value = await worker.progress.loadMail(key);
      return { ...value, office: { ...value.office, ...patch } };
    } } });
    await assert.rejects(reader.restore);
    assert.equal(reader.current().status, null);
  }
  assert.equal(state.sends, 1);
});

test('a lost provider reply does not let transport identifiers count as office acknowledgments', async t => {
  const { host, plan, proofs, state } = fixture(t, 'lost');
  const worker = host();
  await worker.send();
  await worker.observeInbox();
  const row = worker.current();
  assert.equal(row.providerRef, null);
  for (const prefix of ['mail_', 'inbox_', 'MAIL_']) {
    const records = [{ operationKey: row.operationKey, status: 'office_acknowledged', inboxRef: row.inboxRef,
      officeRef: prefix + 'a'.repeat(64), at: state.at }];
    await assert.rejects(worker.mail.reconcileOffice(plan, row, () => records, async () => {}));
  }
  assert.equal(proofs.has('office'), false);
  assert.equal((await host().restore()).acknowledgedAt, null);
  assert.equal(state.sends, 1);
});

test('a staggered losing worker retains no claim and restores the original winner without sending', async t => {
  const { host, state } = fixture(t);
  const winner = host(), loser = host();
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  state.pauseSubmission = () => new Promise(resolve => { release = resolve; started(); });
  const sending = winner.send();
  await ready;
  state.at += 20;
  try {
    await loser.send();
    assert.equal(loser.current().status, null);
    assert.equal(loser.current().claimed, null);
    const pending = await loser.restore();
    assert.equal(pending.status, 'pending');
    assert.equal(pending.claimed, NOW);
  } finally {
    release();
    await sending;
  }
  const recovered = await loser.restore();
  assert.equal(recovered.status, 'accepted');
  assert.equal(recovered.claimed, NOW);
  await loser.send();
  assert.equal(state.sends, 1);
});

for (const [response, expected] of [['lost', 'uncertain'], ['rejected', 'failed']]) {
  test('mail recovery preserves ' + expected + ' without inventing acceptance or a retry', async t => {
    const { host, callKey, state } = fixture(t, response);
    await host().send();
    const reader = host();
    const row = await reader.restore();
    assert.equal(row.status, expected);
    assert.equal(row.providerRef, null);
    assert.equal(reader.step(callKey, 'mail_accepted'), null);
    if (expected === 'failed') await assert.rejects(reader.observeInbox);
    else {
      await reader.observeInbox();
      const recovered = await host().restore();
      assert.equal(recovered.status, 'uncertain');
      assert.equal(recovered.inboxRef, 'verified-inbox');
    }
    await reader.send();
    assert.equal(state.sends, 1);
  });
}

for (const lost of ['mail_claim', 'submission', 'mail_result', 'mail_inbox']) {
  test('a lost ' + lost + ' acknowledgment never grants dispatch on recovery', async t => {
    const { host, state } = fixture(t);
    const first = host();
    state.lost = lost;
    if (lost === 'mail_inbox') {
      await first.send();
      await assert.rejects(first.observeInbox);
    } else await assert.rejects(first.send);
    const recovered = host();
    const row = await recovered.restore();
    assert.equal(row.status, ['mail_claim', 'submission'].includes(lost) ? 'pending' : 'accepted');
    assert.equal(row.inboxRef, lost === 'mail_inbox' ? 'verified-inbox' : null);
    await recovered.send();
    if (lost === 'submission') {
      await recovered.observeInbox();
      const observed = await host().restore();
      assert.equal(observed.status, 'pending');
      assert.equal(observed.inboxRef, 'verified-inbox');
    }
    assert.equal(state.sends, lost === 'mail_claim' ? 0 : 1);
  });
}

test('recovery holds contradictory or incomplete evidence before changing the local ledger', async t => {
  const { host, callKey, records, proofs, state } = fixture(t);
  const first = host();
  await first.send();
  await first.observeInbox();
  async function held(reader) {
    await assert.rejects(reader.restore);
    assert.equal(reader.current().status, null);
    assert.equal(reader.step(callKey, 'mail_accepted'), null);
  }
  const winner = state.winner;
  state.winner = 'f'.repeat(64);
  await held(host());
  state.winner = winner;
  for (const kind of ['submission', 'inbox']) {
    const proof = proofs.get(kind);
    proofs.set(kind, '0'.repeat(64));
    await held(host());
    proofs.set(kind, proof);
  }
  for (const [stage, patch] of [
    ['mail_claim', { claimed: NOW + 100 }], ['mail_claim', { ownerToken: 'forbidden' }],
    ['mail_result', { providerRef: 'changed' }], ['mail_result', { acceptedAt: NOW - 1 }],
    ['mail_result', { winner: 'f'.repeat(64) }], ['mail_result', { status: 'uncertain' }],
    ['mail_inbox', { receivedAt: NOW - 1 }], ['mail_inbox', { messageKey: 'other' }],
    ['mail_inbox', { officeRef: 'not-authorized' }],
  ]) {
    const reader = host({ progress: { ...first.progress, async loadMail(key) {
      const value = await first.progress.loadMail(key);
      const name = stage.slice('mail_'.length);
      return { ...value, [name]: { ...value[name], ...patch } };
    } } });
    await held(reader);
  }
  const saved = records.get('mail_claim');
  records.delete('mail_claim');
  await held(host());
  await assert.rejects(first.restore);
  records.set('mail_claim', records.get('mail_result'));
  await held(host());
  records.set('mail_claim', saved);
  await held(host({ put: () => false }));
  assert.equal(state.sends, 1);
});
