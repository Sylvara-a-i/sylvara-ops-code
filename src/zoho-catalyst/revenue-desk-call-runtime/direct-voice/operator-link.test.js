'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const test = require('node:test');
const { createHostClient, createHostReceiver } = require('./host-link');
const { createOperatorClient, createOperatorReceiver, isOperatorClient } = require('./operator-link');
const { createVisitOwner } = require('./index');
const { unassignedVisit, parent } = require('./test-fixture');

const hex = () => randomBytes(32).toString('hex');
const signal = () => new AbortController().signal;
const visit = () => Object.freeze({ projectId: '101', operator: hex(), revision: hex() });
const delivered = (url, response) => Object.defineProperty(response, 'url', { value: url });

function channel(selector = visit(), owner) {
  const url = 'https://authority.example.invalid/operator';
  const route = Object.freeze({ selector, url, release: hex(), credential: hex() });
  const now = () => 1800000000000;
  const settings = { url, release: route.release, credential: route.credential, now, timeoutMs: 1500 };
  const calls = [];
  const handle = createOperatorReceiver(settings, selector, owner ?? {
    assign: () => { calls.push('assign'); return 'prepared'; },
    stop: () => { calls.push('stop'); return 'restoration_pending'; },
  });
  const resolutions = [];
  const packets = [];
  const options = { enabled: true, now, timeoutMs: settings.timeoutMs, resolve(...args) {
    resolutions.push([args.length, args[0], Object.isFrozen(args[0]), args[1] instanceof AbortSignal]);
    return route;
  } };
  async function relay(target, init) {
    const { action, payload } = JSON.parse(init.body);
    packets.push({ action, payload });
    return delivered(target, await handle(new Request(target, init)));
  }
  const client = (changes = {}, fetchImpl = relay) => createOperatorClient({ ...options, ...changes },
    { offline: true, fetchImpl });
  return { client, settings, selector, options, route, calls, handle, resolutions, packets, relay };
}

test('the branded operator links exactly one visit and stops its original call after the tablet closes', async () => {
  const { options, offline, f, state, inserts } = unassignedVisit();
  const voice = f.voice();
  const owner = createVisitOwner({ enabled: true, visits: [{ assignment: options, voice }] }, offline);
  const { client, selector, packets, resolutions } = channel(Object.freeze({ ...options.selector }), owner);
  const remote = client();
  assert.deepEqual(Object.keys(remote).sort(), ['assign', 'inspect', 'stop']);
  assert.ok(Object.isFrozen(remote) && isOperatorClient(remote));
  for (const value of [owner, { ...remote }, new Proxy(remote, {}), null]) assert.equal(isOperatorClient(value), false);
  state.approval = false;
  assert.equal(await remote.assign(selector, signal()), 'held');
  state.approval = true;
  assert.equal(await remote.assign(selector, signal()), 'prepared');
  assert.equal(await client().assign(selector, signal()), 'verified');
  assert.equal(inserts.length, 1);
  await f.connect(voice);
  state.active = false;
  state.head = hex();
  state.approval = false;
  assert.equal(await remote.stop(selector, signal()), 'restoration_pending');
  assert.deepEqual(state.end, [parent]);
  assert.equal(state.messages.length, 0);
  assert.deepEqual(resolutions, Array(4).fill([2, selector, true, true]));
  assert.deepEqual(packets, ['assignVisit', 'assignVisit', 'assignVisit', 'stopVisit']
    .map(action => ({ action, payload: selector })));
});

test('only the exact frozen route for this selector can dispatch, and offline injection is private', async () => {
  const { client, options, selector, resolutions, route, packets } = channel();
  assert.equal(createOperatorClient(), undefined);
  assert.equal(createOperatorClient({ enabled: 'true' }), undefined);
  for (const change of [{ timeoutMs: 0 }, { timeoutMs: 5001 }, { resolve: null }, { url: route.url }]) {
    assert.throws(() => client(change));
  }
  assert.throws(() => createOperatorClient(options, { offline: false, fetchImpl: assert.fail }));
  const remote = client();
  for (const args of [[selector], [selector, signal(), {}], [selector, AbortSignal.abort()],
    [{ ...selector, release: hex() }, signal()], [{ ...selector, projectId: 101 }, signal()],
    [{ ...selector, revision: 'stale' }, signal()], [new Proxy(selector, {}), signal()]]) {
    assert.equal(await remote.assign(...args), 'held');
    assert.equal(await remote.stop(...args), 'stop_unconfirmed');
  }
  assert.equal(resolutions.length, 0);
  const changes = [{ selector: visit() }, { selector: { ...selector } }, { url: 'https://example.test/other' },
    { credential: route.release }, { url: route.url + '?visit=other' }, { action: 'stopVisit' }];
  for (const target of [null, { ...route }, ...changes.map(change => Object.freeze({ ...route, ...change }))]) {
    const wrong = client({ resolve: () => target });
    assert.equal(await wrong.assign(selector, signal()), 'held');
    assert.equal(await wrong.stop(selector, signal()), 'stop_unconfirmed');
  }
  assert.equal(packets.length, 0);
});

test('Live and operator receivers reject the other role even with a correctly addressed envelope', async () => {
  const { settings, handle, calls, selector, client } = channel();
  const live = createHostReceiver(settings, () => { calls.push('live'); return 'ok'; });
  const request = (action, payload = selector, target = settings.release) => new Request(settings.url, {
    method: 'POST', headers: { authorization: 'Bearer ' + settings.credential, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, target, time: settings.now(), requestId: randomUUID(), action, payload }),
  });
  for (const action of ['admission', 'accept', 'stop', 'retire', 'handoff', 'tool']) {
    assert.equal((await handle(request(action))).status, 403);
  }
  for (const action of ['assignVisit', 'inspectVisit', 'stopVisit']) {
    assert.equal((await live(request(action))).status, 403);
    assert.equal((await handle(request(action, selector, hex()))).status, 403);
    for (const change of [{ revision: hex() }, { projectId: '102' }, { operator: hex() }, { operation: 'accept' }]) {
      assert.equal((await handle(request(action, { ...selector, ...change }))).status, 403);
    }
    assert.equal(await createHostClient(settings, () => calls.push('wrong'))(action, selector, signal()), 'held');
  }
  const remote = client({}, async (url, init) => delivered(url, await live(new Request(url, init))));
  assert.equal(await remote.stop(selector, signal()), 'stop_unconfirmed');
  assert.deepEqual(calls, []);
});

test('a lost reply or a status from another operation grants no confirmation and is never retried', async () => {
  const { client, relay, selector, calls } = channel();
  const lost = client({}, async (...args) => { await relay(...args); throw new Error('Lost reply'); });
  assert.equal(await lost.assign(selector, signal()), 'held');
  assert.equal(await lost.stop(selector, signal()), 'stop_unconfirmed');
  assert.deepEqual(calls, ['assign', 'stop']);
  for (const status of ['prepared', 'restoration_pending', 'ok', 'stop', 'job_observed']) {
    const remote = client({}, (url, init) => delivered(url,
      Response.json({ version: 1, requestId: JSON.parse(init.body).requestId, status })));
    if (status !== 'prepared') assert.equal(await remote.assign(selector, signal()), 'held');
    if (status !== 'job_observed') assert.equal(await remote.inspect(selector, signal()), 'job_unconfirmed');
    if (status !== 'restoration_pending') assert.equal(await remote.stop(selector, signal()), 'stop_unconfirmed');
  }
});

test('a canceled or expired lookup cannot start a late command', async () => {
  const { client, route, selector, packets } = channel();
  const controller = new AbortController();
  const canceled = client({ resolve() { controller.abort(); return route; } });
  assert.equal(await canceled.assign(selector, controller.signal), 'held');
  let active;
  const lookup = Promise.withResolvers();
  const expired = client({ timeoutMs: 80, resolve(_, signal) { active = signal; return lookup.promise; } });
  assert.equal(await expired.stop(selector, signal()), 'stop_unconfirmed');
  assert.equal(active.aborted, true);
  lookup.resolve(route);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(packets, []);
});

test('canceling a dispatched Stop cannot manufacture a restoration result or retry it', async () => {
  const { client, relay, selector, calls } = channel();
  const controller = new AbortController();
  const remote = client({}, async (...args) => {
    const response = await relay(...args);
    controller.abort();
    return response;
  });
  assert.equal(await remote.stop(selector, controller.signal), 'stop_unconfirmed');
  assert.deepEqual(calls, ['stop']);
});
