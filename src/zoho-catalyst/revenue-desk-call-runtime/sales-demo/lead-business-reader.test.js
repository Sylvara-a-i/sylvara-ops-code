'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { createLeadVisit } = require('./lead-visit');
const { createLeadBusinessReader } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/crm-client');

const hash = text => createHash('sha256').update(text).digest('hex');
const target = { module: 'Leads', leadId: '1010101010', orgHash: hash('111222333') };
const modifiedTime = '2026-03-09T00:00:00+00:00';
const actor = { projectId: '101', operator: hash('operator'), browser: hash('browser'),
  revision: hash('previous'), stillCurrent: () => true };
const conflict = { name: 'CrmClientError', status: 409, publicCode: 'context_conflict' };

// Use both real clients. Only the provider responses and private claim storage
// are synthetic. There is deliberately no Form 1 issuer or CRM writer here.
function fixture(t) {
  const state = { at: Date.parse(modifiedTime) + 60000, expireDuringAudit: false };
  const now = () => state.at;
  const pin = { target, modifiedTime, issuedAt: now() - 1000, expiresAt: now() + 300000,
    synthetic: true, unconverted: true, schemaVerified: true, automationContained: true,
    serviceChoices: ['Drain Cleaning', 'Water Heaters'] };
  const row = { id: target.leadId, Modified_Time: modifiedTime, Converted__s: false,
    Entry_Offer: null, Free_Test_Contact_Consent: false, Intake_Submission_ID: null,
    Company: 'Sample North', Primary_Service_Area: '00010', Normal_Business_Hours: null,
    Services_Handled: ['Drain Cleaning'], Email: 'unrequested@example.invalid' };
  const auditChanges = {};
  const claims = new Map();
  const reads = [];
  const forbidden = [];
  t.after(() => assert.deepEqual(forbidden, []));
  function refuse(effect) {
    forbidden.push(effect);
    throw new Error('Unexpected external effect');
  }
  const crmApiBaseUrl = 'https://sandbox.zohoapis.com/crm/v8';
  function reader(role) {
    return createLeadBusinessReader({ deploymentEnvironment: 'development', crmApiBaseUrl,
      crmOrganizationHash: target.orgHash, outboundTimeoutMs: 1000, outboundMaxBytes: 32768 }, {
      readAuthorizationProvider: async () => 'Zoho-oauthtoken ' + hash(role),
      async fetchImpl(url, options) {
        if (options.method !== 'GET' || options.redirect !== 'error') refuse('unsafe request');
        if (url === crmApiBaseUrl + '/org') {
          reads.push(role + ':org');
          return Response.json({ org: [{ type: 'sandbox', zgid: '111222333' }] });
        }
        if (!url.startsWith(crmApiBaseUrl + '/Leads/' + target.leadId + '?fields=') ||
          url.includes('Email')) refuse('unexpected CRM read');
        reads.push(role + ':lead');
        if (role === 'audit' && state.expireDuringAudit) state.at = pin.expiresAt;
        return Response.json({ data: [role === 'audit' ? { ...row, ...auditChanges } : row] });
      },
    }, pin, now);
  }
  // Give the launch a longer life to exercise the reader's independent expiry.
  const launch = { ...target, projectId: actor.projectId, operator: actor.operator, browser: actor.browser,
    environment: 'Development', crmEnvironment: 'sandbox', predecessor: actor.revision, launchKey: hash('one'),
    issuedAt: pin.issuedAt, expiresAt: pin.expiresAt + 60000, synthetic: true, schemaVerified: true,
    automationContained: true, serviceChoices: pin.serviceChoices };
  function open() {
    return createLeadVisit({ enabled: true, keySecret: hash('synthetic'), now, launch, authorize: () => true,
      accessPage: 'https://fixture.development.catalystserverless.com/start/' + 'x'.repeat(32),
      read: reader('read'), audit: reader('audit'), update: () => refuse('update'),
      issueOrResume: () => refuse('issue'), receipt: key => claims.get(key) ?? null,
      reserve(item) {
        if (claims.has(item.key)) return 'duplicate';
        claims.set(item.key, item);
        return 'inserted';
      } });
  }
  return { open, state, row, auditChanges, claims, reads };
}

test('an unchanged sandbox Lead confirms and resumes from independently read data after restart', async t => {
  const { open, claims, reads, row } = fixture(t);
  const api = open();
  const review = await api.review(actor);
  assert.deepEqual(review.leadReview, { companyName: 'Sample North', primaryServiceArea: '00010',
    hours: '', services: 'Drain Cleaning' });
  const prepared = await api.confirm(actor, review.proof, review.leadReview);
  assert.deepEqual(prepared.leadDefaults, { companyName: 'Sample North', serviceArea: '00010',
    hours: '', services: 'Drains', preset: 'drain' });
  assert.deepEqual(await open().resume(actor), prepared);
  assert.deepEqual(reads, ['read:org', 'read:lead', 'read:org', 'read:lead', 'audit:org', 'audit:lead',
    'read:org', 'read:lead', 'audit:org', 'audit:lead']);
  for (const privateValue of [target.leadId, target.orgHash, row.Email, modifiedTime]) {
    assert.equal(JSON.stringify([review, prepared, ...claims.values()]).includes(privateValue), false);
  }
  await assert.rejects(open().confirm(actor, review.proof, review.leadReview), { message: '409' });
  assert.equal(claims.size, 2);
});

test('a converted Lead or conflicting conversion evidence blocks confirmed visit recovery', async t => {
  const { open, row, auditChanges, claims } = fixture(t);
  const api = open();
  const review = await api.review(actor);
  await api.confirm(actor, review.proof, review.leadReview);
  auditChanges.$converted = true;
  await assert.rejects(open().resume(actor), conflict);
  delete auditChanges.$converted;
  row.Converted__s = true;
  await assert.rejects(open().resume(actor), conflict);
  assert.equal(claims.size, 2);
});

test('a newer CRM revision invalidates review before any confirmation claim', async t => {
  const { open, row, claims } = fixture(t);
  const api = open();
  const review = await api.review(actor);
  row.Modified_Time = '2026-03-09T00:00:01+00:00';
  await assert.rejects(api.confirm(actor, review.proof, review.leadReview), conflict);
  assert.equal(claims.size, 0);
});

test('independent disagreement at the same timestamp holds the attempt across restarts', async t => {
  const { open, auditChanges, claims } = fixture(t);
  const api = open();
  const review = await api.review(actor);
  auditChanges.Company = 'Sample South';
  await assert.rejects(api.confirm(actor, review.proof, review.leadReview), { message: '409' });
  delete auditChanges.Company;
  await assert.rejects(open().resume(actor), { message: '409' });
  await assert.rejects(open().confirm(actor, review.proof, review.leadReview), { message: '409' });
  assert.equal(claims.size, 1);
});

test('reader approval expiring during audit blocks confirmation even with a current launch', async t => {
  const { open, state, claims, reads } = fixture(t);
  const api = open();
  const review = await api.review(actor);
  state.expireDuringAudit = true;
  await assert.rejects(api.confirm(actor, review.proof, review.leadReview), conflict);
  assert.equal(reads.at(-1), 'audit:lead');
  assert.equal(claims.size, 1);
});
