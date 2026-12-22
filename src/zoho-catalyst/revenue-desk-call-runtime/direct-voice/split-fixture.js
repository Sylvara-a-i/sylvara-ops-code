'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createDirectVoice } = require('./index');
const { createLiveHost } = require('./live-host');
const { createHostClient } = require('./host-link');
const { directVisit } = require('./visit');
const { fixture } = require('./test-fixture');

function split(f = fixture(), mounted) {
  const { state } = f;
  const { policy, release, maxCallSeconds, plan } = directVisit(f.options);
  const { transport, webhookSecret, now, timeoutMs } = f.voiceOptions();
  const link = { url: 'https://authority.example.invalid/call', credential: randomBytes(32).toString('hex') };
  const base = 'https://live.example.invalid/admit';
  const settings = { enabled: true, base, project: f.options.carrier.project, policy, release,
    expiresAt: plan.route.expiresAt, maxCallSeconds, webhookSecret, link, now, timeoutMs };
  const actions = [];
  function authority(overrides) {
    const { transport, ...options } = f.voiceOptions();
    return createDirectVoice({ ...options, ...overrides }, link);
  }
  async function fetchImpl(url, options) {
    const { action, payload } = JSON.parse(options.body);
    actions.push({ action, payload });
    await state.beforeControl?.(action);
    // New server per request. Only the independently read effect rows
    // and the reviewed visit grant survive the previous process.
    const result = await (mounted?.line ?? authority()).controlHandle(new Request(url, options));
    await state.afterControl?.(action);
    if (state.lostAction === action) throw new Error('lost reply');
    Object.defineProperty(result, 'url', { value: url });
    return result;
  }
  const client = (changes = {}) => createHostClient({ ...link, release, now, timeoutMs, ...changes }, fetchImpl);
  const run = (action, payload, changes) => client(changes)(action, payload, AbortSignal.timeout(timeoutMs));
  const render = changes => createLiveHost({ ...settings, ...changes }, {},
    { offline: true, fetchImpl, transport });
  const incoming = (live, event = f.incoming(), signal) => live.handle(new Request(base + '/live', {
    method: 'POST', headers: event.headers, body: event.rawBody, signal }));
  async function carrier(step, changes) {
    const { url, headers, rawBody } = f.twilio(step, changes);
    const result = await (mounted?.line ?? authority()).handle(new Request(url, { method: 'POST', headers, body: rawBody }));
    assert.equal(result.status, ['leg', 'closed'].includes(step) ? 204 : 200);
    return result.text();
  }
  async function dial() {
    assert.match(await carrier('inbound'), /<Play>/);
    state.at += 5000;
    assert.match(await carrier('notice'), /<Gather /);
    state.at += 5000;
    const xml = await carrier('choice', { Digits: '1' });
    state.hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
    await carrier('leg', { CallStatus: 'initiated' });
    state.at += 1000;
  }
  async function screen() {
    state.at += 1000;
    assert.equal(await f.send('session.started', { session: state.snapshot }), 'ready');
    await carrier('leg', { SequenceNumber: '1' });
    const sip = JSON.parse(f.incoming().rawBody).data.sip_headers.find(h => h.name === 'Call-ID').value;
    assert.equal(await carrier('screen', { SipCallId: sip }), '<Response></Response>');
  }
  async function finishCarrier() {
    state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
    state.child = { ...state.completed, duration: '20' };
    await carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
    await carrier('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
      DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
    await carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  }
  return { f, state, actions, settings, run, render, authority, incoming, carrier, dial, screen, finishCarrier };
}

module.exports = { split };
