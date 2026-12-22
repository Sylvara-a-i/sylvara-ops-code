'use strict';

const { test } = require('node:test');
const { Readable } = require('node:stream');
const { createDirectOperator } = require('./direct-operator');
const assert = require('node:assert/strict');
const { hash } = require('./visit-journal');
const { createLeadCorrection, createCorrectedLeadVisit } = require('./lead-correction');
const { createSavedLeadVisit } = require('./lead-saved-visit');
const { leadReview } = require('./lead-business');

const start = Date.parse('2026-06-10T10:00:00Z');
const projectId = '101';
const operator = hash('operator');
const browser = hash('browser');
const predecessor = hash('predecessor');

function fixture({ browser = hash('browser'), predecessor = hash('predecessor') } = {}) {
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const target = { module: 'Leads', orgHash: hash('sandbox'), leadId: '1010101010' };
  const fields = { Company: 'Sample Plumbing', Primary_Service_Area: '00010, 00011',
    Normal_Business_Hours: '24/7', Services_Handled: null };
  const saved = { target, fields, environment: 'sandbox', eligible: true, unconverted: true,
    modifiedTime: '2026-06-10T09:55:00+00:00' };
  const launch = { projectId, operator, browser, predecessor, launchKey: hash('launch'),
    environment: 'Development', crmEnvironment: 'sandbox', synthetic: true, automationContained: true,
    schemaVerified: true, serviceChoices: ['Drains', 'Water heaters'], saved, issuedAt: start, expiresAt: start + 900000 };
  const state = { at: start + 10000, selected: true, current: true, rows: [], writes: [], audits: 0,
    original: structuredClone(saved), approval: { purpose: 'lead_correction', status: 'verified_active',
      launch: structuredClone(launch), issuedAt: start + 1000, expiresAt: start + 100000 } };
  const now = () => state.at;
  const actor = { projectId, operator, browser, revision: predecessor, stillCurrent: async () => state.current };
  const app = () => ({ config: Object.freeze({ projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' } });
  const auditor = app();
  auditor.zcql = () => ({ async executeZCQLQuery(sql) {
    const keys = [...sql.matchAll(/'([a-f0-9]{64})'/g)].map(hit => hit[1]);
    assert.ok(keys.length === 2 || keys.length === 8);
    return state.rows.filter(row => keys.includes(row.OPERATION_KEY) || keys.includes(row.REVISION_KEY))
      .map(row => ({ DemoOperatorEventsV1: { ...row } }));
  } });
  const claims = { enabled: true, env, projectId, writer: app(), auditor, keySecret: hash('claim'), timeoutMs: 1000 };
  const transport = { ready: () => true, async insert(ref, row) {
    assert.equal(ref.app, claims.writer);
    if (state.rows.some(r => r.OPERATION_KEY === row.OPERATION_KEY || r.REVISION_KEY === row.REVISION_KEY)) return 'duplicate';
    state.rows.push({ ...row, ROWID: String(state.rows.length + 1) });
    state.afterClaim?.();
    return 'success';
  } };
  const binding = { origin: 'https://synthetic.invalid', operatorDigest: operator, job: { projectId } };
  const lead = { enabled: true, env, now, binding, launch, claims, keySecret: hash('selection'),
    read: async () => state.original, audit: async () => state.audit ?? state.original,
    authorize: async candidate => state.selected && candidate.launchKey === launch.launchKey };
  const correction = Object.freeze({ enabled: true,
    async readApproval(ref, signal) {
      assert.deepEqual(ref, { projectId, operator, browser, predecessor, launchKey: launch.launchKey });
      signal.throwIfAborted();
      state.beforePermission?.();
      return [state.approval];
    },
    async update(operation, signal) {
      signal.throwIfAborted();
      state.writes.push(structuredClone(operation));
      const { id, ...changes } = operation.body.data[0];
      assert.equal(id, target.leadId);
      state.after = { ...structuredClone(saved), modifiedTime: '2026-06-10T10:00:10+00:00', fields: { ...fields, ...changes } };
      const result = { status: 'updated', target: structuredClone(target), modifiedTime: state.after.modifiedTime };
      state.afterWrite?.(result);
      return result;
    },
    async auditUpdate(identity, signal) {
      signal.throwIfAborted();
      assert.deepEqual(identity, target);
      state.audits++;
      return state.after;
    } });
  const successor = Object.freeze({ enabled: true,
    async readApproval(ref, signal) {
      signal.throwIfAborted();
      if (!state.reapproved) return [];
      const row = { purpose: 'corrected_lead', status: 'verified_active', confirmationRef: ref.confirmationRef,
        launch: { ...structuredClone(launch), saved: structuredClone(state.after), launchKey: ref.successorKey,
          issuedAt: start + 10000, expiresAt: start + 800000 } };
      state.changeApproval?.(row);
      return [row];
    },
    read: async () => state.after, audit: async () => state.successorAudit ?? state.after });
  const edit = () => createLeadCorrection(lead, correction, transport);
  const reopen = () => createCorrectedLeadVisit(lead, successor, transport);
  const edits = { ...leadReview(fields), companyName: 'Sample Plumbing LLC', services: 'Drains' };
  async function save() {
    const { proof } = await edit().review(actor);
    return edit().confirm(actor, proof, edits);
  }
  return { state, actor, lead, correction, successor, transport, edits, edit, reopen, save };
}

function operatorVisit() {
  const key = 'b'.repeat(64);
  const browser = hash(JSON.stringify(['99', key]));
  const predecessor = hash('visit-v1:' + operator);
  const f = fixture({ browser, predecessor });
  const { lead, state } = f;
  const { env, binding, now } = lead;
  binding.origin = 'https://demo.development.catalystserverless.com';
  binding.operatorSubjectDigest = hash(JSON.stringify(['catalyst-operator/1', binding.job.projectId, '99']));
  const host = { enabled: true, binding, env, now, resolveDirect: assert.fail,
    savedLead: Object.freeze({ hostSha256: hash('private'), receiptKeySha256: hash('receipt'),
      eventKeySha256: hash('event') }),
    resolve(scope, signal, previous) {
      assert.equal(scope.browser, browser);
      assert.equal(previous, predecessor);
      signal.throwIfAborted();
      return lead;
    } };
  const visits = [];
  const config = Object.freeze({ projectId, environment: 'Development' });
  const transport = { ready: f.transport.ready, insertClaim: f.transport.insert, initialize(_, { scope }) {
    if (scope === 'user') return { config, userManagement: () => ({ getCurrentUser: () => ({
      status: 'ACTIVE', is_confirmed: true, user_id: '99', email_id: 'operator', role_details: { role_name: 'App User' },
    }) }) };
    return { config, zcql: () => ({ executeZCQLQuery(sql) {
      if (sql.includes("EVENT_KIND = 'visit'")) return visits.slice(-1);
      const match = /WHERE OPERATION_KEY = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
      assert.ok(match);
      return visits.filter(row => row.OPERATION_KEY === match[1]);
    } }) };
  }, insertVisit(_, row) {
    assert.equal(row.EVENT_KIND, 'visit');
    visits.push({ ...row, ROWID: String(100 + visits.length) });
    return 'success';
  } };
  const resolveCorrection = (ref, signal) => {
    signal.throwIfAborted();
    assert.deepEqual(ref, { projectId, operator, browser, predecessor, launchKey: lead.launch.launchKey });
    return Object.freeze(state.after ? { mode: 'corrected', role: f.successor } : { mode: 'edit', role: f.correction });
  };
  async function open(url, values, editable = true) {
    // Recreate every handler, including the request following the redirect.
    const handler = createDirectOperator(host, transport, editable ? { resolveCorrection } : {});
    const req = Object.assign(Readable.from([Buffer.from(new URLSearchParams(values).toString())]), {
      url, method: values ? 'POST' : 'GET', headers: { 'content-type': 'application/x-www-form-urlencoded',
        cookie: '__Host-sylvara-visit=' + key, origin: binding.origin },
    });
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; },
      end(html = '') {
        this.html = html;
        this.proof = /name="proof" value="([a-f0-9]+)"/.exec(html)?.[1];
        this.review = /href="([^"]+\/lead-review\/[a-f0-9]{64})"/.exec(html)?.[1];
      } };
    await handler(req, response);
    return response;
  }
  return { ...f, open, visits };
}

test('direct operator saves only reviewed corrections and reopens the independently confirmed version across workers', async () => {
  const { state, edits, open, visits } = operatorVisit();
  const page = await open('/prepare');
  const review = await open(page.review);
  assert.equal(review.statusCode, 200);
  assert.match(review.html, /Review business details/);
  assert.doesNotMatch(review.html, /1010101010|Sample Plumbing LLC/);
  const form = { proof: review.proof, ...edits };
  assert.equal((await open('/lead-review', form, false)).statusCode, 404);
  assert.equal((await open('/lead-review', { ...form, assigned: 'other' })).statusCode, 400);
  assert.equal(state.writes.length, 0);
  const saved = await open('/lead-review', form);
  assert.equal(saved.statusCode, 303);
  assert.equal(state.writes.length, 1);
  const receipt = await open(saved.headers.Location);
  assert.match(receipt.html, /Corrections saved/);
  assert.doesNotMatch(receipt.html, /1010101010|Sample Plumbing LLC/);
  assert.equal((await open(receipt.review)).statusCode, 409);
  assert.equal((await open('/lead-review', form)).statusCode, 409);
  assert.equal(state.writes.length, 1);
  assert.equal(visits.length, 0);
  state.reapproved = true;
  const approved = await open(receipt.review);
  assert.equal(approved.statusCode, 303);
  const setup = await open(approved.headers.Location);
  assert.match(setup.html, /Sample Plumbing LLC/);
  assert.equal(setup.proof.length, 142);
  const start = await open('/start', { proof: setup.proof, companyName: edits.companyName, hours: '24/7',
    services: 'Drains', serviceArea: '00010', preset: 'drain' });
  assert.equal(start.statusCode, 303);
  assert.equal(state.writes.length, 1);
  assert.equal(visits.length, 1);
  assert.equal(JSON.parse(visits[0].CONTENT).source, 'selected');
  assert.doesNotMatch(visits[0].CONTENT, /1010101010/);
  assert.equal((await open(receipt.review)).statusCode, 409);
});

test('correction is opt-in, privately scoped and separate from both Start and continuation', async () => {
  const f = fixture();
  assert.equal(createLeadCorrection(f.lead), undefined);
  assert.equal(createCorrectedLeadVisit(f.lead), undefined);
  assert.deepEqual(Object.keys(f.edit()).sort(), ['assertIdle', 'confirm', 'review']);
  assert.deepEqual(Object.keys(f.reopen()).sort(), ['assertIdle', 'attach', 'resume', 'review']);
  for (const patch of [{ update: f.lead.audit }, { auditUpdate: f.correction.update }, { issueOrResume() {} }]) {
    assert.throws(() => createLeadCorrection(f.lead, Object.freeze({ ...f.correction, ...patch }), f.transport));
  }
  assert.throws(() => createLeadCorrection({ ...f.lead, form1: {} }, f.correction, f.transport));
  assert.throws(() => createCorrectedLeadVisit(f.lead, Object.freeze({ ...f.successor, update() {} }), f.transport));
  const review = await f.edit().review(f.actor);
  assert.deepEqual(review.leadReview, leadReview(f.lead.launch.saved.fields));
  assert.equal(review.leadUntil, f.state.approval.expiresAt);
  assert.deepEqual(await f.edit().confirm(f.actor, review.proof, review.leadReview), { status: 'Unchanged' });
  assert.deepEqual(f.state.writes, []);
  assert.deepEqual(f.state.rows, []);
});

test('one conditional patch survives a cold restart only with fresh approval of the exact saved version', async () => {
  const { state, lead, actor, transport, reopen, save } = fixture();
  assert.deepEqual(await save(), { status: 'SavedAwaitingApproval' });
  assert.deepEqual(state.writes, [{ target: lead.launch.saved.target,
    headers: { 'If-Unmodified-Since': lead.launch.saved.modifiedTime }, body: {
      data: [{ id: lead.launch.saved.target.leadId, Company: 'Sample Plumbing LLC', Services_Handled: ['Drains'] }],
      trigger: [], skip_feature_execution: [{ name: 'cadences' }] } }]);
  assert.equal(state.audits, 1);
  assert.equal(state.rows.length, 2);
  assert.doesNotMatch(JSON.stringify(state.rows), /Sample Plumbing|Drains|leadId|modifiedTime/);
  await assert.rejects(createSavedLeadVisit(lead, transport).review(actor));
  await assert.rejects(reopen().review(actor));
  state.reapproved = true;
  const view = await reopen().review(actor);
  assert.equal(view.leadDefaults.companyName, 'Sample Plumbing LLC');
  assert.equal(view.leadDefaults.services, 'Drains');
  assert.deepEqual(await reopen().resume(actor), view);
  await reopen().attach(actor, view.proof, hash('new visit'), view.leadDefaults);
  assert.equal(state.rows.length, 3);
  await assert.rejects(reopen().attach(actor, view.proof, hash('other visit'), view.leadDefaults));
  assert.equal(state.writes.length, 1);
});

test('foreign fields, stale matching timestamps, changed actors, permission epochs or scope hold before writing', async () => {
  for (const change of [
    f => { f.edits.callbackNumber = 'never'; }, f => { f.edits.services = 'Not approved'; },
    f => { f.actor.browser = hash('different'); }, f => { f.actor.operator = hash('different'); },
    f => { f.actor.revision = hash('active'); }, f => { f.state.original.target.leadId = '2020202020'; },
    f => { f.state.original.fields.Services_Handled = []; },
    f => { f.state.audit = { ...f.state.original, eligible: false }; },
    f => { f.state.approval.issuedAt++; }, f => { f.state.approval.launch.saved.fields.Company = 'Other'; },
    f => { f.state.approval.status = 'withdrawn'; }, f => { f.state.at = f.state.approval.expiresAt; },
    f => { f.state.afterClaim = () => { f.state.selected = false; }; },
    f => { f.state.afterClaim = () => { f.state.approval.status = 'withdrawn'; }; },
    f => { f.state.afterClaim = () => { f.state.current = false; }; },
    f => { f.state.afterClaim = () => { f.state.original.fields.Company = 'Changed'; }; },
  ]) {
    const f = fixture();
    const { proof } = await f.edit().review(f.actor);
    change(f);
    await assert.rejects(f.edit().confirm(f.actor, proof, f.edits), String(change));
    assert.equal(f.state.writes.length, 0);
  }
});

test('two simultaneous saves have one durable owner and a lost or inconsistent response never retries', async () => {
  const race = fixture();
  const results = await Promise.allSettled([race.save(), race.save()]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.state.writes.length, 1);
  for (const change of [
    () => { throw new Error('response lost'); }, result => { result.status = 'unknown'; },
    result => { result.target.leadId = '2020202020'; }, (result, state) => { state.after.fields.Company = 'Other'; },
    (result, state) => { state.after.unconverted = false; }, (result, state) => { state.after.target.leadId = '2020202020'; },
    (result, state) => { state.approval.status = 'withdrawn'; },
  ]) {
    const f = fixture();
    f.state.afterWrite = result => change(result, f.state);
    await assert.rejects(f.save());
    assert.equal(f.state.audits, 1);
    assert.equal(f.state.rows.length, 1);
    f.state.afterWrite = undefined;
    f.state.reapproved = true;
    await assert.rejects(f.save());
    await assert.rejects(f.reopen().review(f.actor));
    assert.equal(f.state.writes.length, 1);
  }
});

test('a withdrawal during the final idle check consumes the attempt without entering the writer', async () => {
  const f = fixture();
  let permissionReads = 0;
  f.state.beforePermission = () => { if (f.state.rows.length) permissionReads++; };
  f.actor.stillCurrent = async () => {
    if (permissionReads === 2) f.state.approval.status = 'withdrawn';
    return true;
  };
  await assert.rejects(f.save());
  assert.equal(f.state.rows.length, 1);
  assert.equal(f.state.writes.length, 0);
  await assert.rejects(f.save());
});

test('an active tablet cannot swap the approved correction or successor epoch during its final idle read', async () => {
  const f = fixture();
  const original = f.edit();
  await original.review(f.actor);
  f.state.approval.expiresAt--;
  await assert.rejects(original.assertIdle(f.actor));
  await f.save();
  f.state.reapproved = true;
  const successor = f.reopen();
  await successor.review(f.actor);
  f.state.changeApproval = row => { row.launch.expiresAt--; };
  await assert.rejects(successor.assertIdle(f.actor));
});

test('reapproval cannot substitute a new actor, Lead, saved row, epoch or another correction', async () => {
  const f = fixture();
  await f.save();
  f.state.reapproved = true;
  for (const change of [
    row => { row.launch.saved.fields.Company = 'Other'; }, row => { row.launch.saved.target.leadId = '2020202020'; },
    row => { row.launch.operator = hash('other'); }, row => { row.launch.browser = hash('other'); },
    row => { row.launch.launchKey = f.lead.launch.launchKey; }, row => { row.launch.expiresAt = f.state.at; },
    row => { row.launch.issuedAt--; }, row => { row.confirmationRef = hash('unrelated'); },
    row => { row.status = 'revoked'; },
  ]) {
    f.state.changeApproval = change;
    await assert.rejects(f.reopen().review(f.actor), String(change));
  }
  delete f.state.changeApproval;
  const view = await f.reopen().review(f.actor);
  f.state.successorAudit = { ...f.state.after, modifiedTime: '2026-06-10T10:00:11+00:00' };
  await assert.rejects(f.reopen().attach(f.actor, view.proof, hash('next'), view.leadDefaults));
  delete f.state.successorAudit;
  f.state.reapproved = false;
  await assert.rejects(f.reopen().attach(f.actor, view.proof, hash('next'), view.leadDefaults));
  assert.equal(f.state.rows.length, 2);
});
