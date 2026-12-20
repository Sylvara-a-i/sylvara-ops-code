'use strict';

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { company, keySecret, NOW } = require('./demo-fixture');
const { requestRow } = require('./development-mail-proof');
const { handle } = require('./development-operator');
const { proposeVisitPlan, prepareVisitPlan } = require('./development-visit-plan');
const { preparePlan, selectLinkedPlan, variables } = require('./evidence');
const { linkFor } = require('./tablet-binding');
const { hash, TTL } = require('./visit-journal');

const origin = 'https://sample.development.catalystserverless.com';
const projectId = '101';
const user = { user_id: '10', role_details: { role_name: 'App User' }, email_id: 'owner@example.invalid',
  status: 'ACTIVE', is_confirmed: true };
const operator = hash(user.email_id);
const job = { projectId, poolId: '202', expiresAt: '2026-01-01T00:00:00Z' };
const binding = { origin, job, operatorDigest: operator, requestId: '303', requestOwner: requestRow(job).OWNER };

// Start and stop through the actual operator handler. Only the Catalyst
// identity and Data Store are synthetic. Never approve a key by echoing it.
async function fixture(preset = 'cooling', services = 'Heating, Cooling', trade = 'hvac') {
  const config = Object.freeze({ environment: 'Development', projectId });
  const rows = [];
  const lookups = [];
  const state = { at: NOW, rows, lookups, approvals: [] };
  const now = () => state.at;
  function lookup(sql) {
    const match = /WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
    if (match) return rows.filter(row => row[match[1]] === match[2]).map(row => ({ DemoOperatorEventsV1: row }));
    assert.match(sql, /EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1/);
    return rows.length ? [{ DemoOperatorEventsV1: rows.at(-1) }] : [];
  }
  const writer = { config, zcql: () => ({ executeZCQLQuery: lookup }) };
  const initialize = (_, { scope }) => scope === 'user'
    ? { config, userManagement: () => ({ getCurrentUser: () => user }) } : writer;
  function insertVisit(_, row) {
    rows.push({ ...row, ROWID: String(rows.length + 1) });
    return 'success';
  }
  let cookie;
  async function page(url, values) {
    const req = Object.assign(Readable.from([Buffer.from(new URLSearchParams(values).toString())]),
      { url, method: values ? 'POST' : 'GET', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' } });
    const res = { setHeader(name, value) { if (name === 'Set-Cookie') cookie = value.split(';')[0]; },
      end(body = '') { this.proof = /name="proof" value="([0-9a-f]+)"/.exec(body)?.[1]; } };
    await handle(req, res, { initialize, binding, insertVisit, now, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' } });
    assert.equal(res.statusCode, values ? 303 : 200);
    return res.proof;
  }
  await page('/start', { proof: await page('/prepare'), preset, services, companyName: 'Meadow, LLC',
    hours: '24/7', serviceArea: '00011; 00010' });
  state.stop = async () => page('/stop', { proof: await page('/prepare') });
  const selector = Object.freeze({ projectId, operator, revision: rows[0].REVISION_KEY });
  const { owner, route } = company('a');
  route.inboundWebhookUrl = origin + '/server/demo_voice/admit';
  route.opensAt = NOW;
  const { visitKey, authorizationId, journeyId, expiresAt } = preparePlan({ owner, route, trade,
    companyName: 'Meadow LLC', hours: '24 hours a day, 7 days a week',
    serviceArea: ['00011', '00010'], services: services.split(', ') }, keySecret).route;
  state.approval = Object.freeze({ ...selector, visitKey, owner, authorizationId, journeyId, expiresAt, status: 'verified_active' });
  const auditor = { config, credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
    zcql: () => ({ executeZCQLQuery(sql) { lookups.push(sql); return lookup(sql); } }) };
  state.input = { selector, origin, owner, route, auditor, keySecret, now, timeoutMs: 1000,
    readApproval(ref) { state.approvals.push(ref); return [state.approval]; } };
  return state;
}

test('a single approved tablet revision round trips through the assignment selector and voice variables', async () => {
  for (const [preset, services, trade] of [['cooling', 'Heating, Cooling', 'hvac'], ['garage', 'Garage doors', 'garage_door'],
    ['drain', 'Drains', 'plumbing'], ['heater', 'Fixtures, Water heaters', 'plumbing']]) {
    const { input, rows, approvals, lookups, approval } = await fixture(preset, services, trade);
    const result = await prepareVisitPlan(input);
    const { plans, selector, visitKey } = result;
    assert.deepEqual(Object.keys(result).sort(), ['plans', 'selector', 'visitKey']);
    assert.equal(visitKey, approval.visitKey);
    assert.deepEqual(approvals, [{ ...input.selector, visitKey }]);
    assert.equal(plans.length, 1);
    assert.equal(rows.length, 1);
    assert.ok(lookups.every(sql => sql.includes(selector.revision) && !sql.includes('ORDER BY')));
    const [source] = plans;
    assert.ok([result, plans, selector, source, source.route, source.route.binding, source.services, source.serviceArea,
      approvals[0]].every(Object.isFrozen));
    assert.equal(source.trade, trade);
    assert.equal(source.route.visitKey, undefined);
    const { visit } = JSON.parse(rows[0].CONTENT);
    const selected = selectLinkedPlan(plans.map(value => preparePlan(value, keySecret)), keySecret, visit, visitKey);
    assert.equal(linkFor({ ...selector, visit }, selected, keySecret).EVENT_KIND, 'telephone_visit');
    assert.deepEqual(variables(selected), { company_name: 'Meadow LLC', services,
      business_hours: '24 hours a day, 7 days a week', service_area: '00011, 00010' });
    input.route.binding.companyId = 'other';
    assert.equal(source.route.binding.companyId, 'company-a');
  }
});

test('review can pin a saved profile before issuance without approving it or reading the latest business', async () => {
  const { input, approvals, approval, rows, stop } = await fixture();
  const { readApproval, ...fields } = input;
  const proposal = await proposeVisitPlan(fields);
  assert.deepEqual(Object.keys(proposal).sort(), ['plans', 'selector']);
  assert.deepEqual(proposal.selector, { ...fields.selector, visitKey: approval.visitKey });
  assert.ok([proposal, proposal.selector, proposal.plans, proposal.plans[0]].every(Object.isFrozen));
  assert.deepEqual(approvals, []);
  assert.equal(rows.length, 1);
  await assert.rejects(proposeVisitPlan(input));
  await assert.rejects(prepareVisitPlan(fields));
  await assert.rejects(prepareVisitPlan({ ...fields, readApproval: () => [proposal] }));
  assert.deepEqual((await prepareVisitPlan({ ...fields, readApproval })).plans, proposal.plans);
  await stop();
  await assert.rejects(proposeVisitPlan(fields));
  await assert.rejects(prepareVisitPlan(input));
  assert.equal(approvals.length, 1);
});

test('no implicit approval, cross-company assignment, alternate caller or out-of-window route', async () => {
  const { input, approval } = await fixture();
  const { route, selector } = input;
  for (const records of [[], [approval, approval], ...Object.keys(approval).map(field => [{ ...approval, [field]: 'other' }])]) {
    await assert.rejects(prepareVisitPlan({ ...input, readApproval: () => records }));
  }
  for (const patch of [{ readApproval: undefined }, { grant: true }, { owner: 'other' },
    { selector: Object.freeze({ ...selector, revision: hash('other') }) },
    { selector: Object.freeze({ ...selector, operator: hash('other') }) },
    { selector: Object.freeze({ ...selector, projectId: '222' }) },
    { origin: 'https://other.development.catalystserverless.com' }]) {
    await assert.rejects(prepareVisitPlan({ ...input, ...patch }));
  }
  for (const patch of [{ testCaller: route.receivingLine }, { testCaller: '+12025550103' }, { testCaller: undefined },
    { authorizationId: 'other' }, { opensAt: NOW - 1 }, { opensAt: NOW + 1 }, { expiresAt: NOW + TTL + 1 },
    { visitKey: approval.visitKey }, { binding: { ...route.binding, companyId: 'other' } }]) {
    await assert.rejects(prepareVisitPlan({ ...input, route: { ...route, ...patch } }));
  }
});

test('Stop wins both before the approval read and while it is pending', async () => {
  const state = await fixture();
  const { input, approval, approvals } = state;
  await assert.rejects(prepareVisitPlan({ ...input, async readApproval() {
    await state.stop();
    return [approval];
  } }));
  assert.equal(state.rows.length, 2);
  await assert.rejects(prepareVisitPlan(input));
  assert.deepEqual(approvals, []);
});

test('a changed approval while re-reading the journal cannot release the plan', async () => {
  const { input, approval } = await fixture();
  const row = { ...approval };
  const { auditor } = input;
  const read = auditor.zcql().executeZCQLQuery;
  let reviewed = false;
  auditor.zcql = () => ({ executeZCQLQuery(sql) {
    if (reviewed) row.status = 'revoked';
    return read(sql);
  } });
  await assert.rejects(prepareVisitPlan({ ...input, readApproval() { reviewed = true; return [row]; } }));
  assert.equal(row.status, 'revoked');
});

test('reader drift, expiry, route drift, missing or duplicate journal and stalled approval all hold', async () => {
  for (const change of [s => { s.at = s.approval.expiresAt; }, s => { s.input.route.binding.agentId = 'other'; },
    s => { s.input.auditor.credential.strictScope = false; }, s => { s.rows.length = 0; },
    s => { s.rows.push(s.rows[0]); }, s => { s.rows[0].CONTENT += ' '; }]) {
    const s = await fixture();
    await assert.rejects(prepareVisitPlan({ ...s.input, readApproval() { change(s); return [s.approval]; } }));
  }
  const state = await fixture();
  await assert.rejects(prepareVisitPlan({ ...state.input, timeoutMs: 150, readApproval: () => new Promise(() => {}) }));
  assert.equal(state.lookups.length, 2);
});
