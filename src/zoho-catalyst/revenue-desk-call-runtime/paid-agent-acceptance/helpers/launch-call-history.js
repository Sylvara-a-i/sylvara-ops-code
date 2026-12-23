'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLaunchPhoneCandidate } = require('../../launch-phone-admission');
const { signature, NOW } = require('../../functions/revenue_desk_call_gateway/test/runtime-fixture');
const { callLookupKey } = require('../../functions/revenue_desk_call_gateway/lib/security');
const { openLaunchStore } = require('./launch-store.cjs');

const keySecret = 'synthetic-launch-phone-only-for-fixtures';
const eventSecret = 'synthetic-call-lookup-only-for-fixtures';
const verificationKey = 'synthetic-provider-key-only-for-fixtures';
const intake = { issue: 'Synthetic drip', serviceAddress: '12 Fictional Lane', callbackNumber: '+12025550107' };
const approval = {
  binding: { environment: 'development', profile: 'launch_v1', companyId: 'fixture-company',
    agentId: 'fixture-agent', configurationVersion: 'fixture-configuration', destinationId: 'fixture-office' },
  purpose: 'synthetic_launch_qa', authorizationId: 'fixture-permit', journeyId: 'fixture-journey',
  routeId: 'fixture-route', agentVersion: 7, routeModifiedAt: NOW - 20000,
  inboundWebhookUrl: 'https://example.invalid/fixture/launch',
  noticeVersion: 'fixture-notice', noticeDurationMs: 5000, testCaller: '+12025550101',
  receivingLine: '+12025550102', opensAt: NOW - 15000, expiresAt: NOW + 60000,
};

function signed(payload, time = NOW) {
  const rawBody = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  return { rawBody, signatureHeader: signature(rawBody, verificationKey, time) };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-phone-'));
  const connections = [];
  function connect() {
    const db = openLaunchStore(path.join(dir, 'fixture.sqlite'));
    connections.push(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const db = connect();
  const route = {
    phone_number_type: 'custom', last_modification_timestamp: approval.routeModifiedAt,
    phone_number: approval.receivingLine, inbound_webhook_url: approval.inboundWebhookUrl,
    inbound_agents: [], outbound_agents: [], inbound_sms_agents: [], outbound_sms_agents: [],
    inbound_sms_webhook_url: null, fallback_number: null,
  };
  const consent = {
    route: structuredClone(approval), status: 'verified_active', preConsentAudio: 'discarded',
    carrierCallRef: 'fixture-carrier', transferRef: 'a'.repeat(64), consentReceiptRef: 'fixture-receipt',
    noticeStartedAt: NOW - 10000, noticeCompletedAt: NOW - 5000,
    digits: [{ digit: '1', at: NOW - 2000 }], transferStartedAt: NOW - 1000,
  };
  const record = { consent, transfers: [] };
  const leg = { status: 'bridged', parentCallRef: consent.carrierCallRef,
    transferRef: consent.transferRef, legRef: 'fixture-leg', bridgedAt: NOW + 200 };
  const inbound = { call_id: 'fixture-call', from_number: approval.testCaller,
    to_number: approval.receivingLine, custom_sip_headers: { 'user-to-user': consent.transferRef + ';encoding=hex' } };
  const wire = (fields = {}, time = NOW) => signed({ event: 'call_inbound', call_inbound: { ...inbound, ...fields } }, time);
  const terminal = (metadata, fields = {}) => signed({ event: 'call_ended', call: {
    call_id: inbound.call_id, agent_id: approval.binding.agentId, agent_version: approval.agentVersion,
    start_timestamp: NOW + 100, end_timestamp: NOW + 5100, duration_ms: 5000,
    direction: 'inbound', from_number: approval.testCaller, to_number: approval.receivingLine,
    call_status: 'ended', metadata, ...fields,
  } }, NOW + 5200);
  const sends = [];
  const runtime = (connection = db, overrides = {}) => createLaunchPhoneCandidate({
    approval, keySecret, eventSecret, verificationKey, now: () => NOW + 6000,
    readRoute: id => id === approval.routeId ? [route] : [],
    admissions: connection.admissions, store: connection.store,
    readCarrierEvidence: ref => ref === consent.transferRef ? [record] : [],
    resolveEligibility: r => ({ status: 'eligible_normal_intake', operationKey: r.operationKey,
      binding: r.binding, payloadDigest: r.payloadDigest, ruleVersion: 'verified-correction',
      confirmedCallbackNumber: intake.callbackNumber }),
    handoff(request) {
      sends.push(request);
      return { status: 'accepted', operationKey: request.operationKey, binding: request.binding,
        payloadDigest: request.payloadDigest, receiptRef: 'fixture-provider' };
    },
    ...overrides,
  });
  const mapping = () => db.admissions.find(callLookupKey(eventSecret, inbound.call_id));
  async function authorize(phone = runtime()) {
    const { call_inbound: answer } = await phone.admit(wire());
    assert.equal(answer.override_agent_id, approval.binding.agentId);
    assert.equal(answer.override_agent_version, approval.agentVersion);
    record.transfers = [leg];
    return answer.metadata;
  }
  return { runtime, db, connect, route, consent, leg, inbound, record, wire, terminal, sends, mapping, authorize };
}

function untouched(f) {
  assert.equal(f.sends.length, 0);
  assert.equal(f.db.rows().length, 0);
}

// Exercise a signed Launch call and a separate SQLite reader. Any attempt to
// attach, send, or change a durable row from the history path fails this test.
async function launchHistoryFixture(t) {
  const f = fixture(t);
  const metadata = await f.authorize();
  const terminal = f.terminal(metadata);
  const reader = f.connect();
  const writes = [];
  function forbidden() {
    writes.push('write');
    throw new Error('Unexpected history write');
  }
  const read = (options = {}, request = terminal, facts = intake) => f.runtime(reader, {
    admissions: { find: reader.admissions.find, claim: forbidden, attach: forbidden },
    store: { unique: reader.store.unique, insertUnique: forbidden, mutate: forbidden },
    handoff: forbidden, readOfficeAcknowledgment: () => null, ...options,
  }).readHistory(request, facts);
  assert.equal(await read(), null);
  assert.equal(f.mapping().terminalKey, null);
  untouched(f);
  assert.equal((await f.runtime().finish(terminal, intake)).handoffStatus, 'sent');
  const rows = f.db.rows(), attached = f.mapping();
  t.after(() => assert.deepEqual(writes, []));
  return { f, metadata, terminal, read, assertUnchanged() {
    assert.equal(f.sends.length, 1);
    assert.deepEqual(f.db.rows(), rows);
    assert.deepEqual(f.mapping(), attached);
  } };
}

module.exports = { launchHistoryFixture, fixture, signed, untouched, approval, intake, keySecret, eventSecret, NOW };
