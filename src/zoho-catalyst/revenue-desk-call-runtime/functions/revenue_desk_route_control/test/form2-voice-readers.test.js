'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { installOfflineGuard } = require('../../../../revenue-desk-release/test/helpers/offline-guard');
const guard = installOfflineGuard();
const { CRM_API_BASE_URL, DEAL_FIELDS, createForm2VoiceReaders } = require('../lib/crm-client');
const { NATIVE_CONVERSION_FIELDS } = require('../lib/configuration-conversion-reader');

const leadId = '7000000000001';
const dealId = '7000000000002';
const journeyId = 'synthetic_assisted_form2';
const modified = '2026-10-06T10:00:00-05:00';
const sentinel = 'synthetic-unrequested-data';

function fixture() {
  const config = { environment: 'development', crmApiBaseUrl: CRM_API_BASE_URL, platformTimeoutMs: 1000,
    crmOrganizationId: '606', crmOrganizationSha256: createHash('sha256').update('606').digest('hex') };
  const records = {
    lead: { data: [{ id: leadId, Converted__s: true, Intake_Submission_ID: journeyId, Modified_Time: modified,
      Converted_Date_Time: modified, Converted_Account: { id: '7000000000003', name: sentinel },
      Converted_Contact: { id: '7000000000004' }, Converted_Deal: { id: dealId } }],
    info: { count: 1, more_records: false } },
    deal: { data: [{ ...Object.fromEntries(DEAL_FIELDS.map(field => [field, null])), id: dealId,
      Modified_Time: modified, Intake_Submission_ID: journeyId, Owner: { name: sentinel } }], metadata: sentinel },
  };
  const requests = [];
  const auth = { lead: 'Zoho-oauthtoken synthetic-lead', deal: 'Zoho-oauthtoken synthetic-deal' };
  const org = { lead: { type: 'sandbox', zgid: '606' }, deal: { type: 'sandbox', zgid: '606' } };
  const options = {
    leadId, dealId, journeyId, now: () => Date.parse('2026-10-07T01:00:00Z'),
    leadReader: { connectionLinkName: 'synthetic_lead', authorization: async () => auth.lead },
    dealReader: { connectionLinkName: 'synthetic_setup', authorization: async () => auth.deal },
    async fetchImpl(url, options) {
      const { pathname, searchParams } = new URL(url);
      const role = Object.keys(auth).find(key => auth[key] === options.headers.Authorization);
      assert.ok(role && url.startsWith(CRM_API_BASE_URL + '/'));
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body, undefined);
      requests.push([role, pathname, Object.fromEntries(searchParams)]);
      const json = pathname.endsWith('/org') ? { org: [org[role]] } : records[role];
      return { status: 200, json: async () => structuredClone(json) };
    },
  };
  return { options, config, auth, org, records, requests, build: () => createForm2VoiceReaders(config, options) };
}

test('Form 2 receives only the two pinned read methods and selected CRM fields', async () => {
  const { build, requests, config, options } = fixture();
  const readers = build();
  assert.deepEqual(Object.keys(readers).sort(), ['conversionReader', 'crm']);
  assert.deepEqual(Object.keys(readers.conversionReader), ['readConversion']);
  assert.deepEqual(Object.keys(readers.crm), ['getDeal']);
  assert.ok([readers, readers.crm, readers.conversionReader].every(Object.isFrozen));
  config.crmApiBaseUrl = 'https://invalid.example.invalid';
  options.leadId = dealId;
  options.dealReader.authorization = options.leadReader.authorization;
  const conversion = await readers.conversionReader.readConversion(leadId);
  const deal = await readers.crm.getDeal(dealId);
  assert.deepEqual([conversion.originalLeadId, conversion.dealId, conversion.journeyId], [leadId, dealId, journeyId]);
  assert.equal(conversion.convertedAt, '2026-10-06T15:00:00.000Z');
  assert.deepEqual(Object.keys(deal), DEAL_FIELDS);
  assert.equal(deal.Modified_Time, modified);
  assert.ok(!JSON.stringify({ conversion, deal }).includes(sentinel));
  assert.deepEqual(requests, [
    ['lead', '/crm/v8/org', {}], ['deal', '/crm/v8/org', {}],
    ['lead', '/crm/v8/Leads', { ids: leadId, converted: 'true', fields: NATIVE_CONVERSION_FIELDS.join(','), per_page: '2' }],
    ['deal', '/crm/v8/org', {}], ['lead', '/crm/v8/org', {}],
    ['deal', '/crm/v8/Deals/' + dealId, { fields: DEAL_FIELDS.join(',') }],
  ]);
});

test('private readers reject ambiguous grants, foreign organizations and caller-selected records', async () => {
  for (const change of [
    f => { f.config.environment = 'production'; },
    f => { f.config.crmApiBaseUrl = 'https://invalid.example.invalid'; },
    f => { f.config.crmOrganizationId = '707'; },
    f => { f.options.leadId = dealId; },
    f => { f.options.dealId += '/other'; },
    f => { f.options.journeyId = ''; },
    f => { f.options.leadReader.authorization = f.options.dealReader.authorization; },
    f => { f.options.dealReader.connectionLinkName = f.options.leadReader.connectionLinkName.toUpperCase(); },
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.build, { code: 'INVALID_RUNTIME_CONFIGURATION' });
    assert.equal(f.requests.length, 0);
  }
  const f = fixture();
  const { crm, conversionReader } = f.build();
  await assert.rejects(crm.getDeal(leadId));
  await assert.rejects(conversionReader.readConversion(dealId));
  f.auth.deal = f.auth.lead;
  await assert.rejects(crm.getDeal(dealId));
  await assert.rejects(conversionReader.readConversion(leadId));
  assert.equal(f.requests.length, 0);
});

test('both grants must still attest the same organization on every read', async () => {
  for (const role of ['lead', 'deal']) {
    const f = fixture();
    const { crm, conversionReader } = f.build();
    await crm.getDeal(dealId);
    f.requests.length = 0;
    f.org[role].type = 'production';
    await assert.rejects(conversionReader.readConversion(leadId));
    f.org[role] = { type: 'sandbox', zgid: '707' };
    await assert.rejects(crm.getDeal(dealId));
    assert.ok(f.requests.every(([, path]) => path === '/crm/v8/org'));
  }
  const f = fixture();
  let lookups = 0;
  f.options.leadReader.authorization = async () => ++lookups === 1 ? f.auth.lead : f.auth.deal;
  await assert.rejects(f.build().crm.getDeal(dealId));
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(([, path]) => path === '/crm/v8/org'));
});

test('a stalled connection expires at the Deal deadline and cannot resume a record lookup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const pending = Promise.withResolvers();
  f.options.dealReader.authorization = () => pending.promise;
  let completed = false;
  const read = f.build().crm.getDeal(dealId).catch(error => { completed = true; return error; });
  t.mock.timers.tick(f.config.platformTimeoutMs);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(completed);
  assert.equal((await read).code, 'CRM_READBACK_INVALID');
  pending.resolve(f.auth.deal);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.requests, []);
});

test('rotation during a CRM record read withholds the result from inactive preparation', async () => {
  for (const method of ['conversion', 'deal']) for (const role of ['lead', 'deal']) {
    const f = fixture();
    const fetch = f.options.fetchImpl;
    f.options.fetchImpl = async (url, init) => {
      const response = await fetch(url, init);
      if (!url.endsWith('/org')) f.auth[role] = 'Zoho-oauthtoken rotated-' + role;
      return response;
    };
    const { crm, conversionReader } = f.build();
    await assert.rejects(method === 'deal' ? crm.getDeal(dealId) : conversionReader.readConversion(leadId));
    assert.equal(f.requests.length, 3);
  }
});

test('conversion must resolve to the approved Deal and Journey and Deal reads must be complete', async () => {
  const { records, build } = fixture();
  const { crm, conversionReader } = build();
  const lead = records.lead.data[0];
  lead.Converted_Deal.id = '7000000000099';
  await assert.rejects(conversionReader.readConversion(leadId));
  lead.Converted_Deal.id = dealId;
  lead.Intake_Submission_ID = 'other';
  await assert.rejects(conversionReader.readConversion(leadId));
  const [deal] = records.deal.data;
  for (const response of [
    { data: [{ ...deal, id: leadId }] },
    { data: [{ ...deal, Intake_Submission_ID: 'other' }] },
    { data: [{ ...deal, Modified_Time: null }] },
    { data: [deal, { ...deal, Modified_Time: '2026-10-07T10:00:00-05:00' }] },
    { data: [deal], info: { count: 1, more_records: true } },
  ]) {
    records.deal = response;
    await assert.rejects(crm.getDeal(dealId));
  }
  records.deal = { data: [deal] };
  delete deal.Billing_Subscription_ID;
  await assert.rejects(crm.getDeal(dealId));
});

test('private failures do not disclose the provider response or switch to a writer', async () => {
  const f = fixture();
  f.options.fetchImpl = async () => { throw new Error(sentinel); };
  const { crm, conversionReader } = f.build();
  for (const result of [() => crm.getDeal(dealId), () => conversionReader.readConversion(leadId)]) {
    await assert.rejects(result(), error => !error.cause && !error.message.includes(sentinel));
  }
});

test.after(() => {
  assert.deepEqual(guard.blocked, []);
  guard.restore();
});
