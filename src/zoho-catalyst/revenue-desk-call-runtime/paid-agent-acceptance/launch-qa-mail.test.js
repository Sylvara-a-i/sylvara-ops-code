'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const test = require('node:test');
const { createLaunchQaMailRuntime, createLaunchQaZohoMailRuntime } = require('../launch-qa-mail');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { openLaunchStore } = require('./helpers/launch-store.cjs');

const keySecret = 'synthetic-launch-mail-only-credential-for-tests';
const mailFrom = 'sender@example.invalid';
const qaMailbox = 'office@example.invalid';
const binding = { environment: 'development', profile: 'launch_v1', companyId: 'fixture',
  agentId: 'fixture-agent', configurationVersion: 'fixture-v0' };
binding.destinationId = 'qa_' + keyedDigest(keySecret, 'launch-qa-mail-destination/1',
  [binding.environment, binding.profile, binding.companyId, binding.agentId,
    binding.configurationVersion, mailFrom, qaMailbox]);
const input = { logicalRequestId: 'case-one', binding, action: 'capture_and_handoff',
  intake: { issue: 'Synthetic issue', serviceAddress: '1 Example Lane', callbackNumber: '+12025550107' } };

function setup(t, reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-mail-'));
  const db = openLaunchStore(path.join(dir, 'claims.sqlite'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const config = { projectId: '123', jobIdentity: { projectId: '123', environment: 'Development', dataCenter: 'US' },
    accessToken: 'synthetic-secret-value', mailFrom, qaMailbox, binding, keySecret, store: db.store,
    resolveEligibility: async r => ({ status: 'eligible_normal_intake', ruleVersion: 'fixture',
      operationKey: r.operationKey, binding: r.binding, payloadDigest: r.payloadDigest,
      confirmedCallbackNumber: r.intake.callbackNumber }) };
  const calls = [];
  // Replace the socket boundary. The real sender builds the path, headers and
  // multipart bytes, and the real Launch processor owns claims across replays.
  t.mock.method(https, 'request', (options, callback) => {
    const req = new Writable({ autoDestroy: false, write(bytes, _, done) {
      calls.push({ options, bytes: Buffer.from(bytes) });
      done();
    } });
    req.on('finish', async () => {
      try {
        const { options, bytes } = calls.at(-1);
        const contentType = options.headers['Content-Type'];
        const json = contentType === 'application/json';
        const fields = json ? JSON.parse(bytes.toString('utf8')) : Object.fromEntries(
          await new Response(bytes, { headers: { 'content-type': contentType } }).formData());
        const data = json ? { fromAddress: fields.fromAddress, toAddress: fields.toAddress,
          subject: fields.subject, content: fields.content, messageId: '1234567890123456789' }
          : { ...fields, html_mode: false, to_email: [fields.to_email], project_details: { id: 123 }, isAsync: false };
        const result = reply(data, fields);
        if (!result) { req.destroy(new Error('synthetic lost response')); return; }
        const res = Readable.from([Buffer.from(JSON.stringify(result.body))]);
        res.statusCode = result.status;
        res.headers = { 'content-type': 'application/json', location: 'https://example.invalid/redirect' };
        callback(res);
      } catch (err) { req.destroy(err); }
    });
    return req;
  });
  return { config, calls, db };
}

test('Launch QA mail accepts one exact provider echo and reads office acknowledgment separately', async t => {
  let fields;
  const { config, calls, db } = setup(t, (data, form) => {
    fields = form;
    return { status: 200, body: { status: 'success', data } };
  });
  const runtime = createLaunchQaMailRuntime(config);
  const sent = await runtime.process(input);
  assert.equal(sent.handoffStatus, 'sent');
  assert.equal(sent.officeAcknowledged, false);
  const [row] = db.rows();
  const recorded = JSON.parse(row.ACCEPTANCE_JSON);
  assert.equal(recorded.operationKey, sent.operationKey);
  assert.match(recorded.receiptRef, /^mail_[0-9a-f]{64}$/);
  const replay = await createLaunchQaMailRuntime({ ...config,
    readOfficeAcknowledgment: async () => ({ ...recorded, status: 'office_acknowledged' }) }).process(input);
  assert.equal(replay.handoffStatus, 'acknowledged');
  assert.equal(calls.length, 1);
  const { options } = calls[0];
  assert.equal(options.hostname, 'api.catalyst.zoho.com');
  assert.equal(options.path, '/baas/v1/project/123/email/send');
  assert.equal(options.method, 'POST');
  assert.equal(options.agent, false);
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.Environment, 'Development');
  assert.deepEqual(fields, { from_email: mailFrom, to_email: qaMailbox,
    subject: 'Launch internal QA handoff ' + sent.operationKey, html_mode: 'false',
    content: 'Issue: Synthetic issue\nService address: 1 Example Lane\nConfirmed callback: +12025550107' });
});

for (const [name, reply] of [
  ['lost response', () => null],
  ['redirect', data => ({ status: 307, body: { status: 'success', data } })],
  ...Object.entries({ cc: [qaMailbox], bcc: [qaMailbox], reply_to: [mailFrom],
    to_email: [qaMailbox, mailFrom], subject: 'another handoff', content: 'different facts',
    project_details: { id: 999 } }).map(([key, value]) => [key, data =>
    ({ status: 200, body: { status: 'success', data: { ...data, [key]: value } } })]),
]) {
  test('Launch QA mail reconciles without resubmission after ' + name, async t => {
    const { config, calls, db } = setup(t, reply);
    for (let i = 0; i < 2; i++) {
      const result = await createLaunchQaMailRuntime(config).process(input);
      assert.equal(result.outcome, 'handoff_uncertain');
      assert.equal(result.officeAcknowledged, false);
    }
    assert.equal(db.rows().length, 1);
    assert.equal(db.rows()[0].STATUS, 'Ambiguous');
    assert.equal(calls.length, 1);
  });
}

test('Launch QA mail rejects configuration drift and caller-supplied routing before submission', async t => {
  const { config, calls, db } = setup(t, () => null);
  for (const change of [{ qaMailbox: mailFrom }, { projectId: '999' },
    { jobIdentity: { ...config.jobIdentity, environment: 'Production' } },
    { jobIdentity: { ...config.jobIdentity, dataCenter: 'EU' } }]) {
    assert.throws(() => createLaunchQaMailRuntime({ ...config, ...change }));
  }
  const runtime = createLaunchQaMailRuntime(config);
  for (const key of ['to_email', 'cc', 'bcc', 'reply_to']) {
    assert.equal((await runtime.process({ ...input, [key]: mailFrom })).outcome, 'input_hold');
  }
  assert.equal(calls.length, 0);
  assert.equal(db.rows().length, 0);
});

const mailAccount = { id: '456', address: mailFrom, dataCenter: 'US' };
const acceptedMail = data => ({ status: 200, body: { status: { code: 200, description: 'success' }, data } });

test('Zoho Mail submits only the pinned plain-text envelope and reconciles an independent acknowledgment', async t => {
  const { config, calls, db } = setup(t, acceptedMail);
  const options = { ...config, mailAccount };
  const result = await createLaunchQaZohoMailRuntime(options).process(input);
  assert.equal(result.handoffStatus, 'sent');
  assert.equal(result.officeAcknowledged, false);
  const [call] = calls;
  assert.equal(call.options.hostname, 'mail.zoho.com');
  assert.equal(call.options.path, '/api/accounts/456/messages');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.agent, false);
  assert.ok(call.options.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(call.bytes), { fromAddress: mailFrom, toAddress: qaMailbox,
    subject: 'Launch internal QA handoff ' + result.operationKey, mailFormat: 'plaintext',
    content: 'Issue: Synthetic issue\nService address: 1 Example Lane\nConfirmed callback: +12025550107' });
  const recorded = JSON.parse(db.rows()[0].ACCEPTANCE_JSON);
  assert.equal(recorded.receiptRef, 'mail_' + keyedDigest(keySecret, 'launch-qa-zoho-mail-acceptance/1',
    [config.projectId, result.operationKey, binding.destinationId, recorded.payloadDigest,
      mailAccount.id, '1234567890123456789']));
  const replay = await createLaunchQaZohoMailRuntime({ ...options,
    readOfficeAcknowledgment: async () => ({ ...recorded, status: 'office_acknowledged' }) }).process(input);
  assert.equal(replay.handoffStatus, 'acknowledged');
  assert.equal(calls.length, 1);
});

for (const [name, reply] of [
  ['lost response', () => null],
  ['redirect', data => ({ ...acceptedMail(data), status: 307 })],
  ['provider rejection', data => ({ status: 200, body: { status: { code: 500 }, data } })],
  ...Object.entries({ messageId: '', toAddress: qaMailbox + ',' + mailFrom, fromAddress: qaMailbox,
    subject: 'other handoff', content: 'other intake', ccAddress: mailFrom, bccAddress: qaMailbox,
    replyToAddress: qaMailbox }).map(([key, value]) => [key, data => acceptedMail({ ...data, [key]: value })]),
]) {
  test('Zoho Mail holds an uncertain submission without replay after ' + name, async t => {
    const { config, calls, db } = setup(t, reply);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await createLaunchQaZohoMailRuntime({ ...config, mailAccount }).process(input);
      assert.equal(result.outcome, 'handoff_uncertain');
      assert.equal(result.officeAcknowledged, false);
    }
    assert.equal(db.rows().length, 1);
    assert.equal(calls.length, 1);
  });
}

test('Zoho Mail refuses account drift and recipient injection before a claim or POST', async t => {
  const { config, calls, db } = setup(t, acceptedMail);
  for (const change of [{ mailAccount: undefined }, { mailAccount: { ...mailAccount, id: '1/messages' } },
    { mailAccount: { ...mailAccount, address: qaMailbox } }, { mailAccount: { ...mailAccount, dataCenter: 'EU' } },
    { qaMailbox: mailFrom }, { jobIdentity: { ...config.jobIdentity, environment: 'Production' } }]) {
    assert.throws(() => createLaunchQaZohoMailRuntime({ ...config, mailAccount, ...change }));
  }
  const runtime = createLaunchQaZohoMailRuntime({ ...config, mailAccount });
  for (const key of ['fromAddress', 'toAddress', 'ccAddress', 'bccAddress', 'replyToAddress', 'mailAccount']) {
    assert.equal((await runtime.process({ ...input, [key]: mailFrom })).outcome, 'input_hold');
    assert.equal((await runtime.process({ ...input, intake: { ...input.intake, [key]: mailFrom } })).outcome, 'input_hold');
  }
  assert.equal(calls.length, 0);
  assert.equal(db.rows().length, 0);
});
