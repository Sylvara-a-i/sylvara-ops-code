'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { fixture, complete, origin, NOW, company } = require('./demo-fixture');
const { render } = require('./views');

function tablet(app, cookie, path, proof, from = origin) {
  const headers = { cookie };
  if (!proof) return app.handle(new Request(origin + path, { headers }));
  return app.handle(new Request(origin + path, {
    method: 'POST', headers: { ...headers, origin: from, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ proof }).toString(),
  }));
}

async function present(f) {
  const original = '__Host-demo=' + f.tokens.operations;
  const html = await (await f.get(f.state.result)).text();
  const proof = html.match(/action="\/present"><input type="hidden" name="proof" value="([a-f0-9]{64})"/)?.[1];
  assert.ok(proof);
  assert.equal((await tablet(f.app, original, '/present', proof, 'https://other.invalid')).status, 409);
  assert.equal((await tablet(f.app, '__Host-demo=' + f.tokens.operator, '/present', proof)).status, 409);
  const redirect = await tablet(f.app, original, '/present', proof);
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.get('location'), '/present');
  const header = redirect.headers.get('set-cookie');
  assert.match(header, /^__Host-demo=[a-f0-9]{64}; Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  const cookie = header.split(';')[0];
  assert.notEqual(cookie, original);
  assert.equal((await tablet(f.app, original, '/present', proof)).status, 401);
  return { original, cookie, proof };
}

test('approved visit guides the operator, then locks the tablet to one scenario and an isolated sample', async t => {
  const f = fixture(t);
  const home = await (await f.get()).text();
  assert.match(home, /approved phone ending in 0101/);
  assert.match(home, /Start demo/);
  await f.prepare(1);
  const rehearsal = await (await f.get(f.state.result)).text();
  assert.match(rehearsal, /Do not dial[\s\S]*\+1 \(202\) 555-0102/);
  assert.match(rehearsal, /water heater[\s\S]*00012/);
  assert.doesNotMatch(rehearsal, /tel:|Harbor|00010|Drains/);
  const { original, cookie, proof } = await present(f);
  const peer = f.start();
  assert.equal((await tablet(peer, original, '/operations')).status, 401);
  const page = await tablet(peer, cookie, '/present');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control'), /no-store/);
  const screen = await page.text();
  assert.match(screen, /Pine &amp; Vale[\s\S]*full notice[\s\S]*Press 1 once[\s\S]*0107[\s\S]*0109/);
  assert.match(screen, /name="format-detection" content="telephone=no"/);
  assert.doesNotMatch(screen, /<form|<nav|<script|0101|0102|Operations|Manage visit|Harbor|demo_|__Host-/);
  const sample = await (await tablet(peer, cookie, '/present/sample')).text();
  assert.match(sample, /Sample Seven-Day Report[\s\S]*break-even point · 2 jobs/);
  assert.match(sample, /Private calculation/);
  assert.doesNotMatch(sample, /Harbor|Pine|0109|<form|<nav|Operations|Request ID|Arrange a setup visit|Save for follow-up/);
  assert.doesNotMatch(sample, /http-equiv="refresh" content="5"/);
  for (const path of ['/', '/sample', '/scenario', '/operations', '/operations/analytics', f.state.result, '/next']) {
    assert.equal((await tablet(peer, cookie, path)).status, 404);
  }
  for (const path of ['/prepare', '/close', '/reconcile', '/present']) {
    assert.equal((await tablet(peer, cookie, path, proof)).status, 404);
  }
  assert.equal((await tablet(peer, cookie + '; ' + original, '/present')).status, 401);
  assert.ok(!JSON.stringify(f.rows('DemoPresentations')).includes(cookie.split('=')[1]));
  assert.equal(f.rows('DemoCalls').length, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('the frozen trade and service determine the practice prompt without changing the caller selection', async t => {
  for (const [trade, service, expected] of [
    ['hvac', 'Cooling', /air conditioner/], ['garage_door', 'Garage doors', /garage door makes a noise/],
  ]) {
    const plan = { ...company('a'), trade, services: [service] };
    const f = fixture(t, { plans: [plan] });
    const edit = edits => f.post('prepare', 0, 'operations', f.app, origin, { services: [service], ...edits });
    assert.equal((await edit({ trade: 'plumbing' })).status, 409);
    const opened = await edit({});
    assert.equal(opened.status, 303);
    const page = await (await f.get(opened.headers.get('location'))).text();
    assert.match(page, expected);
    assert.doesNotMatch(page, /water heater|sink drains|tel:/);
    assert.equal(f.rows('DemoCalls').length, 0);
  }
});

test('an information-only result shows the requested action separately from any office follow-up', () => {
  const report = { callerName: 'Casey Example', callbackNumber: '(202) 555-0109',
    serviceAddress: '15 Fiction Lane, Sample City 00010', service: 'Drains', fit: 'in_area',
    issue: 'Drain service', summary: 'Asked about drain service.', urgency: 'routine',
    action: 'no_callback', requestedAction: 'information' };
  const screen = render({ page: 'result', plan: company('a'), row: { report: JSON.stringify(report) },
    viewer: true, seconds: 60 });
  assert.match(screen, /Caller request<\/dt><dd>Provide information[\s\S]*No callback requested/);
  assert.match(screen, /Notification<\/dt><dd>No attempt/);
  assert.doesNotMatch(screen, /Submitted|Acknowledged|<form/);
});

test('a fresh operator may retire the visit while the old tablet stays revoked across restarts and reassignment', async t => {
  const f = fixture(t);
  await complete(f);
  const { original, cookie } = await present(f);
  assert.match(await (await tablet(f.app, cookie, '/present')).text(), /Slow drain/);
  f.stop(f.app);
  const peer = f.start();
  assert.equal((await tablet(peer, original, '/')).status, 401);
  const closed = await f.post('close', 0, 'operator', peer);
  assert.equal(closed.status, 303);
  assert.equal(closed.headers.get('location'), '/next');
  const page = await (await f.get('/next', 'operator', peer)).text();
  assert.match(page, /Start Free-Test Request[\s\S]*original Deal[\s\S]*access status/);
  assert.match(page, /Arrange a setup visit[\s\S]*Save for follow-up[\s\S]*manual steps/);
  assert.doesNotMatch(page, /Harbor|Pine|Slow drain|0109|<form|<script|href="https/);
  assert.equal((await tablet(peer, cookie, '/present')).status, 404);
  assert.equal((await f.post('prepare', 0, 'operator', peer)).status, 303);
  assert.equal((await f.get('/next', 'operator', peer)).status, 404);
  for (const path of ['/present', '/present/sample']) {
    const expired = await tablet(peer, cookie, path);
    assert.equal(expired.status, 404);
    assert.doesNotMatch(await expired.text(), /Harbor|Pine|Slow drain/);
  }
  assert.equal(f.state.submitted.length, 1);
});

test('an expired visit, missing operator grant or changed profile blocks both presentation routes', async t => {
  const f = fixture(t);
  await f.prepare();
  const { cookie } = await present(f);
  const revoked = f.start({ sessions: f.config.sessions.filter(s => s.role !== 'operations') });
  const changed = f.start({ plans: [{ ...company('a'), services: ['Other'] }] });
  for (const path of ['/present', '/present/sample']) {
    assert.equal((await tablet(revoked, cookie, path)).status, 401);
    assert.equal((await tablet(changed, cookie, path)).status, 409);
  }
  f.state.at = NOW + 120000;
  assert.equal((await tablet(f.app, cookie, '/present')).status, 401);
  assert.equal((await tablet(f.app, cookie, '/present/sample')).status, 401);
});

test('automatic checks accept independent delivery after an uncertain submission, never an implied human response', async t => {
  let checks = 0;
  let officeReads = 0;
  const f = fixture(t, {
    submit(packet) { f.state.submitted.push(packet); throw new Error('missing response'); },
    readInbox() { checks++; return f.state.inbox; },
    readOffice() { officeReads++; return []; },
  });
  await complete(f);
  const { cookie } = await present(f);
  const peer = f.start();
  const screen = async () => (await tablet(peer, cookie, '/present')).text();
  assert.match(await screen(), /Uncertain[\s\S]*Unverified/);
  assert.equal(checks, 1);
  f.deliver();
  const [message] = f.state.inbox;
  f.state.inbox.push(message);
  f.state.at += 5000;
  assert.match(await screen(), /Unverified/);
  assert.equal(f.rows('DemoNotifications')[0].inboxRef, null);
  f.state.inbox.pop();
  f.state.at += 5000;
  const html = await screen();
  assert.match(html, /Uncertain[\s\S]*Verified · [\s\S]*Office acknowledgment<\/dt><dd>Unconfirmed/);
  assert.ok(html.includes(new Date(message.receivedAt).toISOString()));
  assert.doesNotMatch(html, /Request ID|observed-mail|operations|0107|<form/);
  assert.equal(f.rows('DemoNotifications')[0].status, 'uncertain');
  assert.equal(f.rows('DemoNotifications')[0].officeRef, null);
  f.state.at += 5000;
  await screen();
  assert.equal(checks, 3);
  assert.equal(officeReads, 0);
  assert.equal(f.state.submitted.length, 1);
});

test('receipt checks share a minute budget between processes and never redispatch', async t => {
  let checks = 0;
  const f = fixture(t, { readInbox() { checks++; return f.state.inbox; } });
  await complete(f);
  const peer = f.start();
  for (let i = 0; i < 15; i++) {
    const views = await Promise.all([f.get(f.state.result), f.get(f.state.result, 'operations', peer)]);
    for (const view of views) assert.equal(view.status, 200);
    f.state.at += 5000;
  }
  assert.equal(checks, 12);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.rows('DemoNotifications')[0].inboxRef, null);
  f.deliver();
  assert.equal((await f.post('reconcile')).status, 303);
  assert.equal(checks, 13);
  assert.equal(f.rows('DemoNotifications')[0].inboxRef, 'observed-mail');
});

test('a visit closed while the inbox is being read never renders stale details', async t => {
  const f = fixture(t, { async readInbox() {
    await f.post('close', 0, 'operator');
    return [];
  } });
  await complete(f);
  const view = await f.get(f.state.result);
  assert.equal(view.status, 409);
  assert.doesNotMatch(await view.text(), /Harbor|Slow drain|0109/);
});

function sampleCalculator(html) {
  assert.equal([...html.matchAll(/<script\b/gi)].length, 1);
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(match, 'Expected one inline calculator with no script attributes');
  return match[1];
}

test('the sample permits just its local calculator and cannot submit amounts or request data', async t => {
  const f = fixture(t);
  const page = await f.get('/sample');
  const html = await page.text();
  const script = sampleCalculator(html);
  const digest = createHash('sha256').update(script).digest('base64');
  const csp = page.headers.get('content-security-policy');
  assert.ok(csp.includes(`script-src 'sha256-${digest}'; connect-src 'none'; form-action 'none'`));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch((await f.get('/')).headers.get('content-security-policy'), /script-src/);
  assert.doesNotMatch(html, /<form|<input[^>]*\b(?:name|value|placeholder)\s*=/i);
  assert.equal((html.match(/inputmode="decimal" autocomplete="off"/g) ?? []).length, 2);
  assert.doesNotMatch(script, /fetch|XMLHttpRequest|sendBeacon|cookie|Storage|indexedDB|console|location/);
  assert.equal((await f.get('/sample?cost=1')).status, 409);
  assert.equal(f.rows('DemoVisits').length, 0);
});

test('break-even uses exact cents, rejects ambiguous amounts and clears on reset, hide or return', async t => {
  const f = fixture(t);
  const html = await (await f.get('/sample')).text();
  const script = sampleCalculator(html);
  const elements = new Map([...html.matchAll(/ id="([a-z-]+)"/g)].map(([, id]) => [id, new EventTarget()]));
  const document = new EventTarget();
  document.getElementById = id => elements.get(id);
  const window = new EventTarget();
  const cost = elements.get('monthly-cost');
  const contribution = elements.get('job-contribution');
  const output = elements.get('job-count');
  runInNewContext(script, { document, window }, { timeout: 1000 });
  assert.equal(elements.get('estimate').hidden, false);
  const estimate = (monthly, perJob) => {
    cost.value = monthly;
    contribution.value = perJob;
    cost.dispatchEvent(new Event('input'));
    return output.textContent;
  };
  assert.equal(estimate('0.07', '0.01'), '7 extra paid jobs per month');
  assert.equal(estimate('5.01', '2.50'), '3 extra paid jobs per month');
  assert.equal(estimate('2.5', '2.50'), '1 extra paid job per month');
  assert.equal(estimate('0', '.10'), '0 extra paid jobs per month');
  assert.match(estimate('1', '0.00'), /greater than zero/);
  for (const text of ['-1', '1.005', '2e3', '1,20', 'NaN', '1234567890123']) {
    assert.match(estimate(text, '2'), /two decimal places/);
    assert.match(estimate('2', text), /two decimal places/);
  }
  assert.match(estimate('1', ''), /Enter both/);
  document.hidden = true;
  for (const [target, event] of [[elements.get('clear-estimate'), 'click'], [window, 'pagehide'],
    [window, 'pageshow'], [document, 'visibilitychange']]) {
    estimate('2', '1');
    target.dispatchEvent(new Event(event));
    assert.equal(cost.value, '');
    assert.equal(contribution.value, '');
    assert.match(output.textContent, /Enter both/);
  }
});
