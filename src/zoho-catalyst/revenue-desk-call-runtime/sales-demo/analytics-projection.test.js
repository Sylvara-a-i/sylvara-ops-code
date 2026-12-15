'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { fixture, keySecret, complete, NOW, finalNumber } = require('./demo-fixture');
const { assemble, preparePlan, evidenceDigest } = require('./evidence');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { launchOperationKey } = require('../launch-catch-handoff');
const { openLedger } = require('./ledger');
const { projectDemoAnalytics } = require('./analytics-projection');
const { projectTelnyxUsage } = require('./telnyx-usage');
const { minimizeFact } = require('../../revenue-desk-analytics/functions/analytics_sync/lib/facts');
const { RECORD_TYPES } = require('../../revenue-desk-analytics/functions/analytics_sync/lib/config');

function setup(t, overrides = {}) {
  let cleanup;
  const f = fixture({ after(fn) { cleanup = fn; } }, overrides);
  const ledger = openLedger(f.database, f.config.now, (_, mapping, ended, analyzed) =>
    assemble(keySecret, mapping, ended, analyzed));
  t.after(() => { ledger.close(); cleanup(); });
  const plan = preparePlan(f.plans[0], keySecret);
  const snapshot = (edits = {}) => projectDemoAnalytics({ ledger, plan, keySecret, now: f.config.now, ...edits });
  return { ...f, ledger, plan, snapshot };
}

test('waiting, admitted and completed bridge visits stay separate from customer Analytics and invoicing', async t => {
  const f = setup(t);
  assert.throws(() => f.snapshot());
  await f.prepare();
  assert.equal(f.snapshot().callStatus, 'waiting');
  assert.equal(f.snapshot().connectedCalls, 0);
  f.bridge(await f.app.admit(f.wire()));
  assert.equal(f.snapshot().callStatus, 'admitted');
  assert.equal(f.snapshot().connectedCalls, null);
  await f.app.receive(f.ended());
  assert.equal(f.snapshot().serviceRequests, 0);
  await f.app.receive(f.analyzed());
  const result = f.snapshot();
  assert.ok(Object.isFrozen(result));
  assert.equal(result.callStatus, 'completed');
  assert.equal(result.connectedCalls, 1);
  assert.equal(result.serviceRequests, 1);
  assert.equal(result.callbackRequests, null);
  assert.equal(result.existingCustomerCalls, null);
  assert.equal(result.aiDurationMs, null);
  assert.equal(result.notificationStatus, 'accepted');
  assert.equal(result.inboxVerified, false);
  assert.equal(result.officeAcknowledged, false);
  assert.equal(result.followUpStatus, 'unverified');
  assert.equal(result.billable, false);
  assert.equal(result.customerSyncAllowed, false);
  assert.doesNotMatch(JSON.stringify(result), /555|Harbor|Plumbing|Alex|00010|Slow drain|staff|[0-9a-f]{32}/);
  assert.deepEqual(f.snapshot(), result);
  assert.equal(f.state.submitted.length, 1);
});

test('the actual customer Analytics validator refuses a complete demo snapshot for every fact type', async t => {
  const f = setup(t);
  await complete(f);
  const snapshot = f.snapshot();
  assert.equal(snapshot.connectedCalls, 1);
  assert.equal(RECORD_TYPES.length, 5);
  for (const type of RECORD_TYPES) {
    assert.throws(() => minimizeFact(type, snapshot), { code: 'FACT_PRIVACY_VIOLATION' });
  }
});

test('lost acceptance can have a receipt and later acknowledgment without claiming a callback', async t => {
  const f = setup(t, { submit(packet) { f.state.submitted.push(packet); throw new Error('reply lost'); } });
  await complete(f);
  assert.equal(f.snapshot().notificationStatus, 'uncertain');
  f.deliver();
  assert.equal((await f.post('reconcile')).status, 303);
  assert.equal(f.snapshot().inboxVerified, true);
  assert.equal(f.snapshot().officeAcknowledged, false);
  const [row] = f.rows('DemoNotifications');
  f.state.office = [{ operationKey: row.operationKey, inboxRef: row.inboxRef, at: f.state.at,
    officeRef: 'synthetic-human', status: 'office_acknowledged' }];
  assert.equal((await f.post('reconcile')).status, 303);
  assert.equal(f.snapshot().officeAcknowledged, true);
  assert.equal(f.snapshot().followUpStatus, 'unverified');
  assert.equal(f.snapshot().notificationStatus, 'uncertain');
  assert.equal(f.state.submitted.length, 1);
});

test('other visits, expired grants and conflicting or altered evidence never surface private facts', async t => {
  const f = setup(t);
  await complete(f);
  assert.throws(() => f.snapshot({ plan: preparePlan(f.plans[1], keySecret) }));
  assert.throws(() => f.snapshot({ keySecret: 'different-synthetic-untrusted-digest-material' }));
  const db = new DatabaseSync(f.database);
  try { db.prepare("UPDATE DemoRequests SET report='private malformed input'").run(); }
  finally { db.close(); }
  const held = f.snapshot();
  assert.equal(held.callStatus, 'held');
  assert.equal(held.connectedCalls, null);
  assert.equal(held.serviceRequests, null);
  assert.equal(held.inboxVerified, null);
  assert.doesNotMatch(JSON.stringify(held), /private malformed input|Alex/);
  f.state.at = f.plan.route.expiresAt;
  assert.throws(() => f.snapshot());
});

// Exercise synthetic stages in the real SQLite ledger without a provider client.
async function connected(t, edits = {}) {
  const f = setup(t);
  await f.prepare();
  const { plan, ledger } = f;
  const { route } = plan;
  const callKey = 'call_' + 'a'.repeat(64);
  const admissionKey = 'b'.repeat(64);
  const conversation = 'c'.repeat(64);
  const mapping = { provider: 'telnyx', callKey, admissionKey, authorizationId: route.authorizationId,
    journeyId: route.journeyId, operationKey: launchOperationKey(keySecret, route.binding, route.journeyId),
    carrierCallRef: 'parent-a', carrierLegRef: 'leg-a', consentReceiptRef: 'receipt-a' };
  const seal = (...parts) => keyedDigest(keySecret, 'telnyx-demo-v1', parts);
  function stage(name, value) {
    const text = JSON.stringify(value);
    ledger.voice.append(callKey, name, text, seal(callKey, name, text));
  }
  ledger.voice.bind(plan, callKey, 'synthetic-demo');
  assert.equal(f.snapshot().callStatus, 'pre_admission');
  ledger.admissions(plan).claim(mapping);
  stage('started', { conversation, admissionKey });
  stage('call.conversation.created', { conversation, id: 'created', at: NOW + 1000 });
  assert.equal(f.snapshot().callStatus, 'connected');
  stage('call.conversation.ended', { conversation, id: 'ended', at: NOW + 3500 });
  stage('call.hangup', { normal: true, id: 'hangup', at: NOW + 4000 });
  assert.equal(f.snapshot().callStatus, 'settling');
  const usage = projectTelnyxUsage({ callKey, visitKey: route.visitKey, conversationRef: conversation,
    configurationVersion: route.binding.configurationVersion, aiDurationMs: 2300, connectedWindowMs: 2500, ...edits });
  stage('usage', usage);
  const common = seal('terminal', admissionKey, conversation, 'created', 'ended', 'hangup',
    NOW + 1000, NOW + 3500, NOW + 4000, 2300);
  const report = JSON.stringify({ callerName: 'Fictional Name', callbackNumber: finalNumber, callbackConfirmed: true,
    serviceAddress: '12 Sample Road 00010', issue: 'Water heater', action: 'internal_review', fit: 'in_area',
    customerType: 'existing', requestedAction: 'callback', urgency: 'routine' });
  function observe(kind, facts) {
    ledger.observe(plan, mapping, { kind, facts, common, digest: evidenceDigest(keySecret, { kind, facts, common }) });
  }
  observe('call_ended', null);
  observe('call_analyzed', report);
  return f;
}

test('verified Telnyx duration stays separate from the connected window and receipt delay', async t => {
  const f = await connected(t);
  const { ledger, plan } = f;
  const row = ledger.current(plan);
  const token = ledger.claim(plan, row, 'synthetic-message');
  assert.equal(f.snapshot().notificationStatus, 'pending');
  ledger.settle(row.operationKey, token, 'accepted-proof', null);
  f.state.at += 500;
  ledger.reconcile(plan, ledger.current(plan), 'inbox-proof', f.state.at);
  assert.deepEqual(f.snapshot(), { scope: 'offline_synthetic_v04', visitCount: 1,
    callStatus: 'completed', connectedCalls: 1, serviceRequests: 1, urgentRequests: 0, callbackRequests: 1,
    wrongFitCalls: 0, existingCustomerCalls: 1, notificationStatus: 'accepted', inboxVerified: true,
    officeAcknowledged: false, followUpStatus: 'unverified', aiDurationMs: 2300, hangupToInboxMs: 3500,
    billable: false, customerSyncAllowed: false });
  assert.equal(f.state.submitted.length, 0);
});

test('signed usage from another visit or conflicting duration cannot count as this request', async t => {
  for (const patch of [{ visitKey: 'f'.repeat(64) }, { aiDurationMs: 2200 }]) {
    const f = await connected(t, patch);
    assert.equal(f.snapshot().callStatus, 'held');
    assert.equal(f.snapshot().aiDurationMs, null);
  }
});
