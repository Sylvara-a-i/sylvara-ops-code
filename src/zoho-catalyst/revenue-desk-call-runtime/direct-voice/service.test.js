'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { createCatalystEffects, TABLE } = require('../sales-demo/catalyst-effects');
const { demoEffects } = require('../sales-demo/demo-fixture');
const { createDirectService, createDirectHost } = require('./index');
const { fixture, disputed, finalNumber, NOW } = require('./test-fixture');
const { hangup } = require('./twilio');

const application = (...workers) => createDirectService({ enabled: true, workers });
const base = f => f.options.source.route.inboundWebhookUrl;
const post = (packet, url = packet.url) => new Request(url,
  { method: 'POST', headers: packet.headers, body: packet.rawBody });

test('startup rejects overlapping assignment scopes before reading or writing a visit', () => {
  const a = fixture();
  const b = fixture('b', a.db, { secondLine: true });
  const worker = a.voice();
  const { source, carrier } = b.options;
  const reroute = change => b.voice({ source: { ...source, route: { ...source.route, ...change } } });
  const projectId = '102';
  const config = Object.freeze({ projectId, environment: 'Development' });
  const effects = createCatalystEffects({ environment: 'development', table: TABLE,
    writer: { projectId, app: { config } }, auditor: { config, zcql: assert.fail },
    keySecret: b.options.keySecret, timeoutMs: 1000 }, assert.fail);
  const keySecret = randomBytes(32).toString('hex');
  assert.equal(createDirectService(), undefined);
  assert.equal(createDirectService({ enabled: 'true', workers: [worker] }), undefined);
  assert.throws(() => application());
  assert.throws(() => application({ ...worker }));
  assert.throws(() => application(a.sender()));
  const otherProject = b.voice({ effects, selector: { ...b.options.selector, projectId },
    reader: { ...b.options.reader, config } });
  for (const other of [
    worker, a.voice(), b.voice({ selector: a.options.selector }),
    reroute({ binding: a.options.source.route.binding, journeyId: a.options.source.route.journeyId }),
    reroute({ receivingLine: a.options.source.route.receivingLine }),
    b.voice({ carrier: { ...carrier, accountSid: a.options.carrier.accountSid.toUpperCase() } }),
    b.voice({ carrier: { ...carrier, project: a.options.carrier.project } }),
    b.voice({ webhookSecret: a.privateOptions().webhookSecret }),
    otherProject, b.voice({ keySecret, effects: demoEffects(keySecret).open() }),
    ...['', '/live', '/screen', '/leg', '/nested/path'].map(s => reroute({ inboundWebhookUrl: base(a) + s })),
  ]) {
    assert.throws(() => application(worker, other));
    assert.throws(() => application(other, worker));
  }
  assert.equal(a.db.state.reads, 0);
  assert.equal(a.db.rows.size, 4);
});

test('the private host exposes only the fixed HTTP entry and never selects by headers, query or fallback', async () => {
  const a = fixture();
  const credentials = () => ({ keySid: 'SK' + randomBytes(16).toString('hex'), secret: randomBytes(24).toString('hex') });
  const host = createDirectHost(a.privateOptions(), {
    apiKey: randomBytes(32).toString('hex'), reader: credentials(), controller: credentials(),
  });
  assert.throws(() => application(host, a.voice()));
  const workers = [host];
  const service = createDirectService({ enabled: true, workers });
  workers.length = 0;
  assert.deepEqual(Object.keys(service), ['handle']);
  assert.ok(Object.isFrozen(service));
  const signed = a.twilio('inbound');
  signed.headers.set('x-forwarded-host', new URL(signed.url).host);
  for (const url of [signed.url.replace('demo.', 'other.'), ...['/', '?company=a', '/live?project=x',
    '/stop', '/settle', '/dispatch', '/unknown'].map(suffix => signed.url + suffix)]) {
    const request = post(signed, url);
    const response = await service.handle(request);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(request.bodyUsed, false);
  }
  assert.equal((await service.handle(new Request(signed.url))).status, 405);
  signed.headers.delete('x-twilio-signature');
  assert.equal(await (await service.handle(post(signed))).text(), hangup);
  assert.equal(a.db.state.reads, 0);
});

test('a project switch on the same signed URL needs a matching approved assignment', async () => {
  const f = fixture();
  const changed = f.voice({ carrier: { ...f.options.carrier, project: 'proj_changed' } });
  const response = await application(changed).handle(post(f.twilio('inbound')));
  assert.equal(await response.text(), hangup);
  assert.equal(f.db.rows.size, 2);
  assert.equal(f.state.requests.length, 0);
});

test('one HTTP application routes simultaneous corrected calls and never dispatches a notification', async () => {
  const a = fixture();
  const b = fixture('b', a.db, { secondLine: true });
  const workers = [a.voice(), b.voice()];
  const { handle } = application(...workers);
  async function carrier(f, step, fields) {
    const response = await handle(post(f.twilio(step, fields)));
    assert.equal(response.status, ['leg', 'closed'].includes(step) ? 204 : 200);
    return response.text();
  }
  const live = async (f, packet) => assert.equal((await handle(post(packet, base(f) + '/live'))).status, 204);
  // Same caller across both companies. A signed request on the wrong URL
  // must not spend either visit, even if another worker would accept it.
  assert.equal(await (await handle(post(a.twilio('inbound'), base(b)))).text(), hangup);
  const visits = [a, b];
  await Promise.all(visits.map(async f => {
    assert.match(await carrier(f, 'inbound'), /<Play>/);
    f.state.at += 5000;
    assert.match(await carrier(f, 'notice'), /<Gather /);
    f.state.at += 5000;
    const xml = await carrier(f, 'choice', { Digits: '1' });
    assert.ok(xml.includes('sip:' + f.options.carrier.project + '@sip.api.openai.com'));
    f.state.hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
    await carrier(f, 'leg', { CallStatus: 'initiated' });
    f.state.at += 1000;
  }));
  await Promise.all(visits.map(async (f, index) => {
    const other = visits[1 - index];
    await live(f, other.incoming(f.state.hint));
    await live(f, f.incoming(other.state.hint));
    assert.equal(f.state.requests.length, 0);
  }));
  await Promise.all(visits.map(async f => {
    const event = f.incoming();
    const sip = JSON.parse(event.rawBody).data.sip_headers.find(h => h.name === 'Call-ID').value;
    const child = new URLSearchParams(f.twilio('leg').rawBody.toString()).get('CallSid');
    await live(f, event);
    assert.equal(f.state.requests.length, 1);
    f.state.at = NOW + 12000;
    assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'ready');
    await carrier(f, 'leg', { SequenceNumber: '1' });
    assert.equal(await carrier(f, 'screen', { SipCallId: sip }), '<Response></Response>');
    f.state.at = NOW + 15000;
    assert.equal(await f.tool(1, false, { callback_number: f === a ? disputed : finalNumber,
      callback_confirmed: false }), 'received');
    f.state.at = NOW + 22000;
    if (f === b) f.state.confirmed.callbackNumber = disputed;
    assert.equal(await f.tool(2, true, f === a ? {} : { callback_number: disputed, service: 'Water heaters',
      service_address: '22 Example Street 00012', zip: '00012', issue: 'No hot water' }), 'received');
    f.state.at = NOW + 32000;
    f.state.completed = { status: 'completed', end_time: new Date(f.state.at).toUTCString(), duration: '32' };
    assert.equal(await f.close(), 'closed');
    await carrier(f, 'closed', { CallStatus: 'completed', CallDuration: '32' });
    await carrier(f, 'exit', { DialCallStatus: 'completed', DialCallSid: child, DialSipCallId: sip, DialBridged: 'true' });
    await carrier(f, 'leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  }));
  assert.equal(a.count('admission'), 2);
  assert.equal(a.count('request'), 0);
  assert.deepEqual(await Promise.all(workers.map(worker => worker.settle())), ['stored', 'stored']);
  assert.equal(a.count('request'), 2);
  assert.equal((await a.read()).request.callbackNumber, finalNumber);
  assert.equal((await b.read()).request.callbackNumber, disputed);
  await workers[0].stop();
  assert.equal(await a.read(), null);
  assert.equal((await b.read()).request.callbackNumber, disputed);
  assert.equal(a.count('notification'), 0);
});
