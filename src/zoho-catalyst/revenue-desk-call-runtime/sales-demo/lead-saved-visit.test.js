'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createDevelopmentSavedLeadOperator } = require('./development-linked-operator');
const { createSavedLeadVisit } = require('./lead-saved-visit');
const { createAliasEffects, TABLE } = require('./catalyst-effects');
const { company, keySecret, mailFrom, qaMailbox } = require('./demo-fixture');
const { hash } = require('./visit-journal');
const { createLeadBusinessReader } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/crm-client');

const origin = 'https://fixture.development.catalystserverless.com';
const projectId = '101';
const user = { user_id: '10', email_id: 'owner@example.invalid', status: 'ACTIVE',
  is_confirmed: true, role_details: { role_name: 'App User' } };
const operator = hash(user.email_id);
const start = { companyName: 'Harbor Plumbing LLC', preset: 'drain', services: 'Drains, Fixtures',
  hours: '24 hours a day, 7 days a week', serviceArea: '00010, 00011' };

// Exercise the actual authenticated handler, CRM readers and Catalyst
// reservation codec. Only the transport and existing saved record are fixtures.
function fixture(t, second = false) {
  const state = { at: Date.parse('2026-03-10T00:00:00Z'), user, rows: [], reads: [], denied: [], revoked: false };
  const now = () => state.at;
  const config = Object.freeze({ projectId, environment: 'Development' });
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const binding = { origin, job: { projectId }, operatorDigest: operator };
  const browserKey = hash('authenticated-browser');
  const cookie = '__Host-sylvara-visit=' + browserKey;
  const target = { orgHash: hash('111222333'), module: 'Leads', leadId: second ? '2020202020' : '1010101010' };
  const fields = { Company: second ? 'Meadow Plumbing' : 'Harbor Plumbing, LLC', Normal_Business_Hours: '24/7',
    Primary_Service_Area: '00010; 00011', Services_Handled: ['Drain Cleaning', 'Fixtures & Faucets'] };
  const modifiedTime = '2026-03-09T00:00:00+00:00';
  const launch = { projectId, operator, browser: hash(JSON.stringify([user.user_id, browserKey])),
    predecessor: hash('visit-v1:' + operator), launchKey: hash('private-launch-' + target.leadId), issuedAt: now(),
    expiresAt: now() + 1200000, environment: 'Development', crmEnvironment: 'sandbox',
    synthetic: true, automationContained: true, schemaVerified: true, serviceChoices: [...fields.Services_Handled],
    saved: { target, environment: 'sandbox', eligible: true, unconverted: true, modifiedTime, fields } };
  const row = { ...structuredClone(fields), id: target.leadId, Modified_Time: modifiedTime, Converted__s: false,
    Entry_Offer: null, Intake_Submission_ID: null, Free_Test_Contact_Consent: false };
  function refuse(reason) { state.denied.push(reason); throw new Error(reason); }
  t.after(() => assert.deepEqual(state.denied, []));
  function reader(role) {
    const crmApiBaseUrl = 'https://sandbox.zohoapis.com/crm/v8';
    return createLeadBusinessReader({ deploymentEnvironment: 'development', crmApiBaseUrl,
      crmOrganizationHash: target.orgHash, outboundTimeoutMs: 1000, outboundMaxBytes: 32768 }, {
      readAuthorizationProvider: async () => 'Zoho-oauthtoken ' + hash(role),
      async fetchImpl(url, options) {
        if (options.method !== 'GET' || options.redirect !== 'error') refuse('CRM write or redirect');
        if (url === crmApiBaseUrl + '/org') return Response.json({ org: [{ type: 'sandbox', zgid: '111222333' }] });
        if (!url.startsWith(crmApiBaseUrl + '/Leads/' + target.leadId + '?fields=') || url.includes('Email')) {
          refuse('unexpected Lead selection');
        }
        state.reads.push(role);
        if (role === 'audit') state.onAudit?.();
        return Response.json({ data: [role === 'audit' ? { ...row, ...state.auditPatch } : row] });
      },
    }, { ...launch, target, modifiedTime, unconverted: true }, now);
  }
  function query(sql) {
    let found;
    if (sql.includes("EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1")) {
      found = state.rows.filter(r => r.EVENT_KIND === 'visit').slice(-1);
    } else {
      const filters = [...sql.matchAll(/(OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})'/g)];
      if (!filters.length || !sql.startsWith('SELECT * FROM DemoOperatorEventsV1 WHERE ')) refuse('unexpected storage read');
      found = state.rows.filter(r => filters.some(([, key, value]) => r[key] === value));
    }
    return found.map(r => ({ DemoOperatorEventsV1: { ...r } }));
  }
  const app = () => ({ config, credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery: query }) });
  const claims = { enabled: true, env, projectId, writer: app(), auditor: app(), keySecret: hash('storage'), timeoutMs: 3000 };
  const lead = { enabled: true, env, binding, now, launch, keySecret: hash('lead'), claims,
    authorize: value => !state.revoked && value.launchKey === launch.launchKey, read: reader('read'), audit: reader('audit') };
  function insert(kind, ref, item) {
    if (ref.projectId !== projectId || item.EVENT_KIND !== kind) refuse('unexpected storage write');
    if (state.rows.some(r => r.OPERATION_KEY === item.OPERATION_KEY || r.REVISION_KEY === item.REVISION_KEY)) {
      return 'duplicate';
    }
    state.rows.push({ ...item, ROWID: String(state.rows.length + 1) });
    if (kind === 'lead_claim') state.onClaim?.();
    return 'success';
  }
  const transport = { ready: () => true,
    initialize: (_, { scope }) => scope === 'user' ? { config, userManagement: () => ({ getCurrentUser: () => state.user }) } : app(),
    insertClaim: (ref, item) => insert('lead_claim', ref, item),
    insertVisit: (ref, item) => insert('visit', ref, item) };
  const open = linked => createDevelopmentSavedLeadOperator(lead, transport, linked);
  async function page(url, data, headers, handler = open()) {
    const body = new URLSearchParams(data).toString();
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: data ? 'POST' : 'GET', url,
      headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers } });
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
      end(value = '') { this.body = value; this.proof = /name="proof" value="([0-9a-f]+)"/.exec(value)?.[1]; } };
    await handler(req, res);
    return res;
  }
  async function prepare(handler) {
    const route = await page('/server/demo_operator/lead-review', undefined, undefined, handler);
    assert.equal(route.statusCode, 303, route.body);
    assert.match(route.headers.Location, /^\/server\/demo_operator\/lead-prepare\/[a-f0-9]{64}$/);
    const response = await page(route.headers.Location, undefined, undefined, handler);
    assert.equal(response.statusCode, 200, response.body);
    return { ...response, url: route.headers.Location };
  }
  return { state, lead, row, open, page, prepare, app };
}

test('saved Lead opens Prepare directly across workers, one Start wins and no Form 1 or CRM update is offered', async t => {
  const { state, lead, page, prepare } = fixture(t);
  const { body, proof, url } = await prepare();
  assert.deepEqual(state.reads, ['read', 'audit', 'read', 'audit']);
  assert.equal(state.rows.length, 0);
  assert.match(body, /value="Harbor Plumbing LLC" readonly/);
  for (const text of [start.services, start.hours, start.serviceArea]) assert.ok(body.includes(text));
  assert.doesNotMatch(body, /action="[^"]*lead-(?:review|continue)|journeyToken/);
  assert.equal((await page('/lead-review', { proof: hash('edit'), companyName: 'Other', hours: '',
    primaryServiceArea: '', services: '' })).statusCode, 409);
  const attempts = await Promise.all([page('/start', { ...start, proof }), page('/start', { ...start, proof })]);
  assert.equal(attempts.filter(r => r.statusCode === 303).length, 1);
  assert.deepEqual(state.rows.map(r => r.EVENT_KIND), ['lead_claim', 'visit']);
  const request = await page(attempts.find(r => r.statusCode === 303).headers.Location);
  assert.match(request.body, /Harbor Plumbing LLC/);
  assert.doesNotMatch(request.body, /lead-continue|Free-Test Request|journeyToken/);
  assert.equal((await page('/lead-continue', { proof: hash('issue') })).statusCode, 409);
  assert.equal((await page(url)).statusCode, 409);
  for (const value of [lead.launch.saved.target.leadId, lead.launch.saved.target.orgHash, lead.launch.launchKey]) {
    assert.ok(!JSON.stringify([url, body, request.body, state.rows]).includes(value));
  }
  const manage = await page('/prepare');
  state.revoked = true;
  assert.equal((await page('/stop', { proof: manage.proof })).statusCode, 303);
  assert.equal((await page(url)).statusCode, 409);
});

test('the private handoff rejects mismatched browser, project, identity and extra writer capabilities', async t => {
  assert.equal(createSavedLeadVisit(), undefined);
  assert.equal(createDevelopmentSavedLeadOperator(), undefined);
  const { state, lead, open } = fixture(t);
  for (const key of ['issueOrResume', 'update', 'submit']) {
    lead[key] = () => {};
    assert.throws(() => open());
    delete lead[key];
  }
  for (const patch of [{ projectId: '202' }, { operator: hash('different') }, { crmEnvironment: 'production' },
    { schemaVerified: false }, { synthetic: false }, { automationContained: false }]) {
    const grant = lead.launch;
    lead.launch = { ...grant, ...patch };
    assert.throws(() => open());
    lead.launch = grant;
  }
  lead.audit = lead.read;
  assert.throws(() => open());
  const other = fixture(t);
  const handler = other.open();
  assert.equal((await other.page('/lead-review', undefined, { cookie: '__Host-sylvara-visit=' + hash('other') }, handler)).statusCode, 409);
  other.state.user = { ...user, email_id: 'another@example.invalid' };
  assert.equal((await other.page('/lead-review', undefined, undefined, handler)).statusCode, 403);
  assert.equal(other.state.reads.length, 0);
  assert.equal(state.rows.length, 0);
});

test('an optional alias result reader must belong to the same private operator, project, origin and clock', async t => {
  const { lead, open, prepare, app, page, state } = fixture(t);
  const plan = company('a');
  plan.companyName = start.companyName;
  plan.hours = start.hours;
  plan.route.inboundWebhookUrl = origin + '/server/demo_voice/admit';
  const effects = createAliasEffects({ environment: 'development', table: TABLE, auditor: app(), keySecret, timeoutMs: 3000 });
  const unused = () => { state.denied.push('provider lookup without an assignment'); };
  const reader = { enabled: true, env: lead.env, binding: structuredClone(lead.binding), now: lead.now, timeoutMs: 3000,
    keySecret, eventSecret: hash('event'), plans: [plan], readConfirmation: unused,
    mail: { enabled: true, aliasOnly: true, readerOnly: true, environment: 'Development',
      dataCenter: 'US', mailFrom, qaMailbox, projectId, orgId: '202' },
    telnyx: { assistantId: 'assistant', assistantVersionId: 'version', connectionId: 'connection',
      model: 'model', noticeMediaName: 'notice', noticeVersion: 'notice-1', templateRevision: 7,
      readRoute: unused, readConsent: unused, effects, tablet: { auditor: app(), readApproval: unused },
      callIndex: { key: Buffer.from(hash('index'), 'hex'), get: unused, readEvidence: () => unused() } } };
  for (const patch of [{ operatorDigest: hash('other') }, { job: { projectId: '303' } },
    { origin: 'https://other.development.catalystserverless.com' }]) {
    assert.throws(() => open({ ...reader, binding: { ...reader.binding, ...patch } }));
  }
  for (const patch of [{ now: Date.now }, { keySecret: lead.keySecret }, { env: { ...lead.env } },
    { mail: { ...reader.mail, aliasOnly: false } }]) assert.throws(() => open({ ...reader, ...patch }));
  const handler = open(reader);
  const { proof } = await prepare(handler);
  const started = await page('/start', { ...start, proof }, undefined, handler);
  assert.equal(started.statusCode, 303);
  const request = await page(started.headers.Location, undefined, undefined, handler);
  assert.equal(request.statusCode, 200);
  assert.match(request.body, /No telephone assignment/);
  assert.doesNotMatch(request.body, /lead-continue|Received by Sylvara/);
});

test('same-time changes, conversion, stale version, wrong Lead and withdrawal do not attach a visit', async t => {
  for (const patch of [{ Company: 'Other Company' }, { id: '2020202020' }, { Converted__s: true },
    { Modified_Time: '2026-03-09T00:00:01+00:00' }, { Intake_Submission_ID: 'different' }]) {
    const { state, page, prepare } = fixture(t);
    const { proof } = await prepare();
    state.auditPatch = patch;
    const response = await page('/start', { ...start, proof });
    assert.ok(response.statusCode >= 400);
    assert.doesNotMatch(response.body, /Harbor Plumbing|Other Company/);
    assert.equal(state.rows.length, 0);
  }
  const f = fixture(t);
  const { proof } = await f.prepare();
  f.state.onClaim = () => { f.state.revoked = true; };
  assert.equal((await f.page('/start', { ...start, proof })).statusCode, 409);
  f.state.revoked = false;
  assert.equal((await f.page('/start', { ...start, proof })).statusCode, 409);
  assert.deepEqual(f.state.rows.map(r => r.EVENT_KIND), ['lead_claim']);
});

test('an old tab cannot show a replacement launch or start after expiry or a different company edit', async t => {
  const { state, lead, page, prepare } = fixture(t);
  const { proof, url } = await prepare();
  assert.equal((await page('/start', { ...start, proof, companyName: 'Different' })).statusCode, 409);
  const other = fixture(t, true);
  const stale = await other.page(url);
  assert.equal(stale.statusCode, 409);
  assert.doesNotMatch(stale.body, /Meadow|Harbor/);
  assert.equal((await other.page('/start', { ...start, companyName: 'Meadow Plumbing', proof })).statusCode, 409);
  assert.equal(other.state.rows.length, 0);
  const fresh = await other.prepare();
  assert.match(fresh.body, /Meadow Plumbing/);
  assert.doesNotMatch(fresh.body, /Harbor/);
  state.onAudit = () => { state.at = lead.launch.expiresAt; };
  assert.ok((await page(url)).statusCode >= 400);
  assert.equal(state.rows.length, 0);
});
