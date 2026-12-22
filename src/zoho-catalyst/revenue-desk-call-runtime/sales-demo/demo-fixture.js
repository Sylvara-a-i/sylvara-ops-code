'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createDemo } = require('./index');
const { createCatalystEffects, createAliasEffects, createAssignmentEffects } = require('./catalyst-effects');
const { preparePlan } = require('./evidence');
const { signature, NOW } = require('../functions/revenue_desk_call_gateway/test/runtime-fixture');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

const origin = 'https://demo.example.invalid';
const devOrigin = 'https://demo.development.catalystserverless.com';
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
    services: first ? ['Drains', 'Fixtures'] : ['Water heaters'], hours: first ? 'Mon-Fri 8 AM-5 PM CT' : 'Daily 7-4 CT',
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
  const plans = changes.plans ?? [company('a'), company('b')];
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
    instance.handle(new Request(config.origin + url, { headers: { cookie: '__Host-demo=' + tokens[role] } }));
  async function post(action, index = 0, role = 'operations', instance = app, from = config.origin, edits = {}) {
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
    return instance.handle(new Request(config.origin + '/' + action, { method: 'POST', body: body.toString(),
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

// Parse the actual multipart wire bytes rather than echoing the original
// application packet. The mailbox readback is supplied separately.
const mailTarget = { orgId: '901', projectId: '101' };
function catalystSender(identity, receive) {
  return { ...identity, ...mailTarget, connectionId: 'send', address: mailFrom, retries: 0,
    scope: 'ZohoCatalyst.email.CREATE', soleRecipient: qaMailbox,
    senderVerified: true, domainVerified: true, builtIn: true,
    async fetch(url, init) {
      assert.equal(init.method, 'POST');
      assert.equal(url, 'https://api.catalyst.zoho.com/baas/v1/project/101/email/send');
      const form = await new Response(init.body, { headers: init.headers }).formData();
      assert.deepEqual([...form.keys()], ['from_email', 'to_email', 'subject', 'content', 'html_mode']);
      assert.equal(form.get('html_mode'), 'false');
      const data = { ...Object.fromEntries(form), to_email: form.getAll('to_email'), html_mode: false,
        isAsync: false, project_details: { id: 101, project_type: 'Live' } };
      return receive(data, url, init);
    } };
}

function originalMail(message) {
  return [
    'From: ' + mailFrom, 'To: ' + qaMailbox, 'Subject: ' + message.subject,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit',
    '', message.content.replace(/\r?\n/g, '\r\n'), '',
  ].join('\r\n');
}

// Cold workers use independent clients over one synthetic table and its
// two unique columns. No fixture stands in for hosted contention evidence.
function demoEffects(secret = keySecret) {
  const rows = new Map();
  const state = { lose: false, mismatch: false, hide: false, reads: 0, batches: [], attempts: [] };
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const writer = { app: { config }, projectId: config.projectId };
  async function insert(target, row) {
    assert.equal(target.app, writer.app);
    state.attempts.push(row.KIND);
    if (row.KIND === state.rejectKind) throw new Error('rejected');
    if ([...rows.values()].some(prior => ['OPERATION_KEY', 'CALL_KEY']
      .some(name => prior[name] === row[name]))) return 'duplicate';
    rows.set(row.OPERATION_KEY, { ...row, ROWID: String(rows.size + 1) });
    if (state.lose) throw new Error('reply lost');
    if (row.KIND === 'admission') await state.pauseAdmission?.();
    if (row.KIND === state.pauseAction) await state.pauseCommand();
    return state.outcome ?? 'success';
  }
  const auditor = { config, zcql: () => ({ executeZCQLQuery(q) {
    state.reads++;
    if (state.unavailable) throw new Error('audit unavailable');
    const binding = /BINDING = '([0-9a-f]{64})'/.exec(q)?.[1];
    const list = q.startsWith('SELECT * FROM DemoVoiceEffectsV1 WHERE OPERATION_KEY IN (');
    const keys = list ? [...q.matchAll(/'([0-9a-f]{64})'/g)].map(match => match[1])
      : [...q.matchAll(/OPERATION_KEY = '([0-9a-f]{64})'/g)].map(match => match[1]);
    const checks = [...rows.values()].filter(row => binding && row.BINDING === binding);
    if (q.startsWith('SELECT * FROM DemoVoiceEffectsV1 WHERE BINDING = ')) {
      assert.match(q, /^SELECT \* FROM DemoVoiceEffectsV1 WHERE BINDING = '[0-9a-f]{64}'( OR OPERATION_KEY = '[0-9a-f]{64}'){2} LIMIT 13$/);
      if (state.historyUnavailable) throw new Error('history unavailable');
      for (const key of keys) if (rows.has(key)) checks.push(rows.get(key));
      return (state.history || checks).slice(0, 13).reverse().map(DemoVoiceEffectsV1 => ({ DemoVoiceEffectsV1 }));
    }
    assert.ok(list ? keys.length > 5 && keys.length <= 15 : keys.length > 0 && keys.length <= 5);
    assert.equal(new Set(keys).size, keys.length);
    if (q.startsWith('SELECT OPERATION_KEY FROM DemoVoiceEffectsV1 WHERE ')) {
      state.onAbsenceRead?.();
      if (binding) assert.equal(keys.length, 4);
      else assert.equal(q, 'SELECT OPERATION_KEY FROM DemoVoiceEffectsV1 WHERE '
        + keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ') + ' LIMIT 1');
      if (state.outcomesUnavailable) throw new Error('audit unavailable');
      if (checks.length) return [{ OPERATION_KEY: checks[0].OPERATION_KEY }];
      return keys.filter(k => rows.has(k)).map(OPERATION_KEY => ({ OPERATION_KEY })).slice(0, 1);
    }
    const where = list ? 'OPERATION_KEY IN (' + keys.map(key => "'" + key + "'").join(', ') + ')'
      : keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ');
    assert.equal(q, 'SELECT * FROM DemoVoiceEffectsV1 WHERE ' + where + ' LIMIT ' + (keys.length + 1));
    const result = keys.reverse().flatMap(key => {
      const row = rows.get(key);
      state.onRead?.(key);
      if (row?.KIND === 'notification') state.onNotificationRead?.();
      return !row || state.hide || state.hideKind === row.KIND ? []
        : [{ DemoVoiceEffectsV1: state.mismatch ? { ...row, CONTENT: 'changed' } : row }];
    });
    if (keys.length === 2) {
      state.pairs = (state.pairs || 0) + 1;
    } else if (keys.length > 2) {
      state.batches.push(keys.length);
      state.onProgressBatch?.();
    }
    return result;
  } }) };
  const options = { environment: 'development', writer, auditor, table: 'DemoVoiceEffectsV1', keySecret: secret, timeoutMs: 300 };
  const open = () => createCatalystEffects(options, insert);
  const { writer: excluded, ...auditOnly } = options;
  const alias = receiver => receiver ? createAliasEffects(options, insert) : createAliasEffects(auditOnly);
  const assignment = callKey => createAssignmentEffects({ ...options, callKey }, insert);
  return { options, open, alias, assignment, store: open(), state, rows, insert };
}

function mailboxSettings(f, readerOnly) {
  const shared = { environment: 'Development', dataCenter: 'US', expiresAt: NOW + 150000 };
  const ok = data => Response.json({ status: { code: 200, description: 'success' }, data });
  const outbound = readerOnly ? undefined : catalystSender(shared, data => {
    f.state.submitted.push(data);
    f.state.at += f.state.acceptanceDelay ?? 0;
    if (f.state.lost) throw new Error('no acknowledgment');
    return Response.json({ status: 'success', data });
  });
  const audit = { ...shared, retries: 0, connectionId: 'auditor', accountId: '200', address: qaMailbox,
    scope: 'ZohoMail.messages.READ', inboxFolderId: '500', forwardingDisabled: true, dedicated: true,
    fetch(url, init) {
      assert.equal(init.method, 'GET');
      const message = f.state.submitted[0];
      if (url.endsWith('/accounts/200/messages/400/originalmessage')) {
        return ok({ messageId: '400', content: originalMail(message) });
      }
      return ok(f.state.arrived ? [{ fromAddress: message.from_email, toAddress: message.to_email[0],
        subject: message.subject, messageId: '400', folderId: '500', hasAttachment: '0',
        hasInline: 'false', ccAddress: '', receivedTime: String(f.state.arrived) }] : []);
    } };
  return { enabled: true, ...shared, keySecret, mailFrom, qaMailbox, outbound, audit,
    ...(readerOnly ? { readerOnly } : {}),
    ...mailTarget, inboxAccountId: '200', inboxFolderId: '500', now: f.config.now };
}

// Run the actual signed challenge before the receipt callback. Only the
// synthetic registration, key reader and provider storage are supplied here.
async function qualifiedAlias(recipient = qaMailbox) {
  const { createAliasChallenge, challengeReference, reviewDigest } = require('./alias-challenge');
  const { Readable } = require('node:stream');
  const digest = (...args) => createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const binding = { origin: devOrigin, projectId: '101', enrollmentId: digest('enrollment'),
    challengeId: digest('challenge'), ruleDigest: digest('rule'), opensAt: NOW - 60000, expiresAt: NOW };
  const source = { ROWID: '1', OWNER: randomUUID(), CONTENT: randomBytes(384).toString('base64url'),
    OPERATION_KEY: digest('demo-mail-registration/1', '101', binding.enrollmentId) };
  const operation = digest('demo-mail-challenge/1', '101', binding.enrollmentId);
  const candidate = { signingKey: randomBytes(32), proofKey: randomBytes(32), mailFrom, qaMailbox: recipient };
  binding.enrollmentDigest = reviewDigest(binding, source, candidate);
  const rows = [source], keys = [];
  const qualification = { binding, observedRuleDigest: binding.ruleDigest,
    challengeReceivedTime: String(NOW - 500), async readCandidate(signal) {
    signal.throwIfAborted();
    const signingKey = Buffer.from(candidate.signingKey), proofKey = Buffer.from(candidate.proofKey);
    keys.push(signingKey, proofKey);
    return { ...candidate, signingKey, proofKey };
  } };
  const query = "SELECT * FROM DemoMailEnrollmentV1 WHERE OPERATION_KEY = '" + source.OPERATION_KEY
    + "' OR OPERATION_KEY = '" + operation + "' LIMIT 3";
  const read = () => rows.map(row => ({ DemoMailEnrollmentV1: { ...row } }));
  const challenge = createAliasChallenge({ settings: { enabled: true, binding, timeoutMs: 4500,
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' } }, version: '24.22.1', ready: () => true,
    now: () => NOW - 1, readCandidate: qualification.readCandidate, initialize: () => ({
      config: { projectId: '101', environment: 'Development' },
      credential: { strictScope: true, getCurrentUser: () => 'admin' },
      zcql: () => ({ executeZCQLQuery(sql) { assert.equal(sql, query); return read(); } }),
    }), async insert(_, row) { rows.push({ ...row, ROWID: '2' }); return 'success'; } });
  const raw = Buffer.from(JSON.stringify({ subject: 'Demo internal QA request ' + challengeReference(binding),
    fromAddress: mailFrom, toAddress: recipient, receivedTime: NOW - 500 }));
  const request = Object.assign(Readable.from([raw]), { method: 'POST', url: '/arrival', rawHeaders: [
    'host', new URL(devOrigin).host, 'x-zc-projectid', '101', 'x-zc-environment', 'Development',
    'content-type', 'application/json', 'x-hook-signature', createHmac('sha256', candidate.signingKey).update(raw).digest('base64'),
  ] });
  const response = { setHeader() {}, end() {} };
  await challenge(request, response);
  assert.equal(response.statusCode, 200);
  return { qualification, rows, keys, candidate, query, read };
}

module.exports = { demoEffects, mailboxSettings, catalystSender, originalMail, mailTarget, fixture, complete, company, binding, empty, NOW,
  qualifiedAlias, devOrigin,
  origin, rejected, headers, finalNumber, keySecret, qaMailbox, mailFrom };
