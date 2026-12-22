'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { terminalFixture } = require('../sales-demo/terminal-fixture');
const { readReservedJob } = require('./settlement-reader');

const unavailable = { message: 'Development request service unconfirmed.' };

function fixture() {
  const { record, scheduler, binding: job } = terminalFixture();
  scheduler.target_details.target_name = 'demo_direct_settle';
  const state = { at: job.opensAt + 200, ok: true, calls: 0, resolved: 0 };
  const stop = new AbortController();
  const selection = Object.freeze({ projectId: job.projectId, operator: 'a'.repeat(64),
    revision: 'b'.repeat(64), visitKey: 'c'.repeat(64) });
  const execution = { jobId: record.job_id, organizationId: '91', release: 'd'.repeat(64),
    projectId: job.projectId, expiresAt: state.at + 1000 };
  const credential = randomBytes(24).toString('hex');
  const access = Object.freeze({ organizationId: execution.organizationId, async getAccessToken(signal) {
    signal.throwIfAborted();
    return state.onCredential ? state.onCredential() : credential;
  }, async resolveExecution(target, signal) {
    state.resolved++;
    assert.deepEqual(target, selection);
    signal.throwIfAborted();
    state.onResolve?.();
    return [execution];
  } });
  const options = { selection, job, access, release: execution.release, external: stop.signal, now: () => state.at,
    reserved: id => id === '77', current: () => assert.ok(state.ok) };
  const read = () => readReservedJob(options, async (url, init) => {
    state.calls++;
    state.onGet?.();
    const raw = state.raw ?? JSON.stringify({ status: 'success', data: record });
    const response = new Response(raw, { headers: { 'content-type': 'application/json; charset=UTF-8', ...state.headers } });
    state.sent = { url, init, body: response.body };
    return { url, status: 200, redirected: false, body: response.body, headers: response.headers, ...state.change };
  });
  return { state, read, execution, credential, record, scheduler, stop, options };
}

test('one fixed Development scheduler GET returns only its verified executing ID', async () => {
  const { state, read, credential, record } = fixture();
  record.created_by = { email_id: 'excluded@example.invalid' };
  assert.equal(await read(), '77');
  assert.equal(state.calls, 1);
  const { url, init } = state.sent;
  assert.equal(url, 'https://api.catalyst.zoho.com/baas/v1/project/11/job_scheduling/job/77');
  assert.equal(init.method, 'GET');
  assert.equal(init.body, undefined);
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.headers.Environment, 'Development');
  assert.equal(init.headers['CATALYST-ORG'], '91');
  assert.ok(init.headers.Authorization === 'Zoho-oauthtoken ' + credential);
  assert.equal(init.headers['Accept-Encoding'], 'identity');
  assert.equal(init.signal.aborted, false);
});

test('a delayed credential cannot outlive the request or spend a lookup on a different execution', async () => {
  for (const change of [
    f => f.stop.abort(),
    f => { f.execution.jobId = '78'; },
    f => { f.state.ok = false; },
    f => { f.state.at = f.execution.expiresAt; },
    f => { f.state.at--; },
    f => { f.state.at = f.options.job.expiresAt; f.execution.expiresAt = f.state.at + 1; },
    () => { throw Error('private authorization detail'); },
  ]) {
    const f = fixture();
    f.state.onResolve = () => change(f);
    await assert.rejects(f.read(), unavailable);
    assert.equal(f.state.resolved, 1);
    assert.equal(f.state.calls, 0);
  }
  const f = fixture();
  f.stop.abort();
  await assert.rejects(f.read(), unavailable);
  assert.equal(f.state.resolved, 0);
});

test('a reservation must match synchronously before resolving a separate read credential', async () => {
  const noClaim = fixture();
  let opened = false;
  noClaim.options.reserved = async () => false;
  noClaim.state.onCredential = () => { opened = true; };
  await assert.rejects(noClaim.read(), unavailable);
  assert.equal(opened, false);
  for (const change of [
    f => f.credential + '\r\n',
    f => { f.stop.abort(); return f.credential; },
    f => { f.state.at = f.execution.expiresAt; return f.credential; },
    () => { throw Error('private credential detail'); },
  ]) {
    const f = fixture();
    f.state.onCredential = () => change(f);
    await assert.rejects(f.read(), unavailable);
    assert.equal(f.state.calls, 0);
  }
});

test('the scheduler lookup rejects late or unverifiable replies without fallback, retries or raw errors', async () => {
  for (const change of [
    f => { f.state.raw = '{"status":"failure","status":"success","data":' + JSON.stringify(f.record) + '}'; },
    f => { f.state.raw = '{"status":"success","data":' + JSON.stringify(f.record) + ',"more":true}'; },
    f => { f.state.raw = JSON.stringify({ status: 'failure', data: f.record }); },
    f => { f.record.extra = 'x'.repeat(33000); },
    f => { f.state.headers = { 'Content-Encoding': 'gzip' }; },
    f => { f.state.headers = { 'Content-Length': '2' }; },
    f => { f.state.headers = { Age: '3' }; },
    f => { f.state.headers = { 'Content-Type': 'text/html' }; },
    f => { f.state.change = { redirected: true }; },
    f => { f.state.change = { url: 'https://example.invalid/' }; },
    ...[401, 404, 429, 502].map(status => f => { f.state.change = { status }; }),
    f => { f.record.job_status = 'SUCCESS'; },
    f => { f.record.retried_count = 1; },
    f => { f.record.job_id = f.record.parent_job_id = '78'; },
    f => { f.scheduler.target_details.target_name = 'demo_terminal_check'; },
    f => { f.scheduler.jobpool_details.project_details.environment = 'Production'; },
    f => { f.state.at = f.execution.expiresAt; },
    f => { f.state.ok = false; },
    f => { f.state.at--; },
    f => f.stop.abort(),
    () => { throw Error('private transport detail'); },
  ]) {
    const f = fixture();
    f.state.onGet = () => change(f);
    await assert.rejects(f.read(), unavailable);
    assert.equal(f.state.calls, 1);
    if (f.state.sent) assert.equal(f.state.sent.body.locked, false);
  }
});
