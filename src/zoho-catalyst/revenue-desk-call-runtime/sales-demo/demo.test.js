'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createDemo } = require('./index');
const { preparePlan } = require('./evidence');
const { signature, NOW } = require('../functions/revenue_desk_call_gateway/test/runtime-fixture');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { createLaunchQaMailEnvelope, intakeDigest } = require('../launch-catch-handoff');

const origin = 'https://demo.example.invalid';
const keySecret = 'synthetic-demo-fixture-storage-only';
const eventSecret = 'synthetic-demo-fixture-correlation-only';
const verificationKey = 'synthetic-demo-fixture-webhook-only';
const qaMailbox = 'demo@example.invalid';
const mailFrom = 'service@example.invalid';
const rejected = { call_inbound: { reject: true } };
const finalNumber = '+12025550109';
const headers = { 'x-logid': 'parent-a', 'x-aibridgeuuid': 'bridge-a' };

function binding(id, profile = 'sales_demo_v04') {
  const destination = keyedDigest(keySecret, 'launch-qa-mail-destination/1',
    ['development', profile, 'company-' + id, 'agent', 'revision-' + id, mailFrom, qaMailbox]);
  return { companyId: 'company-' + id, configurationVersion: 'revision-' + id, agentId: 'agent',
    destinationId: 'qa_' + destination, environment: 'development', profile };
}

function company(id) {
  const first = id === 'a';
  return { owner: 'staff', companyName: first ? 'Harbor Plumbing' : 'Pine & Vale',
    services: first ? ['Drains', 'Fixtures'] : ['Water heaters'], hours: first ? 'Mon-Fri 8-5 CT' : 'Daily 7-4 CT',
    serviceArea: first ? ['00010', '00011'] : ['00012'],
    route: { purpose: 'synthetic_demo_qa', binding: binding(id), authorizationId: 'approved-' + id,
      journeyId: 'visit-' + id, routeId: 'demo-route', agentVersion: 7, routeModifiedAt: NOW - 5000,
      inboundWebhookUrl: 'https://demo.example.invalid/admit', noticeVersion: 'notice-1',
      noticeDurationMs: 5000, keypadWindowMs: 5000, opensAt: NOW - 1, expiresAt: NOW + 120000,
      testCaller: '+12025550101', receivingLine: '+12025550102' } };
}

function fixture(t, changes = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-demo-'));
  const database = path.join(directory, 'test.demo.sqlite');
  const apps = new Set();
  const plans = [company('a'), company('b')];
  const tokens = {};
  const sessions = ['operator', 'operations', 'other'].map(role => {
    tokens[role] = randomBytes(32).toString('hex');
    return { role: role === 'other' ? 'operations' : role, owner: role === 'other' ? 'elsewhere' : 'staff',
      digest: createHash('sha256').update(tokens[role]).digest('hex'), expiresAt: NOW + 200000 };
  });
  const state = { at: NOW, submitted: [], inbox: [], office: [], confirmed: finalNumber };
  const route = { phone_number_type: 'custom', phone_number: plans[0].route.receivingLine,
    last_modification_timestamp: NOW - 5000, inbound_webhook_url: plans[0].route.inboundWebhookUrl,
    inbound_sms_webhook_url: null, inbound_agents: [], outbound_agents: [], inbound_sms_agents: [],
    outbound_sms_agents: [], fallback_number: null };
  const record = { consent: { route: preparePlan(plans[0], keySecret).route, status: 'verified_active',
    carrierCallRef: 'parent-a', transferRef: 'bridge-a', consentReceiptRef: 'consent-a', noticeStartedAt: NOW + 100,
    noticeCompletedAt: NOW + 5200, digits: [{ digit: '1', at: NOW + 6200 }], transferStartedAt: NOW + 6500,
    preConsentAudio: 'discarded' }, transfers: [] };
  const inbound = { call_id: 'call-a', from_number: plans[0].route.testCaller,
    to_number: plans[0].route.receivingLine, custom_sip_headers: { ...headers } };
  const data = { outcome: 'potential_job', coverage_trigger: 'AfterHours', customer_type: 'new',
    urgency: 'routine', sensitive_data_detected: false, caller_name: 'Alex Sample',
    callback_number: finalNumber, callback_number_confirmed: true,
    issue_summary: 'Slow drain', service_address: '15 Fiction Lane 00010', city_or_zip: '00010', service: 'Drains' };
  const config = { mode: 'offline_synthetic_v04', database, keySecret, eventSecret, verificationKey, plans,
    origin, sessions, mailFrom, qaMailbox, now: () => state.at, timeoutMs: 300,
    readRoute: id => id === 'demo-route' ? [route] : [],
    readCarrierEvidence: ref => ref.carrierCallRef === record.consent.carrierCallRef
      && ref.carrierLegRef === record.consent.transferRef ? [record] : [],
    readConfirmation: () => [{ callbackNumber: state.confirmed, status: 'final_confirmed',
      admissionKey: state.metadata.demo_admission, confirmedAt: NOW + 9800 }],
    submit(packet) {
      state.submitted.push(packet);
      return { operationKey: packet.operationKey, status: 'accepted', messageKey: packet.messageKey,
        receiptRef: 'submission-' + state.submitted.length };
    },
    readInbox: () => state.inbox, readOffice: () => state.office, ...changes };
  function start(overrides) {
    const instance = createDemo({ ...config, ...overrides });
    apps.add(instance);
    return instance;
  }
  const app = start();
  const reader = new DatabaseSync(database, { readOnly: true });
  t.after(() => {
    reader.close();
    for (const instance of apps) instance.close();
    fs.rmSync(directory, { force: true, recursive: true });
  });
  const rows = table => reader.prepare('SELECT * FROM ' + table).all();
  const get = (url = '/', role = 'operations', instance = app) =>
    instance.handle(new Request(origin + url, { headers: { cookie: '__Host-demo=' + tokens[role] } }));
  async function post(action, index = 0, role = 'operations', instance = app, from = origin, edits = {}) {
    const html = await (await get(action === 'reconcile' ? '/operations' : '/', role, instance)).text();
    const proof = [...html.matchAll(/name="proof" value="([0-9a-f]+)"/g)][index]?.[1];
    assert.ok(proof);
    const body = new URLSearchParams({ proof });
    if (action === 'prepare') {
      const p = company(html.includes('Harbor') && index === 0 ? 'a' : 'b');
      const { companyName, services, hours, serviceArea } = p;
      for (const [field, values] of Object.entries({ companyName, services, hours, serviceArea, ...edits })) {
        for (const value of [values].flat()) body.append(field, value);
      }
    }
    return instance.handle(new Request(origin + '/' + action, { method: 'POST', body: body.toString(),
      headers: { cookie: '__Host-demo=' + tokens[role], origin: from,
        'content-type': 'application/x-www-form-urlencoded' } }));
  }
  async function prepare(index = 0) {
    const response = await post('prepare', index);
    assert.equal(response.status, 303);
    state.result = response.headers.get('location');
    state.at = NOW + 7000;
  }
  function sign(payload, at = state.at) {
    const rawBody = Buffer.from(JSON.stringify(payload));
    return { rawBody, signatureHeader: signature(rawBody, verificationKey, at) };
  }
  const wire = patch => sign({ event: 'call_inbound', call_inbound: { ...inbound, ...patch } });
  function bridge(decision) {
    assert.equal(decision.call_inbound.override_agent_version, 7);
    state.metadata = decision.call_inbound.metadata;
    record.transfers = [{ status: 'bridged', parentCallRef: record.consent.carrierCallRef,
      transferRef: record.consent.transferRef, legRef: record.consent.transferRef, bridgedAt: NOW + 7300 }];
    state.at = NOW + 12000;
  }
  async function admit() {
    await prepare();
    const decision = await app.admit(wire());
    bridge(decision);
    return decision.call_inbound;
  }
  function terminal(kind, patch = {}) {
    const call = { ...inbound, agent_id: 'agent', agent_version: 7, start_timestamp: NOW + 7100,
      end_timestamp: NOW + 11100, duration_ms: 4000, direction: 'inbound', metadata: state.metadata,
      call_status: 'ended', disconnection_reason: 'user_hangup' };
    if (kind === 'call_analyzed') call.call_analysis = { custom_analysis_data: data,
      call_summary: 'Fictional request for drain service.' };
    return sign({ event: kind, call: { ...call, ...patch } });
  }
  function deliver() {
    const { message } = state.submitted[0];
    state.inbox = [{ inboxRef: 'observed-mail', receivedAt: state.at, from: message.from_email,
      to: message.to_email, cc: [], bcc: [], subject: message.subject, content: message.content }];
  }
  return { app, start, rows, state, database, config, plans, record, route, inbound, data, tokens, get, post, prepare,
    sign, wire, bridge, admit, deliver, ended: patch => terminal('call_ended', patch),
    analyzed: patch => terminal('call_analyzed', patch),
    stop(instance) { instance.close(); apps.delete(instance); } };
}

function empty(f) {
  assert.equal(f.rows('DemoRequests').length, 0);
  assert.equal(f.rows('DemoNotifications').length, 0);
  assert.equal(f.state.submitted.length, 0);
}

async function complete(f) {
  await f.admit();
  assert.equal(await f.app.receive(f.ended()), 'waiting');
  assert.equal(await f.app.receive(f.analyzed()), 'created');
}

test('disabled by default, no paid binding or caller-controlled recipient', async t => {
  const off = createDemo();
  assert.deepEqual(await off.admit({}), rejected);
  assert.equal(await off.receive({}), 'hold');
  assert.equal((await off.handle()).status, 503);
  const f = fixture(t);
  assert.throws(() => f.start({ qaMailbox: 'different@example.invalid' }));
  assert.throws(() => f.start({ qaMailbox: qaMailbox + ',another@example.invalid' }));
  for (const patch of [{ profile: 'launch_v1' }, { environment: 'production' }]) {
    const p = company('a');
    Object.assign(p.route.binding, patch);
    assert.throws(() => f.start({ plans: [p] }));
  }
  assert.throws(() => f.start({ plans: [{ ...company('a'), cc: qaMailbox }] }));
  assert.throws(() => f.start({ database: ':memory:' }));
  empty(f);
});

test('Launch phone envelope verifies the evidence-bound digest without accepting a plain digest', () => {
  const pin = binding('a', 'launch_v1');
  const plain = createLaunchQaMailEnvelope({ binding: pin, keySecret, mailFrom, qaMailbox });
  const phone = createLaunchQaMailEnvelope({ binding: pin, keySecret, mailFrom, qaMailbox }, 'a'.repeat(64));
  const intake = { issue: 'Drip', serviceAddress: 'Fiction Lane', callbackNumber: finalNumber };
  const r = { binding: pin, operationKey: 'launch_' + 'b'.repeat(64), intake,
    payloadDigest: intakeDigest(keySecret, intake, 'a'.repeat(64)) };
  assert.deepEqual(phone(r).to_email, [qaMailbox]);
  assert.throws(() => plain(r));
  assert.throws(() => phone({ ...r, payloadDigest: intakeDigest(keySecret, intake) }));
  assert.throws(() => phone({ ...r, payloadDigest: intakeDigest(keySecret, intake, 'b'.repeat(64)) }));
  assert.throws(() => phone({ ...r, intake: { ...intake, callbackNumber: '+12025550105' } }));
});

test('authenticated tablet views scope one result, protect actions and expire sessions', async t => {
  const f = fixture(t);
  assert.equal((await f.get('/', 'unknown')).status, 401);
  assert.equal((await f.get('/operations', 'operator')).status, 404);
  const home = await f.get();
  assert.match(home.headers.get('Cache-Control'), /no-store/);
  assert.match(home.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  const content = await home.text();
  assert.match(content, /Pine &amp; Vale/);
  assert.match(content, /width=device-width/);
  assert.doesNotMatch(content, /<script|<iframe|@import|https?:\/\/[^"]+\.invalid/);
  assert.equal((await f.post('prepare', 0, 'operations', f.app, 'https://outside.invalid')).status, 409);
  assert.equal((await f.post('close')).status, 409);
  assert.equal(f.rows('DemoVisits').length, 0);
  await f.prepare();
  assert.equal((await f.get(f.state.result, 'other')).status, 404);
  assert.equal((await f.get(f.state.result, 'operator')).status, 404);
  const view = await (await f.get(f.state.result)).text();
  assert.match(view, /Waiting for the call/);
  assert.doesNotMatch(view, /Operations|Pine|provider|company-a|visit-a|__Host-/);
  f.state.at = NOW + 200000;
  assert.equal((await f.get(f.state.result)).status, 401);
});

test('two companies use immutable per-visit variables, same line, no stale result or old bridge', async t => {
  const f = fixture(t);
  f.plans[0].companyName = 'Modified after construction';
  const a = await f.admit();
  assert.deepEqual(a.dynamic_variables, { company_name: 'Harbor Plumbing', services: 'Drains, Fixtures',
    business_hours: 'Mon-Fri 8-5 CT', service_area: '00010, 00011' });
  await f.app.receive(f.ended());
  await f.app.receive(f.analyzed());
  const old = f.state.result;
  const stale = f.ended();
  assert.match(await (await f.get(old)).text(), /Slow drain/);
  assert.equal((await f.post('close')).status, 303);
  assert.equal((await f.get(old)).status, 404);
  const text = await (await f.get()).text();
  assert.doesNotMatch(text, /Harbor/);
  const result = await f.post('prepare');
  assert.equal(result.status, 303);
  const next = result.headers.get('location');
  assert.notEqual(next, old);
  assert.equal(await f.app.receive(stale), 'private_settlement');
  assert.doesNotMatch(await (await f.get(next)).text(), /Harbor|Slow drain|55501/);
  assert.deepEqual(await f.app.admit(f.wire()), rejected);
  const at = f.state.at;
  f.record.transfers = [];
  Object.assign(f.record.consent, { route: preparePlan(company('b'), keySecret).route, carrierCallRef: 'parent-b',
    consentReceiptRef: 'consent-b', transferRef: 'bridge-b', noticeStartedAt: at + 100, noticeCompletedAt: at + 5200,
    digits: [{ digit: '1', at: at + 6200 }], transferStartedAt: at + 6600 });
  f.state.at = at + 7000;
  f.inbound.call_id = 'call-b';
  f.inbound.custom_sip_headers = { 'x-logid': 'parent-b', 'x-aibridgeuuid': 'bridge-b' };
  const { call_inbound: b } = await f.app.admit(f.wire());
  assert.deepEqual(b.dynamic_variables, { company_name: 'Pine & Vale', services: 'Water heaters',
    business_hours: 'Daily 7-4 CT', service_area: '00012' });
  f.state.metadata = b.metadata;
  Object.assign(f.data, { service: 'Water heaters', issue_summary: 'Heater drip',
    service_address: '16 Fiction Lane 00012', city_or_zip: '00012' });
  f.record.transfers = [{ status: 'bridged', parentCallRef: 'parent-b', transferRef: 'bridge-b',
    legRef: 'bridge-b', bridgedAt: at + 7300 }];
  f.state.at = at + 12000;
  const worker = f.start({ plans: [company('b')], readConfirmation: () => [{ callbackNumber: finalNumber,
    status: 'final_confirmed', admissionKey: b.metadata.demo_admission, confirmedAt: at + 9800 }] });
  const times = { start_timestamp: at + 7100, end_timestamp: at + 11100 };
  assert.equal(await worker.receive(f.analyzed(times)), 'waiting');
  assert.equal(await worker.receive(f.ended(times)), 'created');
  assert.equal(f.rows('DemoRequests').length, 2);
  const second = await (await f.get(next)).text();
  assert.match(second, /Heater drip/);
  assert.doesNotMatch(second, /Harbor|Slow drain|00010/);
  assert.notEqual(f.state.submitted[0].operationKey, f.state.submitted[1].operationKey);
});

test('missing, early, wrong, repeated or withdrawn consent and route drift never admit', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.app.admit(f.wire()), rejected);
  await f.prepare();
  const consent = f.record.consent;
  const valid = consent.digits;
  const early = { digit: '1', at: NOW + 2000 };
  for (const digits of [[], [early], [early, ...valid], [...valid, ...valid], [{ digit: '1', at: NOW + 5200 }],
    [{ digit: '2', at: NOW + 6000 }], [{ digit: '1', at: NOW + 6600 }]]) {
    consent.digits = digits;
    assert.deepEqual(await f.app.admit(f.wire()), rejected);
  }
  consent.digits = valid;
  for (const [key, value] of Object.entries({ preConsentAudio: 'unknown', status: 'withdrawn',
    route: preparePlan(company('b'), keySecret).route, noticeStartedAt: NOW - 1, noticeCompletedAt: NOW + 4100 })) {
    const previous = consent[key];
    consent[key] = value;
    assert.deepEqual(await f.app.admit(f.wire()), rejected);
    consent[key] = previous;
  }
  for (const config of [{ inbound_agents: ['default'] }, { fallback_number: '+12025550104' },
    { last_modification_timestamp: NOW }, { inbound_webhook_url: null }]) {
    const worker = f.start({ readRoute: () => [{ ...f.route, ...config }] });
    assert.deepEqual(await worker.admit(f.wire()), rejected);
  }
  assert.equal(f.rows('DemoCalls').length, 0);
  empty(f);
});

test('exact signed call and both headers required with no default and no alternate route', async t => {
  const f = fixture(t);
  await f.prepare();
  for (const patch of [{ custom_sip_headers: undefined }, { custom_sip_headers: { ...headers, extra: 'b' } },
    { custom_sip_headers: { ...headers, 'x-logid': 'other' } }, { agent_id: 'agent' },
    { from_number: '+12025550104' }, { to_number: '+12025550104' }, { call_id: undefined }]) {
    assert.deepEqual(await f.app.admit(f.wire(patch)), rejected);
  }
  for (const request of [{ ...f.wire(), signatureHeader: 'bad' }, { ...f.wire(), rawBody: Buffer.from('[]') }]) {
    assert.deepEqual(await f.app.admit(request), rejected);
  }
  const drift = f.start({ plans: [{ ...company('a'), hours: 'Changed' }] });
  assert.deepEqual(await drift.admit(f.wire()), rejected);
  assert.equal((await f.get(f.state.result, 'operations', drift)).status, 409);
  const missing = f.start({ readRoute: () => [] });
  assert.deepEqual(await missing.admit(f.wire()), rejected);
  assert.equal(f.rows('DemoCalls').length, 0);
});

test('late events, expiry and closure never open another call or expose a previous result', async t => {
  const f = fixture(t);
  await f.admit();
  assert.equal(await f.app.receive(f.analyzed()), 'waiting');
  f.state.at = NOW + 120000;
  assert.equal(await f.app.receive(f.ended()), 'private_settlement');
  assert.deepEqual(await f.app.admit(f.wire()), rejected);
  assert.equal((await f.get(f.state.result)).status, 404);
  assert.doesNotMatch(await (await f.get('/')).text(), /Harbor|Pine/);
  assert.equal(f.rows('DemoRequests').length, 1);
  assert.equal(f.rows('DemoNotifications').length, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('two connections contend for one call and one delivery, including reordered events and restarts', async t => {
  const f = fixture(t);
  const peer = f.start();
  await f.prepare();
  const attempts = await Promise.all([f.app.admit(f.wire()), peer.admit(f.wire({ call_id: 'other-call' }))]);
  assert.equal(attempts.filter(x => x.call_inbound.reject).length, 1);
  if (attempts[0].call_inbound.reject) f.inbound.call_id = 'other-call';
  f.bridge(attempts.find(x => !x.call_inbound.reject));
  assert.equal(await peer.receive(f.analyzed()), 'waiting');
  assert.equal(await f.app.receive(f.analyzed()), 'waiting');
  empty(f);
  f.stop(peer);
  const fresh = f.start();
  const results = await Promise.all([fresh.receive(f.ended()), f.app.receive(f.ended()), fresh.receive(f.analyzed())]);
  assert.equal(results.filter(x => x === 'created').length, 1);
  assert.equal(f.rows('DemoCalls').length, 1);
  assert.equal(f.rows('DemoEvents').length, 2);
  assert.equal(f.rows('DemoRequests').length, 1);
  const [claim] = f.rows('DemoNotifications');
  assert.equal(claim.status, 'accepted');
  assert.equal(claim.inboxRef, null);
  assert.equal(claim.officeRef, null);
  assert.equal(f.state.submitted.length, 1);
  const { message } = f.state.submitted[0];
  assert.deepEqual(message.to_email, [qaMailbox]);
  assert.match(message.content, /Slow drain/);
  assert.match(message.content, /15 Fiction Lane/);
  assert.ok(message.content.includes(finalNumber) && !message.content.includes(f.inbound.from_number));
  assert.equal(Object.hasOwn(message, 'cc'), false);
  assert.doesNotMatch(JSON.stringify(f.rows('DemoEvents')), /call_id|transcript|call-a|parent-a|bridge-a/);
  const report = JSON.parse(f.rows('DemoRequests')[0].report);
  assert.equal(report.action, 'internal_review');
  assert.equal(report.fit, 'in_area');
  assert.equal(report.callbackNumber, finalNumber);
  assert.equal(await f.start().receive(f.ended()), 'replay');
  assert.equal(f.state.submitted.length, 1);
});

test('signed terminal evidence must match leg, route, agent, admission, callback and event times', async t => {
  const f = fixture(t);
  await f.admit();
  for (const patch of [{ call_id: 'other' }, { agent_version: 8 }, { direction: 'outbound' },
    { metadata: { demo_admission: 'other' } }, { custom_sip_headers: { ...headers, 'x-logid': 'other' } }]) {
    assert.equal(await f.app.receive(f.ended(patch)), 'hold');
  }
  assert.equal(await f.app.receive({ ...f.analyzed(), signatureHeader: '' }), 'hold');
  f.record.transfers[0].legRef = 'other';
  assert.equal(await f.app.receive(f.ended()), 'hold');
  f.record.transfers[0].legRef = 'bridge-a';
  f.route.inbound_agents = ['stale'];
  assert.equal(await f.app.receive(f.ended()), 'hold');
  f.route.inbound_agents = [];
  assert.equal(await f.app.receive(f.ended()), 'waiting');
  assert.equal(await f.app.receive(f.analyzed({ start_timestamp: NOW + 7101, duration_ms: 3999 })), 'conflict');
  assert.equal(await f.app.receive(f.analyzed()), 'hold');
  empty(f);
});

test('contradictory analysis never wins by arrival order', async t => {
  const f = fixture(t);
  await f.admit();
  assert.equal(await f.app.receive(f.analyzed()), 'waiting');
  f.data.issue_summary = 'Another issue';
  assert.equal(await f.app.receive(f.analyzed()), 'conflict');
  assert.equal(await f.app.receive(f.ended()), 'hold');
  empty(f);
});

for (const [name, patch] of Object.entries({
  unconfirmed: { callback_number_confirmed: false }, prior: { callback_number: '+12025550108' },
  sensitive: { sensitive_data_detected: true }, emergency: { urgency: 'immediate_danger' },
  injection: { subject: 'extra' }, mismatch: { service: 'Water heaters' }, missing: { service_address: null },
})) {
  test('no handoff with ' + name + ' analysis', async t => {
    const f = fixture(t);
    Object.assign(f.data, patch);
    await f.admit();
    assert.equal(await f.app.receive(f.ended()), 'waiting');
    assert.equal(await f.app.receive(f.analyzed()), 'conflict');
    assert.equal(f.rows('DemoEvents').find(x => x.kind === 'call_analyzed').facts, null);
    empty(f);
  });
}

test('urgent unavailable and out-of-area results have no ordinary notification', async t => {
  for (const patch of [{ outcome: 'urgent_potential_job', urgency: 'urgent' },
    { outcome: 'out_of_area', city_or_zip: '00015', service_address: '19 Fiction Lane 00015' },
    { outcome: 'unsupported_service', service: 'Other' }]) {
    const f = fixture(t);
    Object.assign(f.data, patch);
    await complete(f);
    assert.equal(f.rows('DemoNotifications').length, 0);
    assert.equal(f.state.submitted.length, 0);
    assert.match(await (await f.get(f.state.result)).text(), /Urgent request unresolved|Outside service scope/);
  }
});

test('lost submission reply is reconciled once by inbox and separately by a human receipt', async t => {
  const f = fixture(t, { submit(packet) { f.state.submitted.push(packet); throw new Error('lost reply'); } });
  await complete(f);
  const claims = () => f.rows('DemoNotifications')[0];
  assert.equal(claims().status, 'uncertain');
  f.stop(f.app);
  const peer = f.start();
  assert.equal(await peer.receive(f.analyzed()), 'replay');
  const reconcile = () => f.post('reconcile', 0, 'operations', peer);
  assert.equal((await reconcile()).status, 409);
  f.deliver();
  const [hit] = f.state.inbox;
  for (const hits of [[hit, hit], [{ ...hit, to: ['other@example.invalid'] }],
    [{ ...hit, bcc: ['copy@example.invalid'] }], [{ ...hit, content: 'other' }]]) {
    f.state.inbox = hits;
    assert.equal((await reconcile()).status, 409);
  }
  assert.equal(claims().inboxRef, null);
  f.state.inbox = [hit];
  assert.equal((await reconcile()).status, 303);
  assert.equal(claims().inboxRef, hit.inboxRef);
  assert.equal(claims().providerRef, null);
  assert.equal(claims().officeRef, null);
  const proof = { status: 'office_acknowledged', officeRef: 'human-ref', operationKey: claims().operationKey,
    inboxRef: 'other', at: f.state.at };
  f.state.office = [proof];
  assert.equal((await reconcile()).status, 409);
  assert.equal(claims().officeRef, null);
  proof.inboxRef = hit.inboxRef;
  assert.equal((await reconcile()).status, 303);
  assert.equal(claims().officeRef, 'human-ref');
  assert.equal(claims().status, 'uncertain');
  assert.equal(f.state.submitted.length, 1);
  const internal = await (await f.get('/operations', 'operations', peer)).text();
  assert.match(internal, /Acknowledged/);
  assert.doesNotMatch(internal, /human-ref|parent-a|bridge-a/);
});

test('escaped presentation and no raw operational evidence on the result screen', async t => {
  const f = fixture(t);
  f.data.issue_summary = '<img src=x onerror=alert(1)>';
  await complete(f);
  const html = await (await f.get(f.state.result)).text();
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img|parent-a|bridge-a|Operations|Provider accepted|demo_|example.invalid/);
  assert.match(await (await f.get('/operations')).text(), /Submitted/);
  assert.equal(f.rows('DemoNotifications')[0].officeRef, null);
});

test('timeout, receipt mismatch and failure after commit never grant another submission', async t => {
  for (const mode of ['timeout', 'bad', 'lost']) {
    const f = fixture(t, { timeoutMs: 80, submit(packet) {
      f.state.submitted.push(packet);
      if (mode === 'timeout') return new Promise(() => {});
      if (mode === 'bad') return { status: 'accepted', receiptRef: 'x', operationKey: 'wrong', messageKey: packet.messageKey };
      f.stop(f.app);
      throw new Error('connection lost');
    } });
    await f.admit();
    await f.app.receive(f.ended());
    await f.app.receive(f.analyzed());
    assert.equal(f.rows('DemoNotifications')[0].status, mode === 'lost' ? 'pending' : 'uncertain');
    assert.equal(await f.start().receive(f.ended()), 'replay');
    assert.equal(f.state.submitted.length, 1);
  }
});

test('operator edits are restricted to the signed catalog and reflected in this one admission', async t => {
  const a = { ...company('a'), alternatives: { names: ['Harbor North'], hours: ['Sat 8-12 CT'] } };
  const f = fixture(t, { plans: [a] });
  const edits = { companyName: 'Harbor North', services: ['Fixtures'], hours: 'Sat 8-12 CT', serviceArea: ['00011'] };
  const edit = fields => f.post('prepare', 0, 'operations', f.app, origin, fields);
  for (const changes of [{ services: [] }, { companyName: 'Other' }, { serviceArea: ['12345'] },
    { services: ['Drains', 'Drains'] }, { hours: 'Anytime' }, { destination: 'other' }]) {
    assert.equal((await edit(changes)).status, 409);
  }
  assert.equal((await edit(edits)).status, 303);
  f.state.at = NOW + 7100;
  assert.deepEqual(await f.app.admit(f.wire()), rejected);
  f.record.consent.route = preparePlan(a, keySecret, edits).route;
  assert.deepEqual((await f.start().admit(f.wire())).call_inbound.dynamic_variables, {
    company_name: 'Harbor North', services: 'Fixtures', business_hours: 'Sat 8-12 CT', service_area: '00011' });
});

test('late A completes privately after B opens on that line with only B in the current catalog', async t => {
  const f = fixture(t);
  await f.admit();
  assert.equal(await f.app.receive(f.ended()), 'waiting');
  assert.equal((await f.post('close')).status, 303);
  const b = await f.post('prepare');
  assert.equal(b.status, 303);
  f.stop(f.app);
  const peer = f.start({ plans: [company('b')], readRoute() { throw new Error('must not use B'); } });
  f.state.at += 1000;
  assert.equal(await peer.receive(f.analyzed()), 'private_settlement');
  assert.equal(await peer.receive(f.ended()), 'private_settlement');
  const [request] = f.rows('DemoRequests');
  assert.equal(request.operationKey, f.rows('DemoCalls')[0].operationKey);
  assert.match(request.report, /Slow drain/);
  assert.equal(f.rows('DemoNotifications').length, 0);
  assert.equal(f.state.submitted.length, 0);
  const bHtml = await (await f.get(b.headers.get('location'), 'operations', peer)).text();
  assert.match(bHtml, /Pine &amp; Vale/);
  assert.doesNotMatch(bHtml, /Harbor|Slow drain|Alex Sample/);
  assert.doesNotMatch(await (await f.get('/operations', 'operations', peer)).text(), /Harbor|Slow drain|Alex/);
  assert.equal((await f.get(f.state.result, 'operations', peer)).status, 404);
});

test('expired webhook signature cannot settle a visit, freshly signed late event remains private', async t => {
  const f = fixture(t);
  await f.admit();
  assert.equal(await f.app.receive(f.ended()), 'waiting');
  const stale = f.analyzed();
  f.state.at += 310000;
  assert.equal(await f.app.receive(stale), 'hold');
  empty(f);
  assert.equal(await f.app.receive(f.analyzed()), 'private_settlement');
  assert.equal(f.state.submitted.length, 0);
});

test('provider extras are projected away after verification and stale numbers never survive corrections', async t => {
  const f = fixture(t);
  await f.admit();
  const extras = { call_type: 'phone_call', transcript: 'omitted-synthetic-artifact',
    transcript_object: [{ role: 'user', content: 'omitted-synthetic-artifact' }],
    recording_url: 'https://example.invalid/omitted-synthetic-artifact', public_log_url: 'omitted-synthetic-artifact',
    agent_name: 'Fixture', latency: { e2e: { p50: 215 } }, call_cost: { combined_cost: 0 },
    retell_llm_dynamic_variables: { company_name: 'Harbor Plumbing', auxiliary: 'omitted-synthetic-artifact' } };
  f.data.issue_summary = 'Drip, previous +1 (202) 555-0107';
  f.data.service_address = '15 Fiction Lane (202.555.0107) Test City 00010';
  const call_analysis = { custom_analysis_data: f.data, call_summary: 'Replaced 2025550107 with ' + finalNumber,
    call_successful: true, user_sentiment: 'Neutral', in_voicemail: false, agent_task_completion_score: 1 };
  assert.equal(await f.app.receive(f.ended(extras)), 'waiting');
  assert.equal(await f.app.receive(f.analyzed({ ...extras, call_analysis })), 'created');
  const html = await (await f.get(f.state.result)).text();
  assert.match(html, /Alex Sample/);
  assert.ok(html.includes(finalNumber));
  const combined = JSON.stringify([html, f.state.submitted, f.rows('DemoEvents'), f.rows('DemoRequests'),
    f.rows('DemoNotifications'), f.rows('DemoVisits'), f.rows('DemoCalls')]);
  assert.doesNotMatch(combined, /555[. -]?0107|omitted-synthetic-artifact|transcript_object|recording_url|user_sentiment/);
  assert.equal(f.state.submitted[0].message.content.split(finalNumber).length, 2);
});

test('temporary confirmation outage accepts safe redelivery but a conflicting value stays held', async t => {
  const f = fixture(t);
  await f.admit();
  await f.app.receive(f.ended());
  const stalled = f.start({ timeoutMs: 60, readConfirmation: () => new Promise(() => {}) });
  assert.equal(await stalled.receive(f.analyzed()), 'hold');
  assert.equal(f.rows('DemoCalls')[0].conflict, 0);
  assert.equal(f.rows('DemoEvents').length, 1);
  empty(f);
  assert.equal(await f.start().receive(f.analyzed()), 'created');
  assert.equal(f.state.submitted.length, 1);
  const g = fixture(t);
  await g.admit();
  await g.app.receive(g.ended());
  g.state.confirmed = '+12025550108';
  assert.equal(await g.app.receive(g.analyzed()), 'conflict');
  g.state.confirmed = finalNumber;
  assert.equal(await g.start().receive(g.analyzed()), 'hold');
  empty(g);
});

test('reopen after durable request and before claim recovers once, only while active', async t => {
  for (const closed of [true, false]) {
    const f = fixture(t);
    await f.admit();
    await f.app.receive(f.ended());
    const control = new DatabaseSync(f.database);
    control.exec("CREATE TRIGGER stop_before_claim BEFORE INSERT ON DemoNotifications BEGIN SELECT RAISE(ABORT, 'test'); END");
    assert.equal(await f.app.receive(f.analyzed()), 'hold');
    assert.equal(f.rows('DemoRequests').length, 1);
    assert.equal(f.rows('DemoNotifications').length, 0);
    control.exec('DROP TRIGGER stop_before_claim');
    control.close();
    if (closed) assert.equal((await f.post('close')).status, 303);
    f.stop(f.app);
    const workers = [f.start(), f.start()];
    const receipts = await Promise.all(workers.map(w => w.receive(f.analyzed())));
    assert.deepEqual(receipts, Array(2).fill(closed ? 'private_settlement' : 'replay'));
    assert.equal(f.rows('DemoRequests').length, 1);
    assert.equal(f.rows('DemoNotifications').length, closed ? 0 : 1);
    assert.equal(f.state.submitted.length, closed ? 0 : 1);
  }
});

test('receipt time survives restart and closed visit reconciliation never sends or claims follow-up', async t => {
  const f = fixture(t);
  await complete(f);
  f.state.at += 600;
  f.deliver();
  f.state.at += 800;
  assert.equal((await f.post('reconcile')).status, 303);
  const [receipt] = f.rows('DemoNotifications');
  assert.equal(receipt.receivedAt, NOW + 12600);
  const ops = await (await f.get('/operations')).text();
  assert.ok(ops.includes(new Date(receipt.receivedAt).toISOString()));
  assert.match(ops, /Human follow-up<\/dt><dd>Unverified/);
  assert.equal((await f.post('close')).status, 303);
  f.state.office = [{ operationKey: receipt.operationKey, inboxRef: receipt.inboxRef,
    status: 'office_acknowledged', officeRef: 'person', at: f.state.at }];
  f.stop(f.app);
  const fresh = f.start({ plans: [company('b')] });
  assert.equal((await f.post('reconcile', 0, 'operations', fresh)).status, 303);
  assert.equal(f.rows('DemoNotifications')[0].acknowledgedAt, f.state.at);
  assert.equal(f.state.submitted.length, 1);
  assert.doesNotMatch(await (await f.get('/operations', 'operations', fresh)).text(), /Alex|Harbor/);
});

test('an altered durable projection cannot be displayed or reconciled', async t => {
  const f = fixture(t);
  await complete(f);
  const db = new DatabaseSync(f.database);
  db.prepare("UPDATE DemoRequests SET report='{}'").run();
  db.close();
  assert.equal((await f.get(f.state.result)).status, 409);
  assert.equal(await f.app.receive(f.ended()), 'hold');
  assert.equal(f.state.submitted.length, 1);
});

test('definitive correlated rejection remains failed and is never retried', async t => {
  const f = fixture(t, { submit(packet) {
    f.state.submitted.push(packet);
    return { operationKey: packet.operationKey, messageKey: packet.messageKey,
      status: 'rejected', receiptRef: 'definite-failure' };
  } });
  await complete(f);
  assert.equal(f.rows('DemoNotifications')[0].status, 'failed');
  assert.equal(f.rows('DemoNotifications')[0].providerRef, null);
  assert.equal(await f.start().receive(f.ended()), 'replay');
  assert.equal(f.state.submitted.length, 1);
  const html = await (await f.get(f.state.result)).text();
  assert.match(html, /Failed/);
  assert.doesNotMatch(html, /definite-failure|Submitted|Request ID/);
  assert.doesNotMatch(await (await f.get('/operations')).text(), /Check receipt/);
});

test('sample and practice stay separate from the current result and all receipt identifiers', async t => {
  const f = fixture(t);
  assert.equal((await f.get('/sample', 'unknown')).status, 401);
  const before = await (await f.get('/sample')).text();
  assert.match(before, /Sample Seven-Day Report/);
  assert.match(before, /Illustrative figures/);
  assert.match(before, /4 connected calls/);
  const scenario = await (await f.get('/scenario')).text();
  assert.match(scenario, /Fictional practice scenario/);
  assert.match(scenario, /0107[\s\S]*0109/);
  assert.equal(f.rows('DemoVisits').length, 0);
  await complete(f);
  f.state.at += 200;
  f.deliver();
  const observed = f.state.at;
  f.state.at += 300;
  f.state.office = [{ operationKey: f.state.submitted[0].operationKey, inboxRef: 'observed-mail',
    status: 'office_acknowledged', officeRef: 'person', at: f.state.at }];
  assert.equal((await f.post('reconcile')).status, 303);
  const result = await (await f.get(f.state.result)).text();
  assert.ok(result.includes(new Date(observed).toISOString()));
  assert.match(result, /Submitted[\s\S]*Verified[\s\S]*Acknowledged[\s\S]*Human follow-up<\/dt><dd>Unverified/);
  assert.doesNotMatch(result, /person|observed-mail|demo_|parent-a|Request ID|Sample report|0107/);
  const after = await (await f.get('/sample')).text();
  assert.doesNotMatch(after, /Harbor|Slow drain|Alex Sample|observed-mail|Submitted|0109/);
  assert.equal(f.state.submitted.length, 1);
});

test('keypad timeout applies after full playback and a conflicting business echo prevents handoff', async t => {
  const f = fixture(t);
  await f.prepare();
  f.state.at = NOW + 12000;
  f.record.consent.digits[0].at = NOW + 10201;
  f.record.consent.transferStartedAt = NOW + 11000;
  assert.deepEqual(await f.app.admit(f.wire()), rejected);
  assert.equal(f.rows('DemoCalls').length, 0);
  const g = fixture(t);
  await g.admit();
  await g.app.receive(g.ended());
  assert.equal(await g.app.receive(g.analyzed({
    retell_llm_dynamic_variables: { company_name: 'Other Plumbing' },
  })), 'conflict');
  empty(g);
});
