'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createDevelopmentSavedLeadOperator, createDevelopmentResolvedOperator } = require('./development-linked-operator');
const { createSavedForm1Authority, savedForm1Decision } = require('./lead-form1-authority');
const { createLeadClaims } = require('./lead-claims');
const { createSavedLeadSelection, savedLeadDecision } = require('./lead-selection');
const { createSavedLeadVisit } = require('./lead-saved-visit');
const { createAliasEffects, TABLE } = require('./catalyst-effects');
const { createDevelopmentReceiptReader } = require('./development-receipt-reader');
const { company, keySecret, mailFrom, qaMailbox } = require('./demo-fixture');
const { hash } = require('./visit-journal');
const { createLeadBusinessReader } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/crm-client');
const { isValidToken } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/security');

const origin = 'https://fixture.development.catalystserverless.com';
const projectId = '101';
const user = { user_id: '10', email_id: 'owner@example.invalid', status: 'ACTIVE',
  is_confirmed: true, role_details: { role_name: 'App User' } };
const operator = hash(user.email_id);
const start = { companyName: 'Harbor Plumbing LLC', preset: 'drain', services: 'Drains, Fixtures',
  hours: '24 hours a day, 7 days a week', serviceArea: '00010, 00011' };

// Exercise the actual authenticated handler, CRM readers and Catalyst
// reservation codec. Only the transport and existing saved record are fixtures.
function fixture(t, second = false, services = ['Drain Cleaning', 'Fixtures & Faucets']) {
  const state = { at: Date.parse('2026-03-10T00:00:00Z'), user, rows: [], reads: [], denied: [], revoked: false };
  const now = () => state.at;
  const config = Object.freeze({ projectId, environment: 'Development' });
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const binding = { origin, job: { projectId }, operatorDigest: operator };
  const browserKey = hash('authenticated-browser');
  const cookie = '__Host-sylvara-visit=' + browserKey;
  const target = { orgHash: hash('111222333'), module: 'Leads', leadId: second ? '2020202020' : '1010101010' };
  const fields = { Company: second ? 'Meadow Plumbing' : 'Harbor Plumbing, LLC', Normal_Business_Hours: '24/7',
    Primary_Service_Area: '00010; 00011', Services_Handled: services };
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
      state.onVisitRead?.();
      found = state.rows.filter(r => r.EVENT_KIND === 'visit').slice(-1);
    } else if (sql.includes('OPERATION_KEY IN (')) {
      const match = /^SELECT \* FROM DemoOperatorEventsV1 WHERE OPERATION_KEY IN \(([^)]+)\) OR REVISION_KEY IN \(([^)]+)\) LIMIT ([256])$/.exec(sql);
      if (!match) refuse('unexpected approval read');
      function keys(list, size) {
        const values = list.split(',');
        if (new Set(values).size !== size || values.length !== size
          || !values.every(value => /^'[a-f0-9]{64}'$/.test(value))) refuse('invalid approval selection');
        return values.map(value => value.slice(1, -1));
      }
      const selection = match[3] === '2';
      const idle = selection && match[1].includes("'" + launch.predecessor + "'");
      const history = match[3] === '5';
      const operations = keys(match[1], history ? 4 : selection ? (idle ? 3 : 2) : 10);
      const revisions = keys(match[2], history ? 4 : selection ? 2 : 9);
      if (history) state.histories = (state.histories ?? 0) + 1;
      else if (selection) state.onSelection?.();
      else {
        state.snapshots = (state.snapshots ?? 0) + 1;
        state.onSnapshot?.();
      }
      found = state.rows.filter(r => operations.includes(r.OPERATION_KEY) || revisions.includes(r.REVISION_KEY)).slice(0, Number(match[3]));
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
  return { state, lead, row, open, page, prepare, app, transport };
}

test('saved Lead opens Prepare directly across workers, one Start wins and no Form 1 or CRM update is offered', async t => {
  const { state, lead, page, prepare } = fixture(t);
  const { body, proof, url } = await prepare();
  assert.equal(state.histories, 2);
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

test('mixed plumbing services are explained only in Prepare and stay out of the stored demo and display', async t => {
  const services = ['Sewer Service', 'Drain Cleaning', 'Gas Line Service', 'Fixtures & Faucets'];
  const { state, row, page, prepare } = fixture(t, false, services);
  const { body, proof } = await prepare();
  assert.match(body, /Services outside this demo/);
  assert.match(body, /Sewer Service, Gas Line Service/);
  assert.match(body, /name="services" value="Drains, Fixtures"/);
  assert.doesNotMatch(body.slice(body.indexOf('<form method=')), /Sewer Service|Gas Line Service/);
  const started = await page('/start', { ...start, proof });
  assert.equal(started.statusCode, 303);
  const request = await page(started.headers.Location);
  assert.equal(request.statusCode, 200);
  const link = /href="([^"]+\/display\/[a-f0-9]{64})"/.exec(request.body);
  assert.ok(link);
  const display = await page(link[1]);
  assert.equal(display.statusCode, 200);
  assert.match(display.body, /Harbor Plumbing LLC/);
  assert.doesNotMatch(JSON.stringify([state.rows, request.body, display.body]), /Sewer Service|Gas Line Service/);
  assert.deepEqual(row.Services_Handled, services);
});

test('the private handoff rejects mismatched browser, project, identity and extra writer capabilities', async t => {
  assert.equal(createSavedLeadVisit(), undefined);
  assert.equal(createDevelopmentSavedLeadOperator(), undefined);
  const { state, lead, open } = fixture(t);
  for (const key of ['issueOrResume', 'verifyIssued', 'update', 'submit']) {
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
  const { lead, open, prepare, app, page, state, transport } = fixture(t);
  let selected = lead;
  const host = { enabled: true, env: lead.env, binding: lead.binding, now: lead.now, resolve: () => selected };
  const resolved = result => createDevelopmentResolvedOperator(host, transport, result);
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
    const changed = { ...reader, binding: { ...reader.binding, ...patch } };
    for (const create of [open, resolved]) assert.throws(() => create(changed));
  }
  for (const patch of [{ now: Date.now }, { env: { ...lead.env } }, { mail: { ...reader.mail, aliasOnly: false } }]) {
    for (const create of [open, resolved]) assert.throws(() => create({ ...reader, ...patch }));
  }
  assert.throws(() => open({ ...reader, keySecret: lead.keySecret }));
  const perRequest = resolved(reader);
  const review = () => page('/lead-review', undefined, undefined, perRequest);
  assert.equal((await review()).statusCode, 303);
  const before = state.reads.length;
  for (const key of [reader.keySecret, reader.eventSecret]) {
    selected = { ...lead, keySecret: key };
    assert.equal((await review()).statusCode, 409);
    selected = { ...lead, claims: { ...lead.claims, keySecret: key } };
    assert.equal((await review()).statusCode, 409);
  }
  assert.equal(state.reads.length, before);
  selected = lead;
  const pinned = createDevelopmentReceiptReader(reader);
  pinned.requireCurrent();
  reader.mail.enabled = false;
  assert.throws(() => pinned.requireCurrent());
  reader.mail.enabled = true;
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

const action = html => /action="[^"]*\/lead-continue">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(html)?.[1];
const gateway = 'https://request.development.catalystserverless.com/start/' + 'x'.repeat(32);
const accessUrl = gateway + '#journeyToken=' + 'z'.repeat(42) + 'w';

function authorizeForm(f) {
  const { lead, state } = f;
  lead.launch.form1 = { approvalId: hash('separate-form1-approval'), destinationDigest: hash(gateway) };
  state.issues = [];
  state.verifications = [];
  state.contexts = [];
  state.approvals = [];
  lead.form1 = { enabled: true, accessPage: gateway,
    readApproval(ref) {
      state.approvals.push(ref);
      state.onApproval?.();
      return state.authority ? [state.authority] : [];
    },
    async issueOrResume(target, modifiedTime, context) {
      state.issues.push({ target, modifiedTime });
      state.contexts.push(context);
      await state.onIssue?.(context);
      return { target, status: 'issued', accessUrl, ...state.response };
    },
    async verifyIssued(target, modifiedTime, context) {
      state.verifications.push({ target, modifiedTime });
      state.contexts.push(context);
      await state.onVerify?.(context);
      return { target, status: 'issued', accessUrl, ...state.response, ...state.verification };
    } };
}

test('a saved Lead with Form 1 enabled requires a separate independent session verifier', t => {
  const f = fixture(t);
  authorizeForm(f);
  const { form1 } = f.lead;
  delete form1.verifyIssued;
  assert.throws(() => f.open());
  for (const other of [form1.readApproval, form1.issueOrResume, f.lead.read, f.lead.audit, f.lead.authorize]) {
    form1.verifyIssued = other;
    assert.throws(() => f.open());
  }
});

async function approvedVisit(t, other = false) {
  const f = fixture(t, other);
  const { state, lead, page, prepare } = f;
  authorizeForm(f);
  const ready = await prepare();
  const input = other ? { ...start, companyName: 'Meadow Plumbing' } : start;
  const started = await page('/start', { ...input, proof: ready.proof });
  assert.equal(started.statusCode, 303);
  const missing = await page(started.headers.Location);
  assert.equal(missing.statusCode, 200);
  assert.equal(action(missing.body), undefined);
  assert.equal(state.issues.length, 0);
  const revision = state.rows[1].REVISION_KEY;
  const visitClaim = JSON.parse(state.rows[0].CONTENT).content;
  assert.deepEqual(state.approvals, [{ projectId, operator, revision, launchKey: lead.launch.launchKey,
    approvalId: lead.launch.form1.approvalId }]);
  state.authority = { purpose: 'assisted_form1', status: 'verified_active', launch: structuredClone(lead.launch),
    revision, visitClaim, issuedAt: state.at, expiresAt: state.at + 120000 };
  const request = await page('/request');
  const token = action(request.body);
  assert.ok(token);
  const post = (proof = token, headers, handler) => page('/lead-continue', { proof }, headers, handler);
  return { ...f, request, token, post };
}

test('a correction after Start withdraws the offer and blocks an old Continue button', async t => {
  for (const step of ['review', 'confirmed']) {
    const { state, page, post, lead, transport } = await approvedVisit(t);
    const other = createLeadClaims(lead.claims, { ready: transport.ready, insert: transport.insertClaim });
    const key = hash(JSON.stringify(['lead-action/1', projectId, lead.launch.launchKey, step]));
    assert.equal(await other.reserve({ key, owner: randomUUID(), content: hash('correction') }), 'inserted');
    const refreshed = await page('/request');
    assert.equal(refreshed.statusCode, 200);
    assert.equal(action(refreshed.body), undefined);
    const stale = await post();
    assert.equal(stale.statusCode, 409);
    assert.ok(!stale.body.includes(gateway));
    assert.equal(state.issues.length, 0);
    assert.equal(state.verifications.length, 0);
    assert.equal(state.rows.length, 3);
  }
});

test('a Form 1 offer expiring during final visit readback disappears without closing Request', async t => {
  const { state, page } = await approvedVisit(t);
  state.onApproval = () => {
    let reads = 0;
    state.onVisitRead = () => { if (++reads === 2) state.at = state.authority.expiresAt; };
  };
  const request = await page('/request');
  assert.equal(state.at, state.authority.expiresAt);
  assert.equal(request.statusCode, 200);
  assert.equal(action(request.body), undefined);
  assert.equal(state.issues.length, 0);
});

function selectionFor({ lead, transport, app }, owner = randomUUID()) {
  const review = { owner, launch: structuredClone(lead.launch) };
  const settings = { enabled: true, env: lead.env, auditor: app(), review, now: lead.now,
    claimKey: lead.claims.keySecret, selectionKey: hash('selection'), authorize: lead.authorize, timeoutMs: 3000 };
  const open = () => createSavedLeadSelection(settings, transport.ready);
  const handler = () => createDevelopmentResolvedOperator({ enabled: true, env: lead.env, binding: lead.binding,
    now: lead.now, resolve: open().resolver(lead) }, transport);
  const attempts = createLeadClaims(lead.claims, { ready: transport.ready, insert: transport.insertClaim });
  const record = act => attempts.reserve(savedLeadDecision(review, settings.selectionKey, act));
  return { settings, open, handler, record, attempts };
}

test('one saved Lead wins across browsers and workers, without writing a CRM identifier or reading a losing Lead', async t => {
  const f = fixture(t);
  const a = selectionFor(f);
  const other = fixture(t, true);
  const b = selectionFor({ ...f, lead: { ...f.lead, launch: other.lead.launch } });
  const review = (host, headers) => f.page('/lead-review', undefined, headers, host.handler());
  assert.equal((await review(a)).statusCode, 409);
  assert.equal(await a.record('select'), 'inserted');
  assert.equal(await b.record('select'), 'duplicate');
  assert.equal((await review(b)).statusCode, 409);
  assert.equal((await review(a, { cookie: '__Host-sylvara-visit=' + hash('different') })).statusCode, 409);
  assert.equal((await review(selectionFor(f))).statusCode, 409);
  assert.equal(f.state.reads.length, 0);
  for (const value of [f.lead.launch.saved.target.leadId, f.lead.launch.browser, f.lead.launch.launchKey, 'Harbor']) {
    assert.ok(!JSON.stringify(f.state.rows).includes(value));
  }
  const { proof, url } = await f.prepare(a.handler());
  const cold = selectionFor(f, a.settings.review.owner);
  const begun = await f.page('/start', { ...start, proof }, undefined, cold.handler());
  assert.equal(begun.statusCode, 303);
  assert.equal((await f.page(url, undefined, undefined, a.handler())).statusCode, 409);
  assert.equal(await a.record('withdraw'), 'inserted');
  const manage = await f.page('/prepare', undefined, undefined, cold.handler());
  assert.equal((await f.page('/stop', { proof: manage.proof }, undefined, cold.handler())).statusCode, 303);
  assert.equal((await review(a)).statusCode, 409);
  assert.equal(f.state.rows.filter(row => row.EVENT_KIND === 'visit').length, 2);
});

test('a missing selection, partial index conflict, withdrawal or changed saved version holds the preview', async t => {
  const f = fixture(t);
  const a = selectionFor(f);
  const { settings, open, handler, record } = a;
  const { state, page, lead } = f;
  const review = () => page('/lead-review', undefined, undefined, handler());
  assert.equal(createSavedLeadSelection(), undefined);
  assert.throws(() => createSavedLeadSelection({ ...settings, selectionKey: settings.claimKey }, () => true));
  assert.throws(() => open().resolver({ ...lead, read: lead.authorize }));
  assert.throws(() => open().resolver({ ...lead, keySecret: settings.selectionKey }));
  assert.throws(() => savedLeadDecision(settings.review, settings.selectionKey, 'renew'));
  assert.equal(await record('select'), 'inserted');
  const row = state.rows[0];
  for (const patch of [{ CONTENT: '{}' }, { OPERATION_KEY: hash('conflict') }, { REVISION_KEY: hash('conflict') }]) {
    state.rows[0] = { ...row, ...patch };
    assert.equal((await review()).statusCode, 409);
  }
  state.rows[0] = row;
  state.rows.push({ ...row, ROWID: '333' });
  assert.equal((await review()).statusCode, 409);
  state.rows.pop();
  const changed = structuredClone(lead.launch);
  changed.saved.fields.Company = 'Meadow Plumbing';
  await assert.rejects(open().authorize(changed));
  await assert.rejects(open().authorize(lead.launch, AbortSignal.abort()));
  assert.equal(state.reads.length, 0);
  assert.equal(await record('withdraw'), 'inserted');
  const veto = state.rows.pop();
  state.onAudit = () => state.rows.push(veto);
  const denied = await review();
  assert.ok(denied.statusCode >= 400);
  assert.doesNotMatch(denied.body, /Harbor|Meadow/);
  assert.equal(await record('select'), 'duplicate');
  assert.equal((await review()).statusCode, 409);
  assert.deepEqual(state.reads, ['read', 'audit']);
});

test('withdrawal during Start consumes the visit claim without publishing a visit', async t => {
  const f = fixture(t);
  const { handler, record } = selectionFor(f);
  assert.equal(await record('select'), 'inserted');
  const { proof } = await f.prepare(handler());
  assert.equal(await record('withdraw'), 'inserted');
  const veto = f.state.rows.pop();
  f.state.onClaim = () => f.state.rows.push(veto);
  const begin = () => f.page('/start', { ...start, proof }, undefined, handler());
  assert.ok((await begin()).statusCode >= 400);
  assert.equal((await begin()).statusCode, 409);
  assert.deepEqual(f.state.rows.map(row => row.EVENT_KIND), ['lead_claim', 'lead_claim', 'lead_claim']);
});

test('replacing the private host during a read or Start cannot disclose a Lead or save the visit', async t => {
  for (const changed of ['enabled', 'authorize', 'audit', 'launch', 'review', 'start']) {
    const f = fixture(t);
    const { handler, record, settings } = selectionFor(f);
    assert.equal(await record('select'), 'inserted');
    const { proof, url } = await f.prepare(handler());
    const startNow = changed === 'start';
    f.state[startNow ? 'onClaim' : 'onAudit'] = () => {
      if (changed === 'review') settings.enabled = false;
      else if (changed === 'launch') f.lead.launch = structuredClone(f.lead.launch);
      else if (changed === 'enabled' || startNow) f.lead.enabled = false;
      else f.lead[changed] = () => true;
    };
    const result = await f.page(startNow ? '/start' : url, startNow ? { ...start, proof } : undefined, undefined, handler());
    assert.ok(result.statusCode >= 400, changed);
    assert.doesNotMatch(result.body, /Harbor/);
    assert.equal(f.state.rows.filter(r => r.EVENT_KIND === 'visit').length, 0);
  }
});

test('the final idle check includes a competing Start and a withdrawal after the last visit lookup', async t => {
  for (const submit of [true, false]) {
    for (const withdraw of [true, false]) {
      const f = fixture(t);
      const { handler, record } = selectionFor(f);
      assert.equal(await record('select'), 'inserted');
      const { proof, url } = await f.prepare(handler());
      assert.equal(await record('withdraw'), 'inserted');
      const veto = f.state.rows.pop();
      const conflict = withdraw ? veto : { ...veto, OPERATION_KEY: f.lead.launch.predecessor, REVISION_KEY: hash('peer') };
      let visits = 0;
      f.state.onVisitRead = () => {
        if (++visits === (submit ? 6 : 5)) f.state.onSelection = () => {
          f.state.onSelection = undefined;
          f.state.rows.push(conflict);
        };
      };
      const result = await f.page(submit ? '/start' : url, submit ? { ...start, proof } : undefined, undefined, handler());
      assert.ok(f.state.rows.includes(conflict));
      assert.equal(result.statusCode, 409);
      assert.doesNotMatch(result.body, /Harbor/);
      assert.equal(f.state.rows.filter(r => r.EVENT_KIND === 'visit').length, 0);
    }
  }
});

test('late, replaced and cancelled selection checks cannot release a saved launch', async t => {
  const f = fixture(t);
  const { settings, open, record } = selectionFor(f);
  const { state, lead } = f;
  assert.equal(await record('select'), 'inserted');
  const pending = Promise.withResolvers();
  const late = createSavedLeadSelection({ ...settings, timeoutMs: 5, authorize: () => pending.promise }, () => true);
  let count = 0;
  state.onSelection = () => { count++; };
  await assert.rejects(late.authorize(lead.launch));
  pending.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 0);
  const read = open().authorize;
  const controller = new AbortController();
  state.onSelection = () => controller.abort();
  await assert.rejects(read(lead.launch, controller.signal));
  state.onSelection = () => { settings.auditor.credential = f.app().credential; };
  await assert.rejects(read(lead.launch));
  state.onSelection = () => { state.at = lead.launch.expiresAt; };
  await assert.rejects(open().authorize(lead.launch));
});

async function reviewedBridge(t) {
  const { fixture: issuer } =
    require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/test/saved-lead-fixture');
  const f = fixture(t);
  authorizeForm(f);
  const { lead, transport, state, row, page, prepare } = f;
  const selection = selectionFor(f);
  assert.equal(await selection.record('select'), 'inserted');
  const handler = selection.handler();
  const { proof } = await prepare(handler);
  const started = await page('/start', { ...start, proof }, undefined, handler);
  assert.equal(started.statusCode, 303);
  const revision = state.rows[2].REVISION_KEY;
  const visitClaim = JSON.parse(state.rows[1].CONTENT).content;
  const permission = { purpose: 'assisted_form1', status: 'verified_active', launch: structuredClone(lead.launch),
    revision, visitClaim, issuedAt: state.at, expiresAt: state.at + 120000 };
  const worker = issuer(lead.launch, gateway);
  worker.record = row;
  const { attempts } = selection;
  worker.options.attempts = attempts;
  const review = { owner: randomUUID(), permit: structuredClone(worker.options.permit), permission };
  const settings = { enabled: true, env: lead.env, auditor: f.app(), review, keySecret: lead.keySecret,
    claimKey: lead.claims.keySecret, decisionKey: hash('review'), authorize: lead.authorize,
    selectionKey: selection.settings.selectionKey, selectionOwner: selection.settings.review.owner,
    now: lead.now, timeoutMs: 3000 };
  const record = act => attempts.reserve(savedForm1Decision(review, settings.decisionKey, act));
  const authority = () => createSavedForm1Authority(settings, transport.ready);
  const reader = authority();
  worker.options.readAuthority = async (ref, signal) => {
    await state.beforeWorker?.();
    return authority().readAuthority(ref, signal);
  };
  const client = worker.open();
  lead.read = client.read;
  lead.audit = client.audit;
  lead.form1.readApproval = reader.readApproval;
  lead.form1.issueOrResume = client.issueOrResume;
  lead.form1.verifyIssued = worker.open().verifyIssued;
  const button = async () => action((await page('/request', undefined, undefined, handler)).body);
  const post = proof => page('/lead-continue', { proof }, undefined, handler);
  const ref = { projectId, launchKey: lead.launch.launchKey, approvalId: lead.launch.form1.approvalId };
  return { ...f, worker, record, button, post, settings, reader, ref, handler, selection };
}

test('the resolved tablet and the separate Form 1 worker agree on one independently approved session', async t => {
  const { state, worker, row, button, post, record, reader, ref } = await reviewedBridge(t);
  assert.equal(await button(), undefined);
  assert.equal(await record('approve'), 'inserted');
  assert.equal(await record('approve'), 'duplicate');
  assert.deepEqual(await reader.readAuthority(ref, new AbortController().signal), []);
  const proof = await button();
  assert.match(proof, /^[a-f0-9]{64}$/);
  const result = await post(proof);
  assert.equal(result.statusCode, 200);
  const token = /#journeyToken=([\w-]{43})/.exec(result.body)?.[1];
  assert.ok(isValidToken(token));
  assert.equal(result.headers['Referrer-Policy'], 'no-referrer');
  assert.ok(!JSON.stringify([state.rows, worker.rows]).includes(token));
  assert.equal(worker.rows[0].INTAKE_SUBMISSION_ID, row.Intake_Submission_ID);
  assert.equal((await post(proof)).statusCode, 409);
  assert.equal(await button(), undefined);
  assert.ok(state.snapshots >= 5);
  assert.deepEqual([worker.puts, worker.inserts, worker.rows.length], [1, 1, 1]);
});

test('a withdrawal, Stop or changed authority during the worker lookup prevents the first write', async t => {
  for (const change of ['withdraw', 'withdraw selection', 'stop', 'changed permit', 'lost decision']) {
    const { state, worker, record, button, post, page, handler, settings, selection } = await reviewedBridge(t);
    assert.equal(await record('approve'), 'inserted');
    const proof = await button();
    assert.ok(proof);
    let interrupted = false;
    state.beforeWorker = async () => {
      state.beforeWorker = undefined;
      if (change === 'withdraw') {
        assert.equal(await record('withdraw'), 'inserted');
      } else if (change === 'withdraw selection') {
        assert.equal(await selection.record('withdraw'), 'inserted');
      } else if (change === 'stop') {
        const manage = await page('/prepare', undefined, undefined, handler);
        const stop = await page('/stop', { proof: manage.proof }, undefined, handler);
        assert.equal(stop.statusCode, 303);
      } else if (change === 'changed permit') {
        settings.review.permit.formIdentityHash = hash('changed');
      } else {
        state.rows.splice(3, 1);
      }
      interrupted = true;
    };
    const result = await post(proof);
    assert.ok(interrupted, change);
    assert.ok(result.statusCode >= 400);
    assert.doesNotMatch(result.body, /journeyToken/);
    assert.ok((await post(proof)).statusCode >= 400);
    assert.deepEqual([worker.puts, worker.inserts], [0, 0]);
  }
});

test('the final worker snapshot sees selection withdrawal or loss before the first CRM write', async t => {
  for (const withdraw of [true, false]) {
    const { state, worker, selection, record, button, post } = await reviewedBridge(t);
    assert.equal(await record('approve'), 'inserted');
    const proof = await button();
    assert.equal(await selection.record('withdraw'), 'inserted');
    const veto = state.rows.pop();
    let observed = false;
    state.beforeWorker = () => {
      state.onSnapshot = () => {
        state.onSnapshot = undefined;
        if (withdraw) state.rows.push(veto);
        else state.rows.shift();
        observed = true;
      };
    };
    const result = await post(proof);
    assert.ok(observed && result.statusCode >= 400);
    assert.deepEqual([worker.puts, worker.inserts], [0, 0]);
    assert.doesNotMatch(result.body, /journeyToken/);
  }
});

test('the final visit read cannot release a link after approval or ownership disappears', async t => {
  for (const change of ['withdraw', 'withdraw selection', 'missing claim', 'missing selection']) {
    const { state, worker, record, button, post, lead, selection } = await reviewedBridge(t);
    assert.equal(await record('approve'), 'inserted');
    const proof = await button();
    assert.ok(proof);
    const verify = lead.form1.verifyIssued;
    let observed = false;
    lead.form1.verifyIssued = async (...args) => {
      const response = await verify(...args);
      if (change.startsWith('withdraw')) {
        const reserve = change === 'withdraw' ? record : selection.record;
        assert.equal(await reserve('withdraw'), 'inserted');
        const withdrawal = state.rows.pop();
        state.onVisitRead = () => {
          state.onVisitRead = undefined;
          state.rows.push(withdrawal);
          observed = true;
        };
      } else {
        state.onVisitRead = () => {
          state.onVisitRead = undefined;
          state.rows.splice(change === 'missing selection' ? 0 : 4, 1);
          observed = true;
        };
      }
      return response;
    };
    const result = await post(proof);
    assert.ok(observed);
    assert.ok(result.statusCode >= 400, change);
    assert.doesNotMatch(result.body, /journeyToken|href=/);
    assert.ok((await post(proof)).statusCode >= 400);
    assert.deepEqual([worker.puts, worker.inserts, worker.rows.length], [1, 1, 1]);
  }
});

test('approval reads reject duplicate, mismatched and expired evidence on both unique keys', async t => {
  const { state, settings, reader, ref, record, button, worker } = await reviewedBridge(t);
  const selected = { ...ref, operator, revision: settings.review.permission.revision };
  const read = () => reader.readApproval(selected);
  const unavailable = /Saved visit approval unavailable/;
  assert.equal(createSavedForm1Authority(), undefined);
  assert.throws(() => createSavedForm1Authority({ ...settings, decisionKey: settings.keySecret }, () => true));
  assert.throws(() => savedForm1Decision(settings.review, settings.decisionKey, 'renew'));
  assert.equal(await record('approve'), 'inserted');
  assert.ok(await button());
  const [, visitClaim, visit, decision] = state.rows;
  for (const conflict of [visitClaim, visit, decision, { ...decision, ROWID: '444', OPERATION_KEY: hash('other') },
    { ...decision, ROWID: '444', REVISION_KEY: hash('other') }]) {
    state.rows.push({ ...conflict });
    await assert.rejects(read(), unavailable);
    state.rows.pop();
  }
  await assert.rejects(reader.readApproval({ ...selected, operator: hash('other') }), unavailable);
  await assert.rejects(reader.readAuthority({ ...ref, projectId: '888' }, new AbortController().signal), unavailable);
  await assert.rejects(reader.readAuthority(ref, AbortSignal.abort()), unavailable);
  const before = await read();
  before[0].launch.saved.fields.Company = 'Other';
  assert.deepEqual(await read(), [settings.review.permission]);
  state.onSnapshot = () => { state.at = settings.review.permission.expiresAt; };
  await assert.rejects(read(), unavailable);
  assert.equal(await button(), undefined);
  assert.deepEqual([worker.puts, worker.inserts], [0, 0]);
});

test('approval lookup that finishes after its deadline never starts the journal read', async t => {
  const { state, settings, ref } = await reviewedBridge(t);
  const selected = { ...ref, operator, revision: settings.review.permission.revision };
  const { promise, resolve } = Promise.withResolvers();
  const late = createSavedForm1Authority({ ...settings, timeoutMs: 5, authorize: () => promise }, () => true);
  await assert.rejects(late.readApproval(selected), /Saved visit approval unavailable/);
  resolve(true);
  await new Promise(done => setImmediate(done));
  assert.equal(state.snapshots, undefined);
});

test('Form 1 is separately approved for one original visit. GET and Clean display never issue', async t => {
  const { state, lead, request, token, page, post } = await approvedVisit(t);
  assert.match(request.body, /Continue to Free-Test Request/);
  assert.equal(action((await page('/request')).body), token);
  const clean = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(request.body);
  assert.ok(clean);
  const display = await page(clean[1]);
  assert.match(display.body, /Harbor Plumbing/);
  assert.doesNotMatch(display.body, /lead-continue|Free-Test Request|journeyToken/);
  assert.equal((await page('/lead-continue')).statusCode, 404);
  assert.equal((await post(hash('wrong'))).statusCode, 409);
  assert.equal((await post(token, { origin: 'https://other.example.invalid' })).statusCode, 403);
  assert.equal((await post(token, { cookie: '__Host-sylvara-visit=' + hash('other') })).statusCode, 409);
  assert.equal(state.issues.length, 0);
  assert.equal(state.verifications.length, 0);
  assert.equal(state.rows.length, 2);
  const responses = await Promise.all([post(), post()]);
  assert.equal(responses.filter(result => result.statusCode === 200).length, 1);
  assert.equal(responses.filter(result => result.body.includes(accessUrl)).length, 1);
  const next = responses.find(result => result.statusCode === 200);
  assert.equal(isValidToken(next.body.match(/#journeyToken=([^"]+)"/)?.[1]), true);
  assert.equal(isValidToken('z'.repeat(43)), false);
  assert.equal(next.headers.Location, undefined);
  assert.equal(next.headers['Referrer-Policy'], 'no-referrer');
  assert.match(next.headers['Cache-Control'], /no-store/);
  assert.match(next.headers['Content-Security-Policy'], /form-action 'none'; script-src 'sha256-/);
  assert.deepEqual(state.issues, [{ target: lead.launch.saved.target, modifiedTime: lead.launch.saved.modifiedTime }]);
  assert.deepEqual(state.verifications, state.issues);
  const { owner, content } = JSON.parse(state.rows[2].CONTENT);
  const key = hash(JSON.stringify(['lead-action/1', projectId, lead.launch.launchKey, 'form1']));
  assert.equal(state.contexts.length, 2);
  assert.notEqual(state.contexts[0].signal, state.contexts[1].signal);
  for (const context of state.contexts) {
    assert.deepEqual(Object.keys(context).sort(), ['claim', 'deadline', 'permission', 'signal']);
    assert.ok(context.deadline > state.at && context.deadline <= state.at + 12000);
    assert.deepEqual(context.claim, { key, owner, content });
    assert.deepEqual(context.permission, state.authority);
    assert.notEqual(context.permission, state.authority);
    assert.ok(context.signal instanceof AbortSignal && context.signal.aborted);
    assert.ok(Object.isFrozen(context) && Object.isFrozen(context.claim) && Object.isFrozen(context.permission));
    assert.throws(() => { context.permission.launch.saved.fields.Services_Handled[0] = 'Changed'; });
  }
  assert.equal((await post()).statusCode, 409);
  assert.equal(action((await page('/request')).body), undefined);
  assert.equal(state.issues.length, 1);
  assert.deepEqual(state.rows.map(row => row.EVENT_KIND), ['lead_claim', 'visit', 'lead_claim']);
  for (const sensitive of [lead.launch.saved.target.leadId, lead.launch.saved.target.orgHash, lead.launch.form1.approvalId,
    lead.launch.launchKey, token, gateway, 'journeyToken']) assert.ok(!JSON.stringify(state.rows).includes(sensitive));
  for (const secret of [lead.launch.saved.target.leadId, lead.launch.launchKey, token, start.companyName]) {
    assert.ok(!next.body.includes(secret));
  }
});

test('expiry during the last journal read withholds an issued link and keeps the slot spent', async t => {
  const { state, post } = await approvedVisit(t);
  let reads = 0;
  state.onVerify = () => {
    state.onVisitRead = () => {
      reads++;
      state.at = state.authority.expiresAt;
    };
  };
  const response = await post();
  assert.equal(reads, 1);
  assert.equal(response.statusCode, 409);
  assert.doesNotMatch(response.body, /journeyToken|href=/);
  assert.equal((await post()).statusCode, 409);
  assert.equal(state.issues.length, 1);
});

test('a final session mismatch, revocation or concurrent Stop withholds the link and never reissues', async t => {
  for (const change of [
    () => { throw new Error('synthetic private session revoked'); },
    f => { f.state.verification = { status: 'resumed' }; },
    f => { f.state.verification = { accessUrl: gateway + '#journeyToken=' + 'a'.repeat(42) + 'w' }; },
    f => { f.state.verification = { target: { ...f.lead.launch.saved.target, leadId: '2020202020' } }; },
    f => { f.state.verification = { extraGrant: 'forbidden' }; },
    f => { f.state.at = f.state.authority.expiresAt; },
    async f => {
      const manage = await f.page('/prepare');
      f.stopped = await f.page('/stop', { proof: manage.proof });
    },
  ]) {
    const f = await approvedVisit(t);
    f.state.onVerify = () => change(f);
    const response = await f.post();
    if (f.stopped) assert.equal(f.stopped.statusCode, 303);
    assert.ok(response.statusCode >= 400);
    assert.doesNotMatch(response.body, /journeyToken|href=|synthetic|revoked/);
    assert.equal((await f.post()).statusCode, 409);
    assert.equal(f.state.issues.length, 1);
    assert.equal(f.state.verifications.length, 1);
    assert.ok(f.state.contexts.every(context => context.signal.aborted));
  }
});

test('timed-out issuer and verifier calls are cancelled, with no link or repeat command', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['onIssue', 'onVerify']) {
    const { state, post } = await approvedVisit(t);
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    state[stage] = context => {
      entered.resolve(context);
      return pending.promise;
    };
    const held = post();
    const { signal } = await entered.promise;
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(stage === 'onIssue' ? 12000 : 6000);
    const response = await held;
    assert.equal(signal.aborted, true);
    assert.equal(response.statusCode, 503);
    assert.doesNotMatch(response.body, /journeyToken|href=/);
    pending.resolve();
    assert.equal((await post()).statusCode, 409);
    assert.equal(state.issues.length, 1);
    assert.equal(state.verifications.length, stage === 'onIssue' ? 0 : 1);
  }
});

test('a resume retains the saved CRM checks and uses the same verified link only once', async t => {
  const { state, post } = await approvedVisit(t);
  state.response = { status: 'resumed' };
  state.onIssue = () => { state.reads.length = 0; };
  const next = await post();
  assert.equal(next.statusCode, 200);
  assert.deepEqual(state.reads, ['read', 'audit']);
  assert.ok(next.body.includes(accessUrl));
  assert.equal((await post()).statusCode, 409);
  assert.equal(state.issues.length, 1);
  assert.equal(state.verifications.length, 1);
});

test('a new issue can initialize a Journey but a resume cannot bypass a changed saved version', async t => {
  for (const status of ['issued', 'resumed']) {
    const { row, state, post } = await approvedVisit(t);
    state.response = { status };
    state.onIssue = () => { row.Intake_Submission_ID = 'changed-journey'; };
    const response = await post();
    if (status === 'issued') assert.equal(response.statusCode, 200);
    else {
      assert.ok(response.statusCode >= 400);
      assert.doesNotMatch(response.body, /journeyToken|href=/);
    }
    assert.equal(state.verifications.length, status === 'issued' ? 1 : 0);
    assert.equal((await post()).statusCode, 409);
    assert.equal(state.issues.length, 1);
  }
});

test('the Form 1 capability cannot upgrade a read-only visit or transfer a proof to a different Lead', async t => {
  const f = fixture(t);
  const { proof } = await f.prepare();
  assert.equal((await f.page('/start', { ...start, proof })).statusCode, 303);
  authorizeForm(f);
  assert.equal(action((await f.page('/request')).body), undefined);
  assert.equal(f.state.approvals.length, 0);
  const original = await approvedVisit(t);
  const other = await approvedVisit(t, true);
  assert.equal((await other.post(original.token)).statusCode, 409);
  assert.equal(other.state.issues.length, 0);
  assert.equal((await f.page('/lead-continue', { proof: original.token })).statusCode, 409);
  assert.equal(f.state.issues.length, 0);
  const manage = await original.page('/prepare');
  assert.equal((await original.page('/stop', { proof: manage.proof })).statusCode, 303);
  assert.equal((await original.post()).statusCode, 409);
  assert.equal(original.state.issues.length, 0);
});

test('authority and both saved Lead reads must remain exact before Form 1 dispatch', async t => {
  for (const change of [
    f => { f.state.authority.status = 'revoked'; },
    f => { f.state.authority.launch.browser = hash('different'); },
    f => { f.state.authority.launch.saved.modifiedTime = '2026-03-09T00:00:01+00:00'; },
    f => { f.state.authority.launch.saved.fields.Company = 'Changed'; },
    f => { f.state.authority.revision = hash('other'); },
    f => { f.state.authority.visitClaim = hash('another claim'); },
    f => { f.state.at = f.state.authority.expiresAt; },
    f => { f.state.authority.expiresAt++; },
    f => { f.state.auditPatch = { Primary_Service_Area: '00012' }; },
    f => { f.row.Intake_Submission_ID = 'already-issued'; },
    f => { f.lead.form1.issueOrResume = () => assert.fail('replacement issuer'); },
    f => { f.lead.form1.verifyIssued = () => assert.fail('replacement verifier'); },
    f => { f.lead.form1.accessPage = gateway + 'other'; },
    f => { f.lead.form1.enabled = false; },
  ]) {
    const f = await approvedVisit(t);
    const handler = f.open();
    change(f);
    const response = await f.post(f.token, undefined, handler);
    assert.ok(response.statusCode >= 400);
    assert.doesNotMatch(response.body, /journeyToken|href=/);
    assert.equal(f.state.issues.length, 0);
    assert.equal(f.state.rows.length, 2);
  }
});

test('a spent Form 1 reservation survives loss of authority or disagreement during readback', async t => {
  for (const during of ['revoked', 'diverged', 'stopped', 'expired']) {
    const f = await approvedVisit(t);
    f.state.onClaim = () => {
      if (during === 'revoked') f.state.authority = null;
      if (during === 'diverged') f.state.auditPatch = { Company: 'Other company' };
      if (during === 'stopped') f.state.revoked = true;
      if (during === 'expired') f.state.at = f.state.authority.expiresAt;
    };
    const response = await f.post();
    assert.ok(response.statusCode >= 400);
    assert.equal(f.state.rows.length, 3);
    assert.equal(f.state.issues.length, 0);
    assert.equal((await f.post()).statusCode, 409);
  }
});

test('a claim change during the last approval read holds dispatch or disclosure', async t => {
  for (const afterIssue of [false, true]) {
    const f = await approvedVisit(t);
    f.state.onApproval = () => {
      if (f.state.rows.length === 3 && Boolean(f.state.issues.length) === afterIssue) {
        f.state.rows[afterIssue ? 2 : 0].CONTENT = '{}';
      }
    };
    const response = await f.post();
    assert.ok(response.statusCode >= 400);
    assert.doesNotMatch(response.body, /journeyToken|href=/);
    assert.ok((await f.post()).statusCode >= 400);
    assert.equal(f.state.issues.length, afterIssue ? 1 : 0);
  }
});

test('uncertain dispatch, revoked approval, changed claims or unsafe response never expose or retry a link', async t => {
  for (const change of [
    () => { throw new Error('synthetic private issuer diagnostic'); },
    f => { f.state.authority = null; },
    f => { f.state.at = f.state.authority.expiresAt; },
    f => { f.state.revoked = true; },
    f => { f.state.rows[0].CONTENT = '{}'; },
    f => { f.state.rows[2].CONTENT = '{}'; },
    f => { f.state.response = { status: 'unknown' }; },
    f => { f.state.response = { target: { ...f.lead.launch.saved.target, leadId: '2020202020' } }; },
    f => { f.state.response = { extraGrant: 'forbidden' }; },
    f => { f.state.response = { accessUrl: accessUrl.replace('request.', 'other.') }; },
    f => { f.state.response = { accessUrl: accessUrl + '&lead=123' }; },
    f => { f.state.response = { accessUrl: gateway + '#journeyToken=' + 'z'.repeat(43) }; },
    f => { f.state.response = { accessUrl: accessUrl.replace('z'.repeat(10), f.lead.launch.saved.target.leadId) }; },
  ]) {
    const f = await approvedVisit(t);
    const original = structuredClone(f.state.authority);
    f.state.onIssue = () => change(f);
    const response = await f.post();
    assert.ok(response.statusCode >= 400);
    assert.doesNotMatch(response.body, /journeyToken|href=|diagnostic|synthetic/);
    f.state.authority = original;
    f.state.revoked = false;
    assert.ok((await f.post()).statusCode >= 400);
    assert.equal(f.state.issues.length, 1);
  }
});
