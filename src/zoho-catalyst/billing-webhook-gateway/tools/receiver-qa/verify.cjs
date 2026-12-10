'use strict';
// Read index.js directly from the built ZIP on stdin. Only the harness can access
// process I/O. Receiver code gets crypto and decoding, plus one captured log sink.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const { Readable } = require('node:stream');

async function verify() {
  const logs = [];
  const imports = new Set();
  const env = {};
  const module = { exports: {} };
  const context = {
    module, Buffer, TextDecoder, URL, URLSearchParams, setTimeout, clearTimeout,
    process: { env, versions: { node: process.versions.node } },
    console: { info: value => logs.push(JSON.parse(value)) },
    require(name) {
      imports.add(name);
      assert.ok(['node:util', 'node:crypto'].includes(name), 'unexpected receiver capability');
      return require(name);
    },
  };
  context.global = context;
  vm.runInNewContext(fs.readFileSync(0, 'utf8'), context);
  const eventId = 'qa-' + crypto.randomBytes(16).toString('hex');
  const key = crypto.randomBytes(32).toString('hex');
  const body = JSON.stringify({ event: 'receiver_qa', event_id: eventId });
  function sign(input) {
    return crypto.createHmac('sha256', key).update(input).digest('hex');
  }
  const results = {};
  async function check(name, status, { url = '/qa/billing-receiver', data = body,
    signature = sign(data), method = 'POST', headers = {} } = {}) {
    const req = Readable.from([Buffer.from(data)]);
    Object.assign(req, { method, url, headers: { 'content-type': 'application/json',
      'x-zc-environment': 'Development', 'x-zoho-webhook-signature': signature, ...headers } });
    const res = { setHeader() {}, end() {} };
    await module.exports(req, res);
    assert.equal(res.statusCode, status, name);
    results[name] = status;
  }
  await check('unarmed', 503);
  Object.assign(env, { BILLING_QA_EVENT_ID: eventId, BILLING_QA_KEY: key,
    BILLING_QA_START_MS: String(Date.now()) });
  await check('otherPath', 404, { url: '/unrelated' });
  await check('query', 404, { url: '/qa/billing-receiver?q=1' });
  await check('method', 404, { method: 'GET' });
  await check('wrongEnvironment', 403, { headers: { 'x-zc-environment': 'Production' } });
  await check('missingSignature', 401, { signature: '' });
  await check('changedBytes', 401, { data: body + ' ', signature: sign(body) });
  await check('wrongType', 415, { headers: { 'content-type': 'text/plain' } });
  await check('signedDifferentEvent', 422, { data: '{}' });
  await check('otherSyntheticId', 422, { data: body.replace(eventId, 'qa-' + (eventId[3] === '0' ? '1' : '0').repeat(32)) });
  await check('signedTrailingNewline', 422, { data: body + '\n' });
  await check('oversize', 400, { data: 'X'.repeat(513) });
  await check('malformedUtf8', 400, { data: Buffer.from([255]) });
  await check('bom', 400, { data: '\uFEFF' + body, signature: sign(body) });
  assert.deepEqual(logs, []);
  await check('accepted', 204);
  await check('sameInstanceDuplicate', 409);
  env.BILLING_QA_START_MS = String(Date.now() - 300001);
  await check('expired', 503);
  assert.deepEqual(logs, [{ kind: 'billing_receiver_qa', event_id: eventId,
    signature_accepted: true, node: process.versions.node }]);
  assert.deepEqual([...imports].sort(), ['node:crypto', 'node:util']);
  console.log(JSON.stringify({ scope: 'exact ZIP entry, local only', node: process.versions.node,
    results, receipt: logs[0], imports: [...imports].sort(), hosted: false }, null, 2));
}

verify().catch(error => { console.error(error.message); process.exitCode = 1; });
