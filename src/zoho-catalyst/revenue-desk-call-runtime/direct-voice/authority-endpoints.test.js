'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { hash } = require('../sales-demo/visit-journal');
const { createAuthorityEndpoints, createDemoLine } = require('./index');
const { createLiveLine } = require('./live-host');
const { post, relay, operatorClient } = require('./authority-fixture');
const { split } = require('./split-fixture');
const { fixture, pendingAssignment, sharedJournal, NOW, disputed } = require('./test-fixture');
const { hangup } = require('./twilio');
const { signingMaterial } = require('./wire-fixture');

const signal = () => AbortSignal.timeout(4000);
const operatorUrl = 'https://authority.example.invalid/operator';

function setup({ control, operator = operatorUrl, legacy = false } = {}) {
  const material = signingMaterial();
  const mounted = {};
  const writers = new Map();
  const initial = fixture('a', undefined, { material, prepared: false });
  const rows = [initial.start];
  function prepare(f) {
    f.options.reader.zcql = sharedJournal(rows);
    f.state.afterWrite = () => rows.push({ ...f.state.assigned, ROWID: String(rows.length + 1) });
    const worker = split(f, mounted);
    if (control) worker.settings.link.url = control;
    const pending = pendingAssignment(f);
    writers.set(pending.options.writer, pending.offline);
    const entry = { assignment: pending.options, voice: worker.authority() };
    const credential = randomBytes(32).toString('hex');
    const { release, now, timeoutMs } = worker.settings;
    if (!legacy) entry.operatorLink = { url: operator, credential, timeoutMs };
    const selector = Object.freeze({ ...entry.assignment.selector });
    const target = Object.freeze({ selector, credential, release, url: operator });
    const client = (listener = endpoints.operator) => operatorClient(listener, target, now, timeoutMs);
    return { ...worker, entry, pending, link: listener => client(listener).assign(selector, signal()),
      stop: () => client().stop(selector, signal()) };
  }
  const first = prepare(initial);
  const line = createDemoLine({ enabled: true, initial: first.entry }, { offline: true,
    insertAssignment: (target, ...args) => writers.get(target.app).insertAssignment(target, ...args) });
  if (legacy) return { line };
  const endpoints = createAuthorityEndpoints({ enabled: true, line });
  mounted.line = { handle: relay(endpoints.carrier), controlHandle: relay(endpoints.control) };
  function next() {
    const close = { ROWID: '3', EVENT_KIND: 'visit', OPERATION_KEY: initial.start.REVISION_KEY,
      CONTENT: JSON.stringify({ operator: initial.scope.operator, at: NOW + 32005, visit: null }) };
    close.REVISION_KEY = hash(JSON.stringify(['visit', close.OPERATION_KEY, close.CONTENT]));
    const second = fixture('b', initial.db, { material, prepared: false, laterVisit: 40000, previous: close.REVISION_KEY });
    rows.push(close, second.start);
    return prepare(second);
  }
  return { line, endpoints, first, next };
}

test('only a genuine split line with private operator settings can expose three fixed listeners', async () => {
  assert.equal(createAuthorityEndpoints(), undefined);
  assert.equal(createAuthorityEndpoints({ enabled: 'true' }), undefined);
  const { line, endpoints, first } = setup();
  assert.ok(Object.isFrozen(endpoints));
  assert.deepEqual(Object.keys(endpoints).sort(), ['carrier', 'control', 'operator']);
  for (const candidate of [undefined, { ...line }, line.owner, first.entry.voice, setup({ legacy: true }).line]) {
    assert.throws(() => createAuthorityEndpoints({ enabled: true, line: candidate }));
  }
  assert.throws(() => createAuthorityEndpoints({ enabled: true, line, origin: 'https://other.invalid' }));
  const base = first.f.options.source.route.inboundWebhookUrl;
  for (const settings of [{ control: base }, { operator: base + '/live' }, { control: base + '/nested/role' },
    { control: operatorUrl + '/control' }, { operator: first.settings.link.url + '/visit' },
    { operator: 'https://authority.example.invalid:9443/visit' }]) {
    assert.throws(() => setup(settings));
  }
  assert.ok(setup({ operator: 'https://another.example.invalid/admit' }).endpoints);
  // The listener factory must not re-read mutable provisioning inputs.
  first.entry.operatorLink.url = base;
  first.entry.operatorLink.timeoutMs = 0;
  const reopened = createAuthorityEndpoints({ enabled: true, line });
  assert.equal(await first.link(reopened.operator), 'prepared');
});

test('private role swaps fail, signed fields survive ingress and a late body cannot repair an early digit', async () => {
  const { first, endpoints } = setup();
  const { f, state } = first;
  for (const listener of [endpoints.control, endpoints.carrier]) assert.equal(await first.link(listener), 'held');
  assert.equal(first.pending.inserts.length, 0);
  const packet = f.twilio('inbound', { Extra: 'A + B & C' });
  for (const listener of [endpoints.control, endpoints.operator]) assert.equal((await post(listener, packet)).status, 403);
  assert.equal(await first.link(), 'prepared');
  assert.equal((await post(endpoints.carrier, { ...packet, url: packet.url + '/live' })).status, 404);
  assert.match(await (await post(endpoints.carrier, packet)).text(), /<Play>/);
  state.at += 5000;
  assert.match(await first.carrier('notice'), /<Gather /);
  state.at += 4999;
  const result = await post(endpoints.carrier, f.twilio('choice', { Digits: '1' }), () => { state.at++; });
  assert.equal(await result.text(), hangup);
  assert.equal(f.count('admission'), 0);
});

test('the same three Node listeners follow the approved release and contain only its active call', async () => {
  const { line, first, next } = setup();
  const { state, f } = first;
  const initial = first.render();
  const live = createLiveLine({ enabled: true, initial });
  assert.equal(await first.link(), 'prepared');
  await first.dial();
  await first.incoming(live);
  await first.screen();
  state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at = NOW + 22000;
  assert.equal(await f.tool(2, true), 'received');
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  state.child = { ...state.completed, duration: '20' };
  await first.carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  await first.carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await first.authority().settle(), 'stored');
  const second = next();
  assert.equal(await first.stop(), 'restoration_pending');
  assert.equal(await second.link(), 'held');
  assert.equal(await line.advance(first.entry.voice, second.entry, signal()), 'selected');
  assert.equal(await second.link(), 'prepared');
  assert.equal(await live.advance(initial, second.render(), signal()), 'selected');
  await second.dial();
  await second.incoming(live);
  await second.screen();
  assert.equal(await first.run('stop', first.actions.find(row => row.action === 'attach').payload), 'held');
  assert.equal(await first.stop(), 'stop_unconfirmed');
  assert.equal(second.state.end.length, 0);
  assert.equal(await second.stop(), 'restoration_pending');
  assert.equal(second.state.end.length, 1);
  assert.equal(state.end.length, 0);
});
