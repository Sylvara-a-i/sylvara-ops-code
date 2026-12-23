'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchCatchHandoff } = require('../launch-catch-handoff');
const { callLookupKey } = require('../functions/revenue_desk_call_gateway/lib/security');
const { launchHistoryFixture, fixture, signed, untouched, approval, intake, keySecret, eventSecret, NOW } =
  require('./helpers/launch-call-history');

const rejected = { call_inbound: { reject: true } };

test('phone: binds one signed inbound through one office claim and an independent acknowledgment', async t => {
  const f = fixture(t);
  const metadata = await f.authorize();
  const { mapping } = f.mapping();
  assert.deepEqual(Object.keys(metadata), ['launch_admission']);
  assert.equal(metadata.launch_admission, mapping.admissionKey);
  assert.equal(mapping.journeyId, approval.journeyId);
  assert.equal(mapping.routeId, approval.routeId);
  assert.equal(mapping.authorizationId, approval.authorizationId);
  assert.equal(mapping.carrierCallRef, f.consent.carrierCallRef);
  assert.equal(mapping.consentReceiptRef, f.consent.consentReceiptRef);
  assert.equal(mapping.transferRef, f.consent.transferRef);
  assert.equal(mapping.callKey, callLookupKey(eventSecret, f.inbound.call_id));
  const terminal = f.terminal(metadata);
  const results = await Promise.all([f.runtime(), f.runtime(f.connect())].map(p => p.finish(terminal, intake)));
  const sent = results.find(r => r.handoffStatus === 'sent');
  assert.equal(sent.operationKey, mapping.operationKey);
  assert.equal(sent.handoffAcceptanceConfirmed, true);
  assert.equal(sent.officeAcknowledged, false);
  assert.equal(sent.deliveryConfirmed, false);
  assert.equal(f.mapping().legRef, f.leg.legRef);
  assert.equal(f.db.rows()[0].OPERATION_KEY, mapping.operationKey);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].intake, intake);
  assert.doesNotMatch(JSON.stringify([metadata, f.sends, f.db.rows()]),
    /fixture-carrier|fixture-journey|fixture-receipt|fixture-leg|fixture-call|user-to-user/);
  const ack = receiptRef => f.runtime(f.connect(), {
    readOfficeAcknowledgment: request => ({ ...request, status: 'office_acknowledged', receiptRef }),
  }).finish(terminal, intake);
  assert.equal((await ack('wrong')).handoffStatus, 'sent');
  assert.equal((await ack('fixture-provider')).handoffStatus, 'acknowledged');
  assert.equal((await f.runtime().finish(terminal, { ...intake, issue: 'changed' })).outcome, 'admission_hold');
  assert.equal(f.sends.length, 1);

  const history = await launchHistoryFixture(t);
  const sentHistory = await history.read();
  assert.ok(Object.isFrozen(sentHistory));
  assert.match(sentHistory.historyRevision, /^[a-f0-9]{64}$/);
  assert.match(sentHistory.callRevision, /^[a-f0-9]{64}$/);
  assert.notEqual(sentHistory.historyRevision, sentHistory.callRevision);
  assert.deepEqual(sentHistory, {
    schemaVersion: 1, environment: 'development', clientId: approval.binding.companyId,
    configurationVersion: approval.binding.configurationVersion,
    callKey: callLookupKey(eventSecret, history.f.inbound.call_id).slice('call_'.length),
    startedAt: new Date(NOW + 100).toISOString(), endedAt: new Date(NOW + 5100).toISOString(),
    observedAt: new Date(NOW + 6000).toISOString(), callRevision: sentHistory.callRevision,
    historyRevision: sentHistory.historyRevision,
    handoffStatus: 'sent', officeAcknowledged: false,
  });
  const expected = history.f.mapping();
  for (const value of [expected.terminalKey, ...Object.values(expected.mapping), ...Object.values(intake),
    approval.testCaller, approval.receivingLine, 'fixture-provider', 'fixture-call', 'fixture-leg']) {
    assert.equal(JSON.stringify(sentHistory).includes(String(value)), false);
  }
  const later = () => NOW + 12000;
  const unconfirmed = await history.read({ now: later, readOfficeAcknowledgment: r =>
    ({ ...r, status: 'office_acknowledged', receiptRef: 'unrelated' }) });
  assert.equal(unconfirmed, null);
  const current = { now: later, readOfficeAcknowledgment: r => ({ ...r, status: 'office_acknowledged' }) };
  const acknowledged = await history.read(current);
  assert.match(acknowledged.historyRevision, /^[a-f0-9]{64}$/);
  assert.notEqual(acknowledged.historyRevision, sentHistory.historyRevision);
  assert.deepEqual(acknowledged, { ...sentHistory, observedAt: new Date(later()).toISOString(),
    historyRevision: acknowledged.historyRevision,
    handoffStatus: 'acknowledged', officeAcknowledged: true });
  assert.deepEqual(await history.read(current), acknowledged);
  history.assertUnchanged();
});

test('phone: withholds history if the office changes during carrier or receipt readback', async t => {
  const history = await launchHistoryFixture(t);
  assert.equal(await history.read({ readOfficeAcknowledgment: undefined }), null);
  assert.equal(await history.read({ readOfficeAcknowledgment: () => undefined }), null);
  for (const change of ['pause', 'withdraw', 'arrive', 'pause-at-receipt', 'reader-error']) {
    let active = true, acknowledged = change === 'withdraw';
    let carrierReads = 0, receiptReads = 0;
    const view = await history.read({
      readCarrierEvidence() {
        if (++carrierReads === 2) {
          if (change === 'pause') active = false;
          if (change === 'withdraw') acknowledged = false;
          if (change === 'arrive') acknowledged = true;
        }
        return [history.f.record];
      },
      resolveEligibility: r => active ? { status: 'eligible_normal_intake', operationKey: r.operationKey,
        binding: r.binding, payloadDigest: r.payloadDigest, ruleVersion: 'verified-correction',
        confirmedCallbackNumber: intake.callbackNumber } : null,
      readOfficeAcknowledgment(query) {
        if (++receiptReads === 2) {
          if (change === 'pause-at-receipt') active = false;
          if (change === 'reader-error') throw new Error('office unavailable');
        }
        return acknowledged ? { ...query, status: 'office_acknowledged' } : null;
      },
    });
    assert.equal(view, null, change);
    assert.equal(carrierReads, 2);
    assert.equal(receiptReads, change === 'pause' ? 1 : 2);
  }
  assert.equal((await history.read()).handoffStatus, 'sent');
  history.assertUnchanged();
});

test('phone: rejects unauthenticated ambiguous and unassigned input without a default agent', async t => {
  const f = fixture(t);
  const phone = f.runtime();
  assert.deepEqual(Object.keys(phone).sort(), ['admit', 'finish', 'readHistory']);
  const headers = f.inbound.custom_sip_headers;
  const uui = headers['user-to-user'];
  const text = f.wire().rawBody.toString();
  for (const request of [null, {}, { ...f.wire(), signatureHeader: '' },
    { ...f.wire(), rawBody: Buffer.from(text + ' ') }, f.wire({}, NOW - 301000),
    signed(text.replace('"user-to-user":', '"user-to-\\u0075ser":"old","user-to-user":')),
    signed(text.replace('"call_id":', '"call_id":"other","call_id":')),
    ...[{ call_id: undefined }, { call_id: 'bad/id' }, { custom_sip_headers: undefined },
      { custom_sip_headers: { ...headers, 'User-to-User': uui } },
      { custom_sip_headers: { 'user-to-user': uui + ',' + uui } },
      { custom_sip_headers: { 'user-to-user': 'b'.repeat(64) + ';encoding=hex' } },
      { agent_id: approval.binding.agentId }, { agent_version: 7 }, { to_number: '+12025550104' },
      { from_number: '+12025550104' }, { consent: true }].map(x => f.wire(x))]) {
    assert.deepEqual(await phone.admit(request), rejected);
  }
  assert.equal(f.mapping(), null);
  untouched(f);
});

test('phone: requires one active approval and matching carrier evidence', async t => {
  const f = fixture(t);
  for (const overrides of [{ defaultAgent: 'agent' }, { fallbackNumber: approval.receivingLine },
    { purpose: 'production' }, { agentVersion: 'latest' }, { authorizationId: '' },
    { testCaller: approval.receivingLine }, { binding: { ...approval.binding, environment: 'production' } }]) {
    assert.throws(() => f.runtime(f.db, { approval: { ...approval, ...overrides } }));
  }
  for (const readCarrierEvidence of [() => [], () => [f.record, f.record], () => null,
    () => { throw new Error('unknown'); }]) {
    assert.deepEqual(await f.runtime(f.db, { readCarrierEvidence }).admit(f.wire()), rejected);
  }
  for (const patch of [{ routeId: 'other' }, { authorizationId: 'other' }, { journeyId: 'other' },
    { noticeVersion: 'other' }, { agentVersion: 8 }, { binding: { ...approval.binding, destinationId: 'other' } }]) {
    f.consent.route = { ...approval, ...patch };
    assert.deepEqual(await f.runtime().admit(f.wire()), rejected);
  }
  f.consent.route = approval;
  assert.deepEqual(await f.runtime(f.db, { now: () => approval.expiresAt }).admit(f.wire()), rejected);
  assert.equal(f.mapping(), null);
  untouched(f);
});

test('phone: requires complete playback then exactly one later keypad assent', async t => {
  const f = fixture(t);
  const digit = f.consent.digits[0];
  for (const patch of [{ status: 'revoked' }, { preConsentAudio: 'unknown' },
    { carrierCallRef: '' }, { consentReceiptRef: undefined }, { noticeCompletedAt: NOW - 5001 },
    { noticeStartedAt: approval.opensAt - 1 }, { digits: [] }, { digits: [digit, digit] },
    { digits: [{ ...digit, digit: '2' }] }, { digits: [{ ...digit, digit: 1 }] },
    { digits: [{ ...digit, at: f.consent.noticeCompletedAt }] },
    { digits: [{ ...digit, at: NOW - 6000 }, digit] }, { digits: [{ ...digit, at: NOW - 6000 }] },
    { transferStartedAt: digit.at }, { transferStartedAt: NOW + 1 }]) {
    const readCarrierEvidence = () => [{ ...f.record, consent: { ...f.consent, ...patch } }];
    assert.deepEqual(await f.runtime(f.db, { readCarrierEvidence }).admit(f.wire()), rejected);
  }
  assert.equal(f.mapping(), null);
  untouched(f);
});

test('phone: reserves all identities once across concurrent calls and changed signatures', async t => {
  const f = fixture(t);
  const phones = [f.runtime(), f.runtime(f.connect())];
  const responses = await Promise.all(phones.map(p => p.admit(f.wire())));
  assert.equal(responses.filter(r => r.call_inbound.reject === true).length, 1);
  assert.equal(responses.filter(r => r.call_inbound.override_agent_version === 7).length, 1);
  const reopened = f.runtime(f.connect());
  assert.deepEqual(await reopened.admit(f.wire({}, NOW + 1)), rejected);
  assert.deepEqual(await reopened.admit(f.wire({ call_id: 'different-call' })), rejected);
  assert.equal(f.mapping().mapping.signedAt, NOW);
  untouched(f);
});

test('phone: rejects reuse of any one identity under a different Journey or approval', async t => {
  for (const retained of ['carrierCallRef', 'consentReceiptRef', 'transferRef', 'authorizationId', 'journeyId', 'callId']) {
    const f = fixture(t);
    await f.authorize();
    const second = { ...approval, journeyId: 'another-journey', authorizationId: 'another-permit' };
    if (Object.hasOwn(second, retained)) second[retained] = approval[retained];
    f.record.transfers = [];
    f.consent.route = second;
    for (const field of ['carrierCallRef', 'consentReceiptRef', 'transferRef']) {
      if (field !== retained) f.consent[field] = field === 'transferRef' ? 'b'.repeat(64) : 'other-' + field;
    }
    const next = f.wire({ call_id: retained === 'callId' ? f.inbound.call_id : 'different-call',
      custom_sip_headers: { 'user-to-user': f.consent.transferRef + ';encoding=hex' } });
    assert.deepEqual(await f.runtime(f.connect(), { approval: second }).admit(next), rejected, retained);
    untouched(f);
  }
});

test('phone: cannot infer admission from terminal metadata or the called number', async t => {
  const f = fixture(t);
  const phone = f.runtime();
  assert.equal((await phone.finish(f.terminal({ launch_admission: 'invented' }), intake)).outcome, 'admission_hold');
  const metadata = await f.authorize();
  for (const patch of [{ metadata: {} }, { metadata: { launch_admission: 'wrong' } },
    { call_id: 'other' }, { agent_version: 8 }, { agent_id: 'other' }, { direction: 'outbound' },
    { custom_sip_headers: { 'user-to-user': 'f'.repeat(64) + ';encoding=hex' } },
    { to_number: approval.testCaller }, { from_number: approval.receivingLine }, { call_status: 'error' },
    { start_timestamp: NOW - 1 }, { end_timestamp: NOW + 5300 }]) {
    assert.equal((await phone.finish(f.terminal(metadata, patch), intake)).outcome, 'admission_hold');
  }
  assert.equal((await phone.finish({ ...f.terminal(metadata), signatureHeader: '' }, intake)).outcome, 'admission_hold');
  assert.equal(f.mapping().terminalKey, null);
  untouched(f);
});

test('phone: requires the same active evidence and one answered transfer at completion', async t => {
  const f = fixture(t);
  const metadata = await f.authorize();
  const finish = () => f.runtime().finish(f.terminal(metadata), intake);
  for (const patch of [{ status: 'not_answered' }, { parentCallRef: 'different' },
    { transferRef: 'b'.repeat(64) }, { legRef: f.consent.carrierCallRef }, { bridgedAt: NOW - 1 }]) {
    f.record.transfers = [{ ...f.leg, ...patch }];
    assert.equal((await finish()).outcome, 'admission_hold');
  }
  for (const transfers of [[], [f.leg, f.leg]]) {
    f.record.transfers = transfers;
    assert.equal((await finish()).outcome, 'admission_hold');
  }
  f.record.transfers = [f.leg];
  for (const patch of [{ status: 'revoked' }, { consentReceiptRef: 'different' },
    { carrierCallRef: 'different' }, { noticeStartedAt: NOW - 10001 }]) {
    const original = f.record.consent;
    f.record.consent = { ...original, ...patch };
    assert.equal((await finish()).outcome, 'admission_hold');
    f.record.consent = original;
  }
  assert.equal(f.mapping().terminalKey, null);
  untouched(f);
});

test('phone: holds on uncertain admission or terminal writes even across restart', async t => {
  const f = fixture(t);
  const lost = method => f.runtime(f.db, { admissions: { ...f.db.admissions,
    [method](...args) { f.db.admissions[method](...args); throw new Error('unknown'); } } });
  assert.deepEqual(await lost('claim').admit(f.wire()), rejected);
  assert.deepEqual(await f.runtime(f.connect()).admit(f.wire()), rejected);
  untouched(f);
  const g = fixture(t);
  const terminal = g.terminal(await g.authorize());
  const phone = g.runtime(g.db, { admissions: { ...g.db.admissions,
    attach(...args) { g.db.admissions.attach(...args); throw new Error('lost'); } } });
  assert.equal((await phone.finish(terminal, intake)).outcome, 'admission_hold');
  assert.equal(await g.runtime(g.connect()).readHistory(terminal, intake), null);
  assert.equal((await g.runtime(g.connect()).finish(terminal, intake)).outcome, 'storage_hold');
  untouched(g);
});

test('phone: preserves the single send after an ambiguous provider outcome', async t => {
  const f = fixture(t);
  const terminal = f.terminal(await f.authorize());
  const phone = f.runtime(f.db, { handoff(request) { f.sends.push(request); throw new Error('unknown'); } });
  assert.equal((await phone.finish(terminal, intake)).outcome, 'handoff_uncertain');
  assert.equal((await f.runtime(f.connect()).finish(terminal, intake)).outcome, 'handoff_uncertain');
  assert.equal(await f.runtime(f.connect()).readHistory(terminal, intake), null);
  assert.equal(f.sends.length, 1);
});

test('phone: a pause during office readback defers acknowledgment without repeating delivery', async t => {
  const f = fixture(t);
  const terminal = f.terminal(await f.authorize());
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let active = true;
  let reads = 0;
  const phone = f.runtime(f.db, {
    resolveEligibility: r => active ? { status: 'eligible_normal_intake', operationKey: r.operationKey,
      binding: r.binding, payloadDigest: r.payloadDigest, ruleVersion: 'verified-correction',
      confirmedCallbackNumber: intake.callbackNumber } : null,
    readOfficeAcknowledgment(query) {
      reads++;
      if (reads === 1) throw new Error('synthetic office read unavailable');
      const proof = { ...query, status: 'office_acknowledged' };
      if (reads > 2) return proof;
      entered.resolve(proof);
      return reply.promise;
    },
  });
  const sent = await phone.finish(terminal, intake);
  assert.equal(sent.handoffStatus, 'sent');
  const rows = f.db.rows();
  const pending = phone.finish(terminal, intake);
  const proof = await Promise.race([entered.promise, pending.then(() => null)]);
  assert.ok(proof);
  active = false;
  reply.resolve(proof);
  assert.deepEqual(await pending, sent);
  assert.equal((await phone.finish(terminal, intake)).outcome, 'eligibility_hold');
  assert.equal(reads, 2);
  active = true;
  const current = await phone.finish(terminal, intake);
  assert.equal(current.handoffStatus, 'acknowledged');
  assert.equal(current.humanResponseConfirmed, false);
  assert.equal(reads, 3);
  assert.deepEqual(f.db.rows(), rows);
  assert.equal(f.sends.length, 1);
});

test('phone: keeps urgent unavailability and unconfirmed corrections out of the office queue', async t => {
  for (const status of ['urgent_destination_unavailable', 'eligible_normal_intake']) {
    const f = fixture(t);
    const terminal = f.terminal(await f.authorize());
    const phone = f.runtime(f.db, { resolveEligibility: r => ({ status, operationKey: r.operationKey,
      binding: r.binding, payloadDigest: r.payloadDigest, ruleVersion: 'rule', confirmedCallbackNumber: '+12025550108' }) });
    assert.equal((await phone.finish(terminal, intake)).outcome,
      status === 'urgent_destination_unavailable' ? 'urgent_unresolved' : 'eligibility_hold');
    assert.equal((await f.runtime(f.connect()).finish(terminal, intake)).outcome, 'storage_hold');
    untouched(f);
  }
  const history = await launchHistoryFixture(t);
  const { f, metadata, terminal, read } = history;
  assert.equal(await read({}, terminal, { ...intake, issue: 'corrected' }), null);
  assert.equal(await read({}, { ...terminal, signatureHeader: '' }), null);
  for (const patch of [{ call_id: 'different' }, { start_timestamp: NOW + 101 },
    { custom_sip_headers: { 'user-to-user': 'b'.repeat(64) + ';encoding=hex' } }]) {
    assert.equal(await read({}, f.terminal(metadata, patch)), null);
  }
  for (const patch of [{ companyId: 'another-company' }, { configurationVersion: 'another-config' }]) {
    const changed = { ...approval, binding: { ...approval.binding, ...patch } };
    assert.equal(await read({ approval: changed, readCarrierEvidence: () => [
      { ...f.record, consent: { ...f.consent, route: changed } },
    ] }), null);
  }
  assert.equal((await read()).handoffStatus, 'sent');
  history.assertUnchanged();
});

test('phone: rejects missing stale and default routes on both admission and completion', async t => {
  const f = fixture(t);
  const changed = [{ inbound_agents: [{ agent_id: approval.binding.agentId }] },
    { inbound_agents: undefined }, { inbound_sms_agents: [{}] }, { outbound_agents: [{}] },
    { outbound_sms_agents: [{}] }, { inbound_sms_webhook_url: approval.inboundWebhookUrl },
    { fallback_number: approval.testCaller }, { inbound_webhook_url: 'https://example.invalid/shared' },
    { phone_number: approval.testCaller }, { phone_number_type: 'unknown' },
    { last_modification_timestamp: approval.routeModifiedAt + 1 }];
  const unverified = [[], [f.route, f.route], ...changed.map(patch => [{ ...f.route, ...patch }])];
  for (const rows of unverified) {
    const phone = f.runtime(f.db, { readRoute: () => rows });
    assert.deepEqual(await phone.admit(f.wire()), rejected);
  }
  assert.equal(f.mapping(), null);
  const terminal = f.terminal(await f.authorize());
  for (const rows of unverified) {
    const phone = f.runtime(f.db, { readRoute: () => rows });
    assert.equal((await phone.finish(terminal, intake)).outcome, 'admission_hold');
  }
  assert.equal(f.mapping().terminalKey, null);
  untouched(f);

  const history = await launchHistoryFixture(t);
  let ticks = 0;
  assert.equal(await history.read({ now: () => NOW + (ticks++ === 0 ? 5000 : 6000) }), null);
  let time = NOW + 6000;
  assert.equal(await history.read({ now: () => time, readOfficeAcknowledgment(request) {
    time = approval.expiresAt;
    return { ...request, status: 'office_acknowledged' };
  } }), null);
  assert.equal(await history.read({ now: () => time }), null);
  assert.equal(await history.read({ readOfficeAcknowledgment(request) {
    history.f.consent.status = 'revoked';
    return { ...request, status: 'office_acknowledged' };
  } }), null);
  history.assertUnchanged();
});

test('phone: bounds a stalled lookup and rejects an uncertain claim readback', async t => {
  const f = fixture(t);
  const stalled = f.runtime(f.db, { timeoutMs: 50, readRoute: () => new Promise(() => {}) });
  assert.deepEqual(await stalled.admit(f.wire()), rejected);
  assert.equal(f.mapping(), null);
  const corrupted = f.runtime(f.db, { admissions: { ...f.db.admissions, find(key) {
    const saved = f.db.admissions.find(key);
    saved.mapping.consentReceiptRef = 'different';
    return saved;
  } } });
  assert.deepEqual(await corrupted.admit(f.wire()), rejected);
  assert.deepEqual(await f.runtime(f.connect()).admit(f.wire()), rejected);
  untouched(f);
});

test('phone: holds an old normalized receipt that lacks this admission and bridge', async t => {
  const f = fixture(t);
  const legacy = createLaunchCatchHandoff({ binding: approval.binding, store: f.db.store,
    table: f.db.table, keySecret, now: () => NOW,
    resolveEligibility: r => ({ status: 'eligible_normal_intake', operationKey: r.operationKey,
      binding: r.binding, payloadDigest: r.payloadDigest, ruleVersion: 'verified-correction',
      confirmedCallbackNumber: intake.callbackNumber }),
    handoff: r => ({ status: 'accepted', operationKey: r.operationKey, binding: r.binding,
      payloadDigest: r.payloadDigest, receiptRef: 'old-provider-receipt' }) });
  const old = await legacy.process({ action: 'capture_and_handoff', logicalRequestId: approval.journeyId,
    binding: approval.binding, intake });
  assert.equal(old.handoffStatus, 'sent');
  const terminal = f.terminal(await f.authorize());
  const result = await f.runtime().finish(terminal, intake);
  assert.equal(result.operationKey, old.operationKey);
  assert.equal(result.outcome, 'identity_conflict');
  assert.equal(result.handoffAcceptanceConfirmed, false);
  assert.equal(await f.runtime(f.connect()).readHistory(terminal, intake), null);
  assert.equal(f.sends.length, 0);
  assert.equal(f.db.rows().length, 1);
});
