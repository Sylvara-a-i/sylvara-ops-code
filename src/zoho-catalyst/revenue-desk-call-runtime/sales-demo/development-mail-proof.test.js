'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestRow, verifyDevelopmentRequest, readDevelopmentRequest } = require('./development-mail-proof');
const { finalNumber } = require('./demo-fixture');

const binding = { projectId: '101', poolId: '202', expiresAt: '2026-01-01T00:00:00Z' };
const row = { ...requestRow(binding), ROWID: '301' };

test('the proof reader needs only a project-bound Development query and the original pins', async () => {
  const queries = [];
  const auditor = {
    config: { projectId: binding.projectId, environment: 'Development' },
    zcql: () => ({ executeZCQLQuery(query) { queries.push(query); return [{ DemoVoiceEffectsV1: row }]; } }),
  };
  const pins = { job: binding, requestId: row.ROWID, requestOwner: row.OWNER };
  for (const config of [{}, { ...auditor.config, projectId: '999' }, { ...auditor.config, environment: 'Production' }]) {
    await assert.rejects(readDevelopmentRequest({ ...auditor, config }, pins));
  }
  for (const drift of [{ requestId: 301 }, { requestOwner: 'unbound' }, { job: { ...binding, extra: true } }]) {
    await assert.rejects(readDevelopmentRequest(auditor, { ...pins, ...drift }));
  }
  assert.deepEqual(queries, []);
  const proof = await readDevelopmentRequest(auditor, pins);
  assert.deepEqual(queries, ["SELECT * FROM DemoVoiceEffectsV1 WHERE OPERATION_KEY = '" + row.OPERATION_KEY + "' LIMIT 2"]);
  assert.deepEqual(proof, { operationKey: row.OPERATION_KEY, request: JSON.parse(row.CONTENT) });
});

test('a historical request retains its exact synthetic report and grants no call or Mail evidence', () => {
  const report = verifyDevelopmentRequest(row, binding);
  assert.ok(Object.isFrozen(report));
  assert.deepEqual(report, JSON.parse(row.CONTENT));
  assert.equal(report.callbackNumber, finalNumber);
  assert.equal(report.confirmedAt, undefined);
  assert.equal(report.receivedAt, undefined);
  assert.equal(requestRow(binding).OPERATION_KEY, row.OPERATION_KEY);
});

test('wrong namespace, winning owner, content, identifiers and even a changed timestamp format are held', () => {
  for (const field of Object.keys(row)) {
    assert.throws(() => verifyDevelopmentRequest({ ...row, [field]: row[field] + '!' }, binding));
  }
  for (const drift of [{ ROWID: 301 }, { OWNER: requestRow(binding).OWNER },
    { CONTENT: JSON.stringify({ ...JSON.parse(row.CONTENT), confirmedAt: 999 }) }]) {
    assert.throws(() => verifyDevelopmentRequest({ ...row, ...drift }, binding));
  }
  for (const drift of [{ projectId: '102' }, { poolId: '203' }, { poolId: 202 }, { owner: row.OWNER },
    { expiresAt: '2026-01-01T00:00:00.000Z' }, { expiresAt: '2026-02-30T00:00:00Z' }]) {
    assert.throws(() => verifyDevelopmentRequest(row, { ...binding, ...drift }));
  }
});
