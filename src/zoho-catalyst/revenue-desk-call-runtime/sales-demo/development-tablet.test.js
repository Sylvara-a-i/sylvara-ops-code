'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { renderTablet, renderVisitRecovery, tabletHeaders } = require('./development-tablet');
const { intake } = require('./telnyx-intake');

const now = Date.parse('2030-01-01T18:00:00Z');
const basePath = '/server/demo';
const visit = { companyName: 'Pine & Vale', hours: 'Mon-Fri 8 AM-5 PM CT',
  services: ['Drains', 'Fixtures'], serviceArea: ['00010', '00011'], expiresAt: now + 72000 };
const request = intake(visit, { caller_name: 'Alex Sample', customer_type: 'new', callback_number: '+12025550109',
  callback_confirmed: true, issue: 'Slow drain', summary: 'Corrected from (202) 555-0107',
  service_address: '12 Example Lane 00010', zip: '00010', service: 'Drains', urgency: 'routine',
  requested_action: 'callback', sensitive_data_detected: false });
const render = (page, args = {}) => renderTablet({ now, page, basePath, visit, request, proof: 'private-proof',
  leadUntil: now + 60000, ...args });

test('request and clean display label the confirmed number and only explicitly reported customer types', () => {
  const { customerType, ...unclassified } = request;
  assert.equal(customerType, 'new');
  for (const page of ['request', 'display']) {
    const show = value => render(page, { refreshOnly: true, request: value });
    for (const [type, label] of [['new', 'New customer'], ['existing', 'Existing customer']]) {
      const html = show({ ...unclassified, customerType: type });
      assert.ok(html.includes('<dt>Customer type</dt><dd>' + label + '</dd>'));
      assert.match(html, /Confirmed callback number<\/dt><dd>\+12025550109/);
    }
    for (const value of [unclassified, Object.assign(Object.create({ customerType: 'new' }), unclassified),
      ...[null, ['existing'], 'Existing', 'other', 'new '].map(customerType => ({ ...unclassified, customerType }))]) {
      assert.doesNotMatch(show(value), /Customer type|New customer|Existing customer/);
    }
  }
});

test('direct mount tablet disallows the historical proof and keeps setup recovery on the fixed function', () => {
  const basePath = '/server/demo_direct_operator';
  assert.throws(() => render('proof', { basePath, refreshOnly: true }), /Tablet view unavailable/);
  assert.doesNotMatch(render('operations', { basePath, refreshOnly: true, visit: null }), /Storage proof|\/proof/);
  assert.ok(renderVisitRecovery(400, false, basePath).includes('href="' + basePath + '/prepare"'));
  assert.throws(() => renderVisitRecovery(400, false, '//other.invalid'), /Tablet view unavailable/);
});

test('recovery offers navigation only for an operator setup rejected before any write', () => {
  for (const display of [true, false]) {
    for (const status of [400, 409, 503]) {
      const html = renderVisitRecovery(status, display);
      assert.doesNotMatch(html, /<form|<script|<input|private-proof/);
      if (display || status !== 400) assert.doesNotMatch(html, /href=|Return to Prepare/);
      else assert.ok(html.includes('href="./prepare">Return to Prepare</a>'));
    }
  }
});

const launchRoot = join(__dirname, 'development-client');
const landing = readFileSync(join(launchRoot, 'index.html'), 'utf8').replaceAll('\r\n', '\n');
const launchScript = landing.split('<script>')[1].split('</script>')[0];
const choices = { direct: '/server/demo_direct_operator', practice: '/server/demo_operator' };
const origin = 'https://demo.development.catalystserverless.com';

test('the private Hosted login and its two-file client use only fixed routes and CSP-pinned assets', () => {
  assert.deepEqual(readdirSync(launchRoot).sort(), ['client-package.json', 'index.html']);
  const config = JSON.parse(readFileSync(join(launchRoot, 'client-package.json'), 'utf8'));
  assert.deepEqual(config, { name: 'SylvaraOperator', version: '1.0.3',
    homepage: '/__catalyst/auth/login', login_redirect: 'index.html' });
  const hash = text => createHash('sha256').update(text).digest('base64');
  const style = landing.split('<style>')[1].split('</style>')[0];
  assert.ok(landing.includes('http-equiv="Content-Security-Policy" content="default-src \'none\'; '
    + "base-uri 'none'; form-action 'none'; connect-src 'self'; style-src 'sha256-" + hash(style)
    + "'; script-src 'sha256-" + hash(launchScript) + "'\""));
  assert.match(landing, /name="referrer" content="no-referrer"/);
  assert.match(landing, /role="status"/);
  assert.deepEqual(landing.match(/href="[^"]+"/g), ['href="/__catalyst/auth/login"']);
  assert.match(landing, /<button id="direct" type="button"[^>]*>Direct visit<\/button>/);
  assert.match(landing, /<button id="practice" type="button"[^>]*>Practice<\/button>/);
  assert.match(landing, /:focus-visible/);
  assert.doesNotMatch(landing, /maximum-scale|user-scalable|tabindex|autofocus/i);
  assert.doesNotMatch(landing, /refresh|<(?:base|form|iframe|input)\b|https?:|location\.(?:search|hash|href)|storage|cookie/i);
});

// Exercise the actual launch script with no browser session, URL input or real network.
function launch() {
  const events = () => ({ addEventListener(name, fn) { this[name] = fn; } });
  const elements = { message: { textContent: 'Choose a visit.' }, login: events(),
    direct: { ...events(), disabled: true }, practice: { ...events(), disabled: true } };
  const calls = [], destinations = [], timers = new Set();
  const window = events(), document = { ...events(), hidden: false, getElementById: id => elements[id] };
  const state = { calls, destinations, window, document, timers, ...elements, cancelled: 0 };
  runInNewContext(launchScript, {
    document, window,
    location: { origin, replace: path => destinations.push(path) },
    AbortController,
    setTimeout(fn, ms) { timers.add(fn); state.timeout = fn; state.delay = ms; return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    fetch(path, options) {
      const pending = Promise.withResolvers();
      calls.push({ path, options, fail: pending.reject, finish(fields) {
        pending.resolve({ status: 200, url: origin + path, redirected: false,
          headers: new Headers({ 'content-type': tabletHeaders['Content-Type'] }),
          body: { async cancel() { state.cancelled++; } }, ...fields });
      } });
      return pending.promise;
    },
  });
  return state;
}

test('the landing waits for a choice after login, Back or a restored page', () => {
  const f = launch();
  f.window.pageshow({ persisted: false });
  f.window.pagehide();
  f.window.pageshow({ persisted: true });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.destinations, []);
  assert.ok(!f.direct.disabled && !f.practice.disabled && !f.timers.size);
});

for (const [choice, base] of Object.entries(choices)) {
  const other = choice === 'direct' ? 'practice' : 'direct';
  test(choice + ' checks only its own sample and opens Prepare once despite repeated taps', async () => {
    const f = launch();
    const done = f[choice].click();
    const [call] = f.calls;
    assert.equal(call.path, base + '/sample');
    const { signal, ...options } = call.options;
    assert.deepEqual(options, { method: 'GET', mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' });
    assert.ok(signal instanceof AbortSignal && !signal.aborted && f.direct.disabled && f.practice.disabled);
    await f[choice].click();
    await f[other].click();
    call.finish();
    await done;
    await f[other].click();
    assert.equal(f.calls.length, 1);
    assert.equal(f.cancelled, 1);
    assert.deepEqual(f.destinations, [base + '/prepare']);
    assert.equal(f.timers.size, 0);
    f.window.pageshow({ persisted: true });
    assert.ok(!f.direct.disabled && !f.practice.disabled);
    assert.equal(f.calls.length, 1);
  });

  test(choice + ' never falls back on denial, a different sample, a redirect or an unusable response', async () => {
    for (const [fields, message] of [
      [{ status: 401 }, /Sign in/], [{ status: 403 }, /denied/], [{ status: 503 }, /unavailable/],
      [{ status: 204 }, /unavailable/], [{ redirected: true }, /unavailable/],
      [{ url: origin + '/__catalyst/auth/login' }, /unavailable/],
      [{ url: origin + base + '/prepare' }, /unavailable/],
      [{ url: origin + choices[other] + '/sample' }, /unavailable/],
      [{ url: 'https://elsewhere.invalid' + base + '/sample' }, /unavailable/],
      [{ headers: new Headers({ 'content-type': 'application/json' }) }, /unavailable/],
      [{ headers: new Headers() }, /unavailable/], [null, /connection/],
    ]) {
      const f = launch();
      const done = f[choice].click();
      if (fields) f.calls[0].finish(fields);
      else f.calls[0].fail(new Error('private network error'));
      await done;
      assert.match(f.message.textContent, message);
      assert.doesNotMatch(f.message.textContent, /private network error/);
      assert.deepEqual(f.destinations, []);
      assert.equal(f.calls.length, 1);
      assert.equal(f.cancelled, Number(Boolean(fields)));
      assert.ok(!f.direct.disabled && !f.practice.disabled && !f.timers.size);
    }
  });
}

test('a hidden landing never starts a check and a timeout leaves the choice with the operator', async () => {
  const f = launch();
  f.document.hidden = true;
  await f.practice.click();
  assert.deepEqual(f.calls, []);
  f.document.hidden = false;
  const done = f.direct.click();
  f.timeout();
  f.calls[0].finish();
  await done;
  assert.match(f.message.textContent, /timed out/);
  assert.deepEqual(f.destinations, []);
  assert.ok(!f.direct.disabled && !f.practice.disabled && !f.timers.size);
});

test('late landing responses cannot override an explicit choice after timeout, sign-in or cached Back', async () => {
  for (const cancel of [f => f.timeout(), f => f.login.click(), f => f.window.pagehide(),
    f => f.window.pageshow({ persisted: true }), f => {
      f.document.hidden = true;
      f.document.visibilitychange();
      f.document.hidden = false;
    }]) {
    const f = launch();
    const first = f.direct.click();
    assert.ok(f.delay > 0 && f.delay <= 6000);
    cancel(f);
    assert.ok(f.calls[0].options.signal.aborted && !f.timers.size);
    const next = f.practice.click();
    assert.equal(f.calls[1].path, choices.practice + '/sample');
    f.calls[0].finish();
    await first;
    assert.deepEqual(f.destinations, []);
    assert.ok(f.direct.disabled && f.practice.disabled && f.timers.size === 1);
    f.calls[1].finish({ body: null });
    await next;
    assert.deepEqual(f.destinations, [choices.practice + '/prepare']);
  }
});

test('Development setup uses a scoped POST, editable fixture presets and an expiring frozen visit', () => {
  const html = render('prepare', { visit: null, request: null });
  assert.match(html, /method="post" action="\/server\/demo\/start"/);
  for (const name of ['companyName', 'hours', 'services', 'serviceArea', 'proof']) {
    assert.equal(html.split('name="' + name + '"').length, 2);
  }
  for (const id of ['drain', 'heater', 'cooling', 'garage']) assert.ok(html.includes('value="' + id + '"'));
  assert.match(html, /Telephone routing is off/);
  assert.doesNotMatch(html, /name="recipient"|action="[^"]+\/stop"/);
  for (const page of ['operations', 'prepare']) {
    const active = render(page);
    assert.match(active, /Pine &amp; Vale/);
    assert.ok(active.includes(visit.hours) && active.includes('Drains, Fixtures') && active.includes('00010, 00011'));
    assert.match(active, /method="post" action="\/server\/demo\/stop"/);
    assert.doesNotMatch(active, /action="[^"]+\/start"|private-proof\?/);
  }
  assert.throws(() => render('prepare', { proof: undefined }));
});

test('direct preparation shows only plumbing presets and never substitutes a different saved trade', () => {
  const saved = { companyName: 'Sample LLC', hours: 'Daily 7-4 CT', services: 'Water heaters',
    serviceArea: '00012', preset: 'heater' };
  const prepare = leadDefaults => render('prepare', { visit: null, request: null, refreshOnly: true, leadDefaults });
  for (const page of [prepare(), prepare(saved), prepare({ ...saved, services: '', preset: '' })]) {
    assert.match(page, /value="drain"/);
    assert.match(page, /value="heater"/);
    assert.doesNotMatch(page, /value="(?:garage|cooling)"|No cooling|Noisy garage door/);
    assert.match(page, /residential plumbing/i);
  }
  assert.match(prepare(saved), /value="Sample LLC" readonly/);
  const unsupported = prepare({ ...saved, preset: 'cooling', services: 'Cooling' });
  assert.match(unsupported, /plumbing Lead/);
  assert.doesNotMatch(unsupported, /name="proof"|value="Cooling"|Start visit/);
});

test('the five test schedules and office preferences stay on the private discussion page only', () => {
  const choices = { basePath: '/server/demo_direct_operator', discussTest: true, refreshOnly: true,
    leadProof: 'form-one', assignment: 'unassigned', request: null };
  const html = render('request', choices);
  const box = html.match(/<details class="trial card"[\s\S]*?<\/details>/)[0];
  const modes = [...box.matchAll(/name="trial-window" value="([A-Za-z]+)"/g)].map(found => found[1]);
  assert.deepEqual(modes, ['AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours']);
  assert.deepEqual([...box.matchAll(/name="trial-priority" value="([a-z_]+)"/g)].map(row => row[1]),
    ['sylvara_first', 'team_first']);
  assert.match(box, /answer first 24\/7.*take calls away from staff.*25-call limit quickly/);
  assert.match(box, /office answers most calls, start with overflow/);
  for (const key of ['trigger', 'onCallTrigger']) {
    const menu = box.split('data-pick="' + key + '"')[1].split('</select>')[0];
    assert.deepEqual([...menu.matchAll(/option value="([a-z_]*)"/g)].map(row => row[1]),
      ['', 'no_answer', 'busy', 'either']);
  }
  assert.match(box, /data-same-role hidden[\s\S]*data-pick="distinct" type="checkbox"/);
  assert.match(box, /Verify two different people during setup, even if their titles differ/);
  assert.match(box, /Add the request to the office queue right away/);
  assert.match(box, /Choose the Results Review recipient separately/);
  assert.match(box, /If they say no, correct the details and ask again\. Save only after a clear yes/);
  assert.match(box, /saved only after an independent check confirms a match\.[\s\S]*If you can’t verify the save, say so/);
  assert.doesNotMatch(box, /<form|<a |type="submit"|private-proof|form-one|href=|Pine|Alex|type="text"/);
  for (const form of html.match(/<form[\s\S]*?<\/form>/g)) assert.doesNotMatch(form, /trial-window|data-pick/);
  assert.equal(html.match(/<form[^>]+lead-continue"[\s\S]*?<\/form>/)[0],
    '<form method="post" action="/server/demo_direct_operator/lead-continue"><input type="hidden" name="proof" value="form-one">\n'
      + '          <button type="submit">Continue to Free-Test Request</button></form>');
  assert.ok(html.indexOf('Stop visit') < html.indexOf('Plan the free test'));
  assert.equal(html.match(/<script\b/gi)?.length, 2);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script\s*>/gi)].map(row => row[1]);
  assert.equal(scripts.length, 2);
  const hash = createHash('sha256').update(scripts[1]).digest('base64');
  assert.ok(tabletHeaders['Content-Security-Policy'].includes("'sha256-" + hash + "'"));
  assert.doesNotMatch(scripts[1], /fetch\(|XMLHttp|storage|cookie|location\.|innerHTML|submit\(|sendBeacon|window\./i);
  const linked = { ...choices, request: { ...request, callbackConfirmed: true, confirmedAt: now - 2000 },
    assignment: 'linked', linkedUntil: now + 50000, delivery: { status: 'not_sent' } };
  assert.match(render('request', linked), /Plan the free test/);
  assert.match(render('request', { ...linked, delivery: { status: 'pending', aliasOnly: true,
    sylvaraObservedAt: now - 1000 } }), /Plan the free test/);
  for (const delivery of [null, { status: 'held', aliasCheckpointMissing: true }, { status: 'failed' },
    { status: 'uncertain' }, { status: 'accepted' }, { status: 'pending', receivedAt: now + 1 },
    { status: 'pending', aliasOnly: true, sylvaraObservedAt: now - 3000 }]) {
    assert.doesNotMatch(render('request', { ...linked, delivery }), /Plan the free test/);
  }
  for (const page of ['operations', 'display', 'sample', 'prepare']) {
    assert.doesNotMatch(render(page, linked), /data-walkthrough|Plan the free test|trial-window|trial-fallback/);
  }
  for (const patch of [{ discussTest: undefined }, { refreshOnly: false }, { visit: null },
    { now: linked.linkedUntil }, { request: null }, ...['declined', 'held', 'no_consent', 'waiting',
      'end_reported', 'outcome_review'].map(assignment => ({ assignment }))]) {
    assert.doesNotMatch(render('request', { ...linked, ...patch }), /data-walkthrough|Plan the free test|trial-window/);
  }
});

function discussion() {
  const html = render('request', { discussTest: true, refreshOnly: true, assignment: 'unassigned', request: null });
  const root = new EventTarget();
  const reset = new EventTarget();
  const sameRole = {};
  const opening = { value: 'Next opening' };
  const fields = { owner: {}, backup: {}, due: { options: [opening] },
    trigger: {}, ring: {}, onCallTrigger: {}, onCallRing: {},
    distinct: { type: 'checkbox' }, notify: { type: 'checkbox' },
    start: new EventTarget(), end: new EventTarget() };
  const mode = { type: 'radio', value: 'AfterHoursOnly', nextElementSibling: { textContent: 'After hours' }, dataset: {} };
  const priority = { type: 'radio' };
  const friday = { type: 'checkbox', value: 'Fri' };
  const voicemail = { type: 'radio', value: 'voicemail', dataset: {} };
  const view = { title: {}, answer: {}, priority: {}, team: {}, office: {}, alternative: {}, check: {} };
  root.querySelectorAll = selector => {
    if (selector === '[data-custom] input:checked') return friday.checked ? [friday] : [];
    if (selector === 'input[name="trial-priority"]') return [priority];
    return [...Object.values(fields), mode, voicemail, priority, friday];
  };
  const controls = { '[data-reset]': reset, '[data-same-role]': sameRole, '[data-delay]': {}, '[data-custom]': {},
    '[data-priority]': {}, '[data-all-hours]': {}, '[data-timer="ring"]': {}, '[data-timer="onCallRing"]': {},
    '[data-on-call]': {}, '[data-prompt]': {},
    'input[value="voicemail"]': voicemail };
  root.querySelector = selector => {
    if (selector === 'input[name="trial-fallback"]:checked') return voicemail.checked ? voicemail : null;
    if (selector === 'input[name="trial-window"]:checked') return mode.checked ? mode : null;
    if (selector === 'input[name="trial-priority"]:checked') return priority.checked ? priority : null;
    if (Object.hasOwn(controls, selector)) return controls[selector];
    return (selector.startsWith('[data-pick') ? fields : view)[selector.split('"')[1]];
  };
  runInNewContext(html.split('<script>').at(-1).split('</script>')[0], {
    document: { querySelector: () => root },
  }, { timeout: 1000 });
  const draw = () => root.dispatchEvent(new Event('change'));
  function choose(radio, value) {
    radio.value = value;
    radio.checked = true;
    draw();
  }
  return { draw, choose, mode, priority, friday, fields, view, sameRole, voicemail, reset, opening, controls };
}

test('live discussion updates time pickers before blur and requires separate people when roles match', () => {
  const { draw, choose, mode, priority, friday, fields, view, sameRole, voicemail, reset } = discussion();
  assert.ok(sameRole.hidden && fields.notify.checked && voicemail.checked);
  mode.checked = true;
  fields.owner.value = fields.backup.value = 'Dispatcher';
  fields.due.value = 'Next opening';
  draw();
  assert.equal(sameRole.hidden, false);
  assert.match(view.check.textContent, /separate backup/);
  fields.distinct.checked = true;
  draw();
  assert.match(view.office.textContent, /Backup · Another dispatcher/);
  assert.match(view.office.textContent, /right away if/);

  choose(mode, 'CustomHours');
  choose(priority, 'sylvara_first');
  friday.checked = true;
  fields.start.value = '19:00';
  draw();
  assert.match(view.check.textContent, /distinct start/);
  fields.end.value = '07:00';
  fields.end.dispatchEvent(new Event('input'));
  assert.match(view.answer.textContent, /Fri · 19:00 to 07:00 the following day/);
  fields.start.value = '06:00';
  fields.start.dispatchEvent(new Event('input'));
  assert.match(view.answer.textContent, /Fri · 06:00 to 07:00 local time/);
  assert.doesNotMatch(view.check.textContent, /Still to discuss/);
  fields.backup.value = 'Owner';
  draw();
  assert.ok(sameRole.hidden && !fields.distinct.checked);
  assert.match(view.office.textContent, /Backup · Owner/);
  fields.owner.value = 'Owner';
  draw();
  assert.match(view.check.textContent, /separate backup/);
  fields.distinct.checked = true;
  reset.dispatchEvent(new Event('click'));
  assert.ok(sameRole.hidden && !fields.distinct.checked);
  assert.equal(fields.owner.value, '');
  assert.equal(fields.backup.value, '');
});

test('nine proposals keep daytime and on-call conditions and timers independent', () => {
  for (const [schedule, first, office, onCall] of [
    ['AfterHoursOnly', 'sylvara_first', false, false],
    ['AfterHoursOnly', 'team_first', false, true],
    ['NoAnswerOverflowOnly', null, true, false],
    ['AfterHoursAndOverflow', 'sylvara_first', true, false],
    ['AfterHoursAndOverflow', 'team_first', true, true],
    ['AlwaysOn', 'sylvara_first', false, false],
    ['AlwaysOn', 'team_first', true, false],
    ['CustomHours', 'sylvara_first', false, false],
    ['CustomHours', 'team_first', true, false],
  ]) {
    const { draw, choose, mode, priority, friday, fields, view, controls, opening } = discussion();
    choose(mode, schedule);
    assert.equal(controls['[data-priority]'].hidden, !first);
    assert.equal(controls['[data-all-hours]'].hidden, schedule !== 'AlwaysOn');
    if (first) {
      assert.match(view.check.textContent, /who answers/);
      choose(priority, first);
    }
    assert.equal(controls['[data-delay]'].hidden, !office);
    assert.equal(controls['[data-on-call]'].hidden, !onCall);
    assert.equal(opening.disabled, office || onCall);
    fields.owner.value = 'Dispatcher';
    fields.backup.value = 'Owner';
    fields.due.value = 'Within 30 staffed minutes';
    if (schedule === 'CustomHours') {
      friday.checked = true;
      fields.start.value = '19:00';
      fields.end.value = '07:00';
    }
    if (office) fields.trigger.value = 'no_answer';
    if (onCall) fields.onCallTrigger.value = 'either';
    draw();
    if (office || onCall) assert.match(view.check.textContent, /ring time/);
    if (office) fields.ring.value = '15 seconds';
    if (onCall) fields.onCallRing.value = '25 seconds';
    draw();
    assert.doesNotMatch(view.check.textContent, /Still to discuss/);
    assert.equal(view.answer.textContent.includes('15 seconds'), office);
    assert.equal(view.answer.textContent.includes('25 seconds'), onCall);
    assert.equal(view.answer.textContent.includes('verified busy signal'), onCall);
    assert.equal(view.answer.textContent.includes('Sylvara answers first'), first === 'sylvara_first');
    assert.equal(/At signing, acknowledge.*bypass staff.*25-call limit/.test(view.answer.textContent),
      schedule === 'AlwaysOn' && first === 'sylvara_first');
    assert.match(view.office.textContent, /within 30 staffed minutes.*next shift/);
  }
});

test('changing the alert leaves the callback deadline and signing decision separate', () => {
  const { draw, choose, mode, priority, fields, view } = discussion();
  choose(mode, 'AlwaysOn');
  choose(priority, 'sylvara_first');
  fields.owner.value = 'Dispatcher';
  fields.backup.value = 'Owner';
  fields.due.value = 'Within one staffed hour';
  draw();
  assert.match(view.office.textContent, /within one staffed hour.*next shift.*private alert.*verified inbox.*confirming/);
  fields.notify.checked = false;
  draw();
  assert.match(view.office.textContent, /within one staffed hour.*next shift.*Office queue only.*No email alert/);
  assert.doesNotMatch(view.office.textContent, /verified inbox/);
  assert.match(view.answer.textContent, /At signing, acknowledge/);
  fields.due.value = 'Next opening';
  draw();
  assert.match(view.office.textContent, /at opening, or right away/);
  assert.doesNotMatch(view.office.textContent, /next shift/);
  choose(priority, 'team_first');
  assert.doesNotMatch(view.answer.textContent, /At signing/);
  assert.match(view.check.textContent, /overflow condition/);
});

test('a busy signal needs no timer and a schedule switch drops stale choices', () => {
  const { draw, choose, mode, priority, friday, fields, view, controls, opening } = discussion();
  choose(mode, 'CustomHours');
  choose(priority, 'sylvara_first');
  fields.due.value = 'Next opening';
  friday.checked = true;
  fields.start.value = '18:00';
  fields.end.value = '22:00';
  choose(priority, 'team_first');
  assert.equal(fields.due.value, '');
  assert.ok(opening.disabled);
  fields.trigger.value = 'either';
  fields.ring.value = '20 seconds';
  draw();
  assert.match(view.answer.textContent, /busy signal or after 20 seconds/);
  fields.trigger.value = 'busy';
  draw();
  assert.match(view.answer.textContent, /only on a verified busy signal/);
  assert.ok(controls['[data-timer="ring"]'].hidden);
  assert.equal(fields.ring.value, '');
  choose(mode, 'AfterHoursAndOverflow');
  assert.ok(!priority.checked && !friday.checked);
  for (const key of ['start', 'end', 'trigger', 'ring']) assert.equal(fields[key].value, '');
  assert.match(view.check.textContent, /who answers after closing.*staff overflow condition/);
  choose(priority, 'team_first');
  fields.trigger.value = 'busy';
  fields.onCallTrigger.value = 'no_answer';
  fields.onCallRing.value = '30 seconds';
  draw();
  assert.match(view.answer.textContent, /busy signal.*on-call team.*30 seconds/);
  choose(priority, 'sylvara_first');
  assert.equal(fields.trigger.value, 'busy');
  assert.equal(fields.onCallTrigger.value, '');
  assert.equal(fields.onCallRing.value, '');
  assert.doesNotMatch(view.answer.textContent, /on-call team|30 seconds/);
  choose(mode, 'AfterHoursOnly');
  assert.ok(!opening.disabled && !priority.checked);
  assert.equal(fields.trigger.value, '');
});

test('display only exposes projected request fields and expires without navigating to another visit', () => {
  const html = render('display', { request: { ...request, rawEvent: 'arbitrary provider evidence' },
    delivery: { status: 'not_sent', officeRef: 'private reference' }, notice: 'private notice' });
  for (const text of ['Pine &amp; Vale', 'Alex Sample', 'Slow drain', '+12025550109', '12 Example Lane 00010',
    'Routine', 'In service area', 'Call back', 'Office review needed', 'Not sent']) assert.ok(html.includes(text));
  assert.doesNotMatch(html, /private|arbitrary provider|0107|<nav|<form|<button|href=|tel:|mailto:|Operations/);
  assert.match(html, /data-lifetime="72000"/);
  for (const expiresAt of [now, now - 1, null, 'not-an-instant']) {
    const closed = render('display', { visit: { ...visit, expiresAt } });
    assert.match(closed, /No active visit/);
    assert.doesNotMatch(closed, /Pine|Alex|0109|Slow drain|<script\b/i);
  }
});

test('request offers only a host-bound clean display and reminds the operator to keep control', () => {
  const ref = 'b'.repeat(64);
  const html = render('request', { displayRef: ref });
  assert.ok(html.includes('href="' + basePath + '/display/' + ref + '"'));
  assert.match(html, /Keep the iPad with you/);
  assert.match(render('display'), /<body data-display data-lifetime=/);
  for (const bad of [undefined, '', 'latest', ref + '/next', ref + '"']) {
    assert.ok(!render('request', { displayRef: bad }).includes('/display'));
  }
});

// Run the exact CSP-pinned script without network, location or cookie APIs.
// Simulate one partition. Delivery is queued so old tabs can arrive late.
function browser() {
  const channels = new Set();
  const messages = [];
  const records = new Map();
  const storage = {
    get length() { return records.size; },
    key(index) { return [...records.keys()][index] ?? null; },
    getItem(key) { return records.get(key) ?? null; },
    setItem(key, value) { records.set(key, String(value)); },
    removeItem(key) { records.delete(key); },
  };
  class Channel {
    constructor(name) { this.name = name; channels.add(this); }
    close() { channels.delete(this); }
    postMessage(data) { messages.push({ name: this.name, data }); }
  }
  function deliver({ name, data }) {
    for (const channel of channels) if (channel.name === name) channel.onmessage({ data });
  }
  function open(page, options, api = Channel, elapsed = 0) {
    const html = render(page, options);
    const attributes = html.match(/<body([^>]*)>/)[1];
    const dataset = Object.fromEntries([...attributes.matchAll(/data-([a-z-]+)="([^"]+)"/g)]
      .map(([, key, value]) => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), value]));
    const body = { dataset, hidden: attributes.includes(' hidden'), children: [{ textContent: 'Visible visit' }],
      hasAttribute: name => attributes.includes(' ' + name),
      replaceChildren(...items) { this.children = items; }, append(item) { this.children.push(item); } };
    const window = new EventTarget();
    window.localStorage = storage;
    window.performance = { now: typeof elapsed === 'function' ? elapsed : () => elapsed };
    const createElement = tag => Object.assign(new EventTarget(), { tag, append(...items) { this.children = items; },
      replaceChildren(...items) { this.children = items; }, setCustomValidity(message) { this.error = message; } });
    const form = createElement('form');
    const picker = createElement('fieldset');
    const optionsById = new Map([...html.matchAll(/value="([a-z]+)" data-company="([^"]*)"\s+data-services="([^"]+)"(?: data-trade="([a-z_]+)")?/g)]
      .map(([, id, company, services, trade]) => [id, { name: 'preset', dataset: { company: company.replaceAll('&amp;', '&'), services, trade } }]));
    const hint = {}, preview = {}, exclusions = {}, start = {};
    let selected = optionsById.get(/name="preset"[^>]*value="([a-z]+)"[^>]* checked/.exec(html)?.[1]);
    const fields = Object.fromEntries(['companyName', 'services', 'serviceArea', 'hours'].map(name => {
      const value = html.match(new RegExp('name="' + name + '"[^>]*?value="([^"]*)"'))?.[1];
      return [name, Object.assign(createElement('input'), { value, defaultValue: value, parentElement: {} })];
    }));
    form.elements = fields;
    form.querySelector = selector => selector === '[data-picker]' ? picker : selector === '[data-options]' ? hint
      : selector === '[data-preview]' ? preview : selector === '[data-exclusions]' ? exclusions
      : selector === 'button[type=submit]' ? start : selected;
    picker.querySelector = () => picker;
    form.reportValidity = () => Object.values(fields).every(field => !field.error);
    const stop = html.includes('class="stop"') ? createElement('form') : null;
    const document = Object.assign(new EventTarget(), { hidden: false, body, createElement,
      querySelector: selector => selector === 'form[action$="/stop"]' ? stop
        : selector === '[data-business-services]' && html.includes(' data-business-services')
        ? picker : html.includes(' data-setup ') ? form : null });
    const timers = [];
    let clock = now;
    runInNewContext(html.split('<script>')[1].split('</script>')[0], {
      document, window, BroadcastChannel: api,
      setTimeout: (fn, delay) => timers.push({ fn, delay }), Date: { now: () => clock },
    }, { timeout: 1000 });
    return { html, body, timers, fields, picker, hint, preview, exclusions, start, stop,
      notify(key) { window.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea: storage,
        newValue: records.get(key) ?? null })); },
      submit: () => form.dispatchEvent(new Event('submit', { cancelable: true })),
      advance(ms) { clock += ms; },
      edit(name, value) {
        fields[name].value = value;
        const event = new Event('input');
        Object.defineProperty(event, 'target', { value: fields[name] });
        form.dispatchEvent(event);
      },
      select(id) {
        selected = optionsById.get(id);
        const event = new Event('change');
        Object.defineProperty(event, 'target', { value: selected });
        form.dispatchEvent(event);
      },
      choose(index, checked) {
        const box = picker.children[index].children[0];
        assert.equal(box.disabled, false);
        box.checked = checked;
        box.dispatchEvent(new Event('change'));
      },
      hide(hidden = true) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    }, leave: () => window.dispatchEvent(new Event('pagehide')),
    restore: () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })) };
  }
  return { open, messages, deliver, channels, storage, records };
}

test('Lead review exposes only the four approved fields and clears them when hidden or restored', () => {
  const leadReview = { companyName: 'New & "Example"', primaryServiceArea: 'West <District>', hours: '',
    services: 'Repairs, Fixtures', email: 'unrelated@example.invalid' };
  const { open } = browser();
  const page = open('lead-review', { leadReview, proof: 'review-only' });
  assert.equal(tabletHeaders['Cache-Control'], 'private, no-store');
  assert.match(page.html, /data-business-review="[^"]+" hidden/);
  assert.equal(page.body.hidden, false);
  assert.match(page.html, /Review these details with the owner.*selected Lead/);
  assert.match(page.html, /method="post" action="\/server\/demo\/lead-review" autocomplete="off"/);
  assert.match(page.html, /name="proof" value="review-only"/);
  const inputs = [...page.html.matchAll(/<input[^>]+name="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(inputs, ['proof', 'companyName', 'primaryServiceArea', 'hours', 'services']);
  assert.match(page.html, /<label>Company name \(required\)<input required name="companyName" maxlength="200" value="New &amp; &quot;Example&quot;"/);
  assert.match(page.html, /<label>Primary service area<input name="primaryServiceArea" maxlength="2000" value="West &lt;District&gt;"/);
  assert.match(page.html, /<label>Business hours<input name="hours" maxlength="120" value=""/);
  assert.match(page.html, /<label>Services [^<]+<input name="services" maxlength="255" value="Repairs, Fixtures"/);
  assert.doesNotMatch(page.html, /unrelated|Pine|Alex Sample|Harbor|<nav|href=|data-return-to|lead-continue|name="preset"/);
  assert.match(render('lead-review', { leadReview: { companyName: 'Example' } }),
    /name="primaryServiceArea" maxlength="2000" value=""/);
  assert.throws(() => render('lead-review', { leadReview, proof: undefined }));
  assert.throws(() => render('lead-review', { leadReview: { ...leadReview, primaryServiceArea: 'a\nb' } }));
  for (const event of ['hide', 'leave', 'restore']) {
    const tab = open('lead-review', { leadReview });
    tab[event]();
    assert.equal(tab.body.children.length, 1);
    assert.match(tab.body.children[0].textContent, /Review closed/);
  }
});

test('the review picker submits the approved labels exactly as selected', () => {
  const { picker } = browser().open('lead-review', { leadReview: { companyName: 'Example', services: 'Drain Cleaning' },
    serviceChoices: ['Drain Cleaning', 'Fixtures & Faucets'] });
  const value = {};
  picker.querySelector = selector => selector === 'input[name=services]' && value;
  picker.querySelectorAll = selector => selector === 'input:checked' && [{ value: 'Fixtures & Faucets' }];
  picker.dispatchEvent(new Event('change'));
  assert.equal(value.value, 'Fixtures & Faucets');
});

test('business review and preparation clear at the grant deadline, including a slow render', () => {
  const { open } = browser();
  const leadReview = { companyName: 'Example', hours: '', services: '', primaryServiceArea: '' };
  const leadDefaults = { companyName: 'Example', hours: '', services: '', serviceArea: '', preset: '' };
  for (const page of ['lead-review', 'prepare']) {
    const options = { visit: null, leadDefaults, leadReview, leadUntil: now + 2000 };
    for (const leadUntil of [undefined, now]) assert.throws(() => render(page, { ...options, leadUntil }));
    const tab = open(page, options, undefined, 350);
    assert.equal(tab.timers[0].delay, 1650);
    tab.timers[0].fn();
    assert.equal(tab.body.className, 'closed');
    assert.equal(open(page, options, undefined, 2000).body.className, 'closed');
  }
});

test('a hidden Lead setup clears immediately and offers only its original recovery path until expiry', () => {
  const leadDefaults = { companyName: 'Sample LLC', hours: 'Daily', services: 'Drains', serviceArea: '00012', preset: 'drain' };
  for (const leadRef of ['c'.repeat(64), undefined, 'wrong/path']) {
    const tab = browser().open('prepare', { visit: null, leadDefaults, leadRef });
    assert.doesNotMatch(tab.html, /<nav|data-return-to="[^"]*\/prepare"/);
    tab.hide();
    assert.equal(tab.body.className, 'closed');
    assert.doesNotMatch(tab.body.children[0].textContent, /Sample LLC/);
    if (leadRef?.length === 64) {
      assert.equal(tab.body.children[1].textContent, 'Resume setup');
      assert.equal(tab.body.children[1].href, '/server/demo/lead-prepare/' + leadRef);
    } else assert.equal(tab.body.children.length, 1);
    tab.timers[0].fn();
    assert.equal(tab.body.children.length, 1);
  }
});

test('a saved Lead shows a scenario conflict before Start without changing the reviewed services', () => {
  const leadDefaults = { companyName: 'Sample Plumbing', hours: 'Daily', services: 'Drains, Fixtures',
    serviceArea: '00012', preset: 'drain' };
  const page = browser().open('prepare', { visit: null, leadDefaults });
  assert.match(page.html, /aria-describedby="service-hint"/);
  assert.equal(page.start.disabled, false);
  page.select('heater');
  assert.equal(page.start.disabled, true);
  assert.equal(page.fields.services.value, 'Drains, Fixtures');
  assert.match(page.hint.textContent, /needs Water heaters/);
  assert.equal(page.fields.services.error, page.hint.textContent);
  assert.equal(page.submit(), false);
  page.select('drain');
  assert.equal(page.start.disabled, false);
  assert.equal(page.fields.services.error, '');
  for (const invalid of ['Drains, Drains', 'Drains, Cooling', '']) {
    page.edit('services', invalid);
    assert.equal(page.start.disabled, true);
    assert.equal(page.submit(), false);
  }
  page.edit('services', 'Water heaters, Fixtures');
  assert.equal(page.start.disabled, true);
  page.select('heater');
  assert.equal(page.start.disabled, false);
  assert.equal(page.submit(), true);
  assert.equal(leadDefaults.services, 'Drains, Fixtures');
});

test('Lead preparation preserves unknowns and never replaces business details with the selected scenario', () => {
  const leadDefaults = { companyName: '', hours: '', services: '', serviceArea: '', preset: '' };
  const { open } = browser();
  const blank = open('prepare', { visit: null, leadDefaults });
  assert.match(blank.html, /Changes here apply only to this 15-minute demonstration/);
  assert.doesNotMatch(blank.html, /Harbor Plumbing|00010|Mon-Fri|name="preset"[^>]* checked/);
  assert.match(blank.html, /name="preset"[^>]* required/);
  blank.select('drain');
  for (const field of Object.values(blank.fields)) assert.equal(field.value, '');
  const values = { companyName: 'Example Plumbing', hours: 'Daily', services: 'Drains', serviceArea: '00012', preset: 'drain' };
  const setup = open('prepare', { visit: null, leadDefaults: values });
  assert.equal(setup.submit(), true);
  setup.select('heater');
  assert.equal(setup.fields.services.value, 'Drains');
  assert.equal(setup.submit(), false);
  setup.select('drain');
  assert.equal(setup.fields.services.value, 'Drains');
  assert.equal(setup.submit(), true);
  setup.select('cooling');
  assert.match(setup.hint.textContent, /Cooling/);
  for (const [name, field] of Object.entries(setup.fields)) assert.equal(field.value, values[name]);
  assert.equal(setup.submit(), false);
  setup.fields.services.value = 'Cooling, Heating';
  assert.equal(setup.submit(), true);
  setup.hide();
  assert.equal(setup.body.className, 'closed');
  assert.throws(() => render('prepare', { visit: null, leadDefaults: { ...leadDefaults, preset: 'unknown' } }));
});

test('only an active Request may continue to the selected Lead using a separate POST proof', () => {
  const args = { leadProof: 'lead-only', leadReview: { companyName: 'Lead-only details' },
    leadDefaults: { companyName: 'Unrelated setup' } };
  for (const result of [{ request: null, assignment: 'unassigned' }, { request },
    { assignment: 'linked', linkedUntil: now + 500, request }]) {
    const html = render('request', { ...args, ...result });
    assert.match(html, /method="post" action="\/server\/demo\/lead-continue"><input type="hidden" name="proof" value="lead-only">/);
    assert.match(html, /Continue to Free-Test Request/);
    assert.doesNotMatch(html, /Lead-only details|Unrelated setup|href="[^"]*lead/);
  }
  for (const page of ['display', 'operations', 'prepare', 'sample', 'proof']) {
    assert.doesNotMatch(render(page, args), /lead-only|lead-continue|Lead-only details|Unrelated setup|Free-Test Request/);
  }
  for (const patch of [{ visit: null }, { visit: { ...visit, expiresAt: now } }, { leadProof: '' },
    { leadProof: 'private-proof' }, { assignment: 'linked', linkedUntil: now }]) {
    assert.doesNotMatch(render('request', { ...args, ...patch }), /lead-only|lead-continue|Free-Test Request/);
  }
});

test('demo wording is visible before Start without editing the original form values', () => {
  const tab = browser().open('prepare', { visit: null });
  tab.edit('companyName', 'Harbor (Plumbing), LLC');
  tab.edit('hours', '24/7');
  tab.edit('serviceArea', '00010 00011; 00012');
  assert.equal(tab.preview.textContent, 'Demo wording · Harbor Plumbing LLC · 24 hours a day, 7 days a week');
  assert.equal(tab.submit(), true);
  assert.equal(tab.fields.companyName.value, 'Harbor (Plumbing), LLC');
  assert.equal(tab.fields.hours.value, '24/7');
  tab.edit('hours', 'Mon/Wed');
  assert.equal(tab.submit(), false);
  tab.edit('hours', 'Daily');
  tab.edit('companyName', 'Harbor (Plumbing');
  assert.equal(tab.submit(), false);
  assert.equal(tab.preview.textContent, '');
});

test('preparation shows exactly which services are excluded from the selected scenario', () => {
  const { exclusions, choose, select } = browser().open('prepare', { visit: null });
  assert.equal(exclusions.textContent, 'Excluded services · Water heaters');
  choose(1, false);
  assert.equal(exclusions.textContent, 'Excluded services · Fixtures, Water heaters');
  choose(2, true);
  assert.equal(exclusions.textContent, 'Excluded services · Fixtures');
  select('heater');
  assert.equal(exclusions.textContent, 'Excluded services · Fixtures');
  choose(1, true);
  assert.equal(exclusions.textContent, 'Excluded services · None in this scenario');
});

test('switching plumbing scenarios keeps the chosen services without adding defaults to a corrected visit', () => {
  const { fields, picker, select, choose, submit } = browser().open('prepare', { visit: null });
  const boxes = () => picker.children.map(label => label.children[0]);
  select('heater');
  assert.equal(fields.services.value, 'Water heaters, Fixtures');
  select('drain');
  choose(1, false);
  choose(2, true);
  select('heater');
  assert.equal(fields.services.value, 'Water heaters, Drains');
  assert.deepEqual(boxes().map(box => box.checked), [true, false, true]);
  assert.equal(boxes()[0].disabled, true);
  select('drain');
  assert.equal(fields.services.value, 'Drains, Water heaters');
  choose(2, false);
  select('heater');
  assert.ok(boxes()[0].checked && boxes()[0].disabled);
  assert.ok(fields.services.value.includes('Water heaters'));
  // A forced choice in the other scenario never changes an explicit deselection.
  select('drain');
  assert.equal(fields.services.value, 'Drains');
  assert.equal(submit(), true);
  select('cooling');
  assert.equal(fields.services.value, 'Cooling, Heating');
  select('drain');
  assert.equal(fields.services.value, 'Drains, Fixtures');
});

test('editing Fixtures while another service is required preserves an earlier exclusion', () => {
  for (const [first, other, required, excluded] of [
    ['drain', 'heater', 'Drains', 'Water heaters'],
    ['heater', 'drain', 'Water heaters', 'Drains'],
  ]) {
    const { fields, picker, select, choose, submit } = browser().open('prepare', { visit: null });
    select(first);
    choose(2, true);
    choose(2, false);
    select(other);
    assert.equal(fields.services.value, [excluded, 'Fixtures', required].join(', '));
    choose(1, false);
    assert.equal(fields.services.value, [excluded, required].join(', '));
    assert.equal(submit(), true);
    select(first);
    assert.equal(fields.services.value, required);
    assert.deepEqual(picker.children.map(label => label.children[0].checked), [true, false, false]);
    assert.equal(submit(), true);
    choose(2, true);
    select(other);
    select(first);
    assert.equal(fields.services.value, [required, excluded].join(', '));
  }
});

test('the live setup script offers only matching services and catches bad ZIPs before POST', () => {
  const { fields, picker, submit, select } = browser().open('prepare', { visit: null, request: null });
  assert.equal(fields.services.value, 'Drains, Fixtures');
  assert.equal(fields.services.type, 'hidden');
  assert.equal(picker.hidden, false);
  const toggle = index => {
    const input = picker.children[index].children[0];
    input.checked = !input.checked;
    input.dispatchEvent(new Event('change'));
  };
  assert.equal(picker.children[0].children[0].disabled, true);
  toggle(1);
  toggle(2);
  assert.equal(fields.services.value, 'Drains, Water heaters');
  select('cooling');
  assert.equal(fields.companyName.value, 'Meadow Heating & Air');
  assert.equal(fields.services.value, 'Cooling, Heating');
  assert.equal(picker.children.length, 2);
  fields.companyName.value = 'Custom Example';
  select('garage');
  assert.equal(fields.companyName.value, 'Custom Example');
  assert.equal(fields.services.value, 'Garage doors, Springs');
  select('heater');
  assert.equal(fields.services.value, 'Water heaters, Fixtures');
  assert.equal(submit(), true);
  for (const value of ['00010, 00010', '00010,', '1234', '1x000', Array.from({ length: 33 }, (_, i) => i + 10000).join(',')]) {
    fields.serviceArea.value = value;
    assert.equal(submit(), false);
  }
  fields.serviceArea.value = '00011, 00010';
  assert.equal(submit(), true);
});

test('practice prompts use the frozen scenario only on an unassigned operator request', () => {
  const args = { visit: { ...visit, preset: 'drain' }, assignment: 'unassigned', request: null };
  const guide = render('request', args);
  assert.match(guide, /No verified request[\s\S]*Practice script · Slow drain/);
  assert.match(guide, /kitchen sink drains slowly/);
  assert.match(guide, /Sample City 00010/);
  assert.match(guide, /555-0107[\s\S]*555-0109/);
  for (const html of [render('display', args), render('operations', args), render('request', { ...args, request }),
    render('request', { ...args, assignment: 'held' }), render('request', { ...args, assignment: 'waiting' }),
    render('request', { ...args, visit: { ...visit, preset: 'cooling' } })]) {
    assert.doesNotMatch(html, /Practice script|555-0107|Casey Example|Fiction Lane/);
  }
});

test('the same predecessor in practice and direct visits cannot clear the other tab', () => {
  for (const refreshOnly of [true, false]) {
    const { open, messages, deliver } = browser();
    const revision = 'a'.repeat(64);
    const current = open('display', { visitRevision: revision, refreshOnly });
    const other = open('display', { visitRevision: revision, refreshOnly: !refreshOnly });
    open('request', { previousRevision: revision, visitRevision: 'b'.repeat(64), refreshOnly });
    assert.equal(messages.length, 1);
    deliver(messages[0]);
    assert.equal(current.body.className, 'closed');
    assert.equal(other.body.children[0].textContent, 'Visible visit');
  }
});

test('a delayed direct response cannot reveal A after its Stop broadcast or clear B', () => {
  const { open, messages, deliver, records } = browser();
  const a = 'a'.repeat(64), stop = 'b'.repeat(64), b = 'c'.repeat(64);
  const args = { refreshOnly: true, visitRevision: a };
  open('prepare', { ...args, visit: null, closed: 'stopped', visitRevision: stop, previousRevision: a });
  deliver(messages[0]); // The server finished A before Stop, but its browser script has not started.
  const next = open('request', { ...args, visitRevision: b, previousRevision: stop });
  for (const page of ['display', 'request', 'operations', 'prepare']) {
    const late = open(page, args, null, 1000);
    assert.equal(late.body.className, 'closed');
    assert.match(late.body.children[0].textContent, /^Visit changed/);
    if (page === 'display') assert.equal(late.body.children.length, 1);
  }
  assert.equal(next.body.children[0].textContent, 'Visible visit');
  assert.equal(open('display', { visitRevision: a }).body.children[0].textContent, 'Visible visit');
  assert.equal(records.size, 2);
  for (const [key, value] of records) {
    assert.ok(messages.some(message => key === message.name.replace('sylvara-visit-', 'sylvara-direct-clear:')));
    assert.ok(![a, b, stop, 'Pine', 'private-proof', basePath].some(text => key.includes(text)));
    assert.equal(value, String(now + 15 * 60000));
  }
});

test('direct storage events clear only their visit and prune only expired direct markers', () => {
  const { open, records } = browser();
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const old = open('display', { refreshOnly: true, visitRevision: a }, null);
  const other = open('display', { refreshOnly: true, visitRevision: b }, null);
  open('request', { refreshOnly: true, previousRevision: a, visitRevision: b }, null);
  const [key] = records.keys();
  old.notify(key);
  other.notify(key);
  assert.equal(old.body.className, 'closed');
  assert.equal(other.body.children[0].textContent, 'Visible visit');
  records.set(key, String(now - 1));
  records.set('unrelated', '1');
  open('display', { refreshOnly: true, visitRevision: b }, null);
  assert.deepEqual([...records], [['unrelated', '1']]);
});

test('a repeated direct check keeps the original marker deadline and malformed state cannot disable Stop', () => {
  const { open, records } = browser();
  const a = 'a'.repeat(64);
  const next = { refreshOnly: true, previousRevision: a, visitRevision: 'b'.repeat(64) };
  open('request', next);
  const [key] = records.keys();
  records.set(key, String(now + 1500));
  open('operations', next);
  assert.equal(records.get(key), String(now + 1500));
  records.set(key, 'unknown');
  const held = open('request', { refreshOnly: true, visitRevision: a });
  assert.equal(held.body.className, 'closed');
  assert.ok(held.stop && held.body.children.includes(held.stop));
});

test('unknown direct storage freshness hides details and preserves only safe operator recovery and Stop', () => {
  for (const method of ['getItem', 'setItem', 'removeItem']) {
    const { open, storage, messages, deliver } = browser();
    storage[method] = () => { throw new Error('unavailable'); };
    const args = { refreshOnly: true, visitRevision: 'a'.repeat(64) };
    for (const page of ['display', 'request', 'operations', 'prepare']) {
      const tab = open(page, args);
      assert.equal(tab.body.className, 'closed');
      assert.ok(!tab.body.children.some(child => child.textContent === 'Visible visit'));
      if (page === 'display') assert.equal(tab.body.children.length, 1);
      else assert.ok(tab.stop && tab.body.children.includes(tab.stop));
      tab.hide();
      assert.ok(!tab.body.children.includes(tab.stop));
    }
    const current = open('request', args);
    open('prepare', { ...args, visit: null, closed: 'stopped', previousRevision: args.visitRevision,
      visitRevision: 'b'.repeat(64) });
    deliver(messages[0]);
    assert.match(current.body.children[0].textContent, /^Visit changed/);
    assert.ok(!current.body.children.includes(current.stop));
    assert.equal(open('display', { visitRevision: args.visitRevision }).body.children[0].textContent, 'Visible visit');
  }
});

test('a confirmed stop clears visible tabs for that visit only, including Clean display', () => {
  const { open, messages, deliver, channels } = browser();
  const a = 'a'.repeat(64), stop = 'b'.repeat(64), b = 'c'.repeat(64);
  const old = ['prepare', 'request', 'operations', 'display'].map(page => open(page, { visitRevision: a }));
  const setup = open('prepare', { visit: null, closed: 'stopped', visitRevision: stop, previousRevision: a });
  const next = open('request', { visitRevision: b, previousRevision: stop });
  const clean = open('display', { visitRevision: b, previousRevision: stop });
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.equal(message.data, 'clear');
    assert.match(message.name, /^sylvara-visit-[a-f0-9]{64}$/);
    assert.ok(![a, b, stop, 'private-proof', 'Pine', 'Alex'].some(value => message.name.includes(value)));
  }
  assert.ok(old.every(tab => !tab.html.includes(a)));
  assert.doesNotMatch(clean.html, /data-return-to|data-clear=|<nav|href=/);
  deliver({ ...messages[0], data: { clear: true, action: 'start' } });
  assert.ok(old.every(tab => tab.body.children[0].textContent === 'Visible visit'));
  deliver(messages[1]); // the replacement reaches the stale setup first
  assert.equal(setup.body.children[0].textContent, 'Visit changed.');
  deliver(messages[0]);
  for (const tab of old) {
    assert.equal(tab.body.className, 'closed');
    assert.match(tab.body.children[0].textContent, /^Visit changed/);
  }
  assert.equal(old.at(-1).body.children.length, 1);
  assert.equal(old[0].body.children[1].href, basePath + '/prepare');
  assert.equal(next.body.children[0].textContent, 'Visible visit');
  assert.equal(clean.body.children[0].textContent, 'Visible visit');
  assert.equal(channels.size, 2);
  assert.equal(messages.length, 2);
});

test('replacement, same-visit refresh and an unconfirmed closure have distinct effects', () => {
  const { open, messages, deliver } = browser();
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const active = open('display', { visitRevision: a });
  open('prepare', { visit: null, previousRevision: a, visitRevision: b });
  open('request', { previousRevision: a, visitRevision: a });
  assert.equal(messages.length, 0);
  const replacement = open('request', { previousRevision: a, visitRevision: b });
  deliver(messages[0]);
  assert.equal(active.body.className, 'closed');
  assert.equal(replacement.body.children[0].textContent, 'Visible visit');
});

test('a Stop recovered on Request or Operations clears the original display even if a new visit opens first', () => {
  const original = 'a'.repeat(64), stop = 'b'.repeat(64), next = 'c'.repeat(64);
  const recovery = { visit: null, request: null, closed: 'stopped', visitRevision: stop, previousRevision: original };
  for (const page of ['request', 'operations']) {
    const { open, deliver, messages, channels } = browser();
    const old = open('display', { visitRevision: original });
    const recovered = open(page, recovery);
    assert.match(recovered.html, /No active visit/);
    assert.equal(messages.length, 1);
    assert.equal(channels.size, 1); // Recovery only broadcasts, with no retained listener.
    const fresh = open('display', { visitRevision: next, previousRevision: stop });
    deliver(messages[0]);
    assert.match(old.body.children[0].textContent, /^Visit changed/);
    assert.equal(fresh.body.children[0].textContent, 'Visible visit');
    assert.equal(messages.length, 1);
    for (const api of [null, class Disabled { constructor() { throw new Error('unavailable'); } }]) {
      assert.match(open(page, recovery, api).html, /No active visit/);
    }
    for (const patch of [{ closed: undefined }, { closed: 'expired' }, { previousRevision: undefined },
      { visitRevision: undefined }, { visitRevision: original }]) {
      assert.doesNotMatch(render(page, { ...recovery, ...patch }), /data-clear=|<script\b/i);
    }
  }
  for (const page of ['display', 'proof', 'sample']) assert.doesNotMatch(render(page, recovery), /data-clear=|<script\b/i);
});

test('hidden, restored and expired screens stay cleared without messaging APIs or background reads', () => {
  for (const api of [null, class Disabled { constructor() { throw new Error('unavailable'); } }]) {
    const { open } = browser();
    for (const page of ['prepare', 'operations', 'request', 'display']) {
      const options = { visitRevision: 'a'.repeat(64) };
      const tab = open(page, options, api);
      tab.hide();
      tab.hide(false);
      tab.restore();
      assert.equal(tab.body.className, 'closed');
      assert.equal(tab.body.children.length, page === 'display' ? 1 : 2);
      if (page !== 'display') assert.equal(tab.body.children[1].href, basePath + '/prepare');
      const cached = open(page, options, api);
      cached.leave();
      cached.restore();
      assert.equal(cached.body.className, 'closed');
      const expired = open(page, options, api);
      assert.deepEqual(expired.timers.map(t => t.delay), [72000]);
      expired.timers[0].fn();
      assert.match(expired.body.children[0].textContent, /^Visit expired/);
    }
    const form = open('prepare', { visit: null, visitRevision: 'a'.repeat(64) }, api);
    form.restore();
    assert.equal(form.body.className, 'closed');
  }
});

test('unlinked visits start hidden without JavaScript and spend navigation time before appearing', () => {
  const { open } = browser();
  const options = { visit: { ...visit, expiresAt: now + 500 }, request: null, assignment: 'unassigned' };
  for (const page of ['prepare', 'operations', 'request', 'display']) {
    assert.match(render(page, options), /<body[^>]*data-lifetime="500" hidden/);
    const visible = open(page, options, null, 100.1);
    assert.equal(visible.body.hidden, false);
    assert.deepEqual(visible.timers.map(timer => timer.delay), [399]);
    const expired = open(page, options, null, 1000);
    assert.equal(expired.body.hidden, false);
    assert.match(expired.body.children[0].textContent, /^Visit expired/);
    assert.equal(expired.timers.length, 0);
  }
  assert.doesNotMatch(render('prepare', { visit: null }), /<body[^>]* hidden/);
});

test('missing or invalid elapsed time cannot reveal linked or unlinked private details', () => {
  const { open } = browser();
  for (const elapsed of [NaN, Infinity, -1, '0', null, () => undefined, () => { throw new Error('clock unavailable'); }]) {
    for (const options of [{ assignment: 'linked', linkedUntil: now + 5000 }, { assignment: 'unassigned', request: null }]) {
      const tab = open('display', options, null, elapsed);
      assert.equal(tab.body.hidden, false);
      assert.match(tab.body.children[0].textContent, /expired/);
      assert.equal(tab.timers.length, 0);
    }
  }
});

test('operator shows the earlier test link deadline while the longer visit stays available to manage', () => {
  const linkedUntil = now + 5000;
  const early = /Link expires [^<]*12:00:05\s*PM\s*CST/;
  const later = /12:01:12\s*PM\s*CST/;
  for (const assignment of ['waiting', 'linked', 'end_reported', 'outcome_review', 'declined', 'no_consent']) {
    const options = { linkedUntil, assignment, refreshOnly: true, request: assignment === 'linked' ? request : null };
    for (const page of ['request', 'operations']) {
      const html = render(page, options);
      assert.ok(early.test(html), page + ' ' + assignment);
      assert.ok(!later.test(html));
      assert.ok(html.includes('Stop visit'));
    }
    assert.doesNotMatch(render('display', options), /Link expires|Visit ends|12:00:05|12:01:12/);
  }
  for (const html of [render('prepare'), render('request', { assignment: 'unassigned' }),
    render('operations', { assignment: 'linked', linkedUntil: visit.expiresAt })]) {
    assert.ok(later.test(html));
    assert.doesNotMatch(html, /Link expires/);
  }
});

test('linked views expire at the telephone deadline including page load time', () => {
  const linkedUntil = now + 5000;
  const { open } = browser();
  for (const page of ['request', 'operations', 'display']) {
    const options = { linkedUntil, assignment: 'linked' };
    const tab = open(page, options, null, 1200.1);
    assert.match(tab.html, /data-lifetime="5000" data-linked hidden/);
    assert.equal(tab.body.hidden, false);
    assert.deepEqual(tab.timers.map(timer => timer.delay), [3799]);
    tab.timers[0].fn();
    assert.match(tab.body.children[0].textContent, /^Request view expired/);
    if (page === 'display') assert.equal(tab.body.children.length, 1);
    if (page === 'operations') assert.equal(tab.body.children[1].href, basePath + '/prepare');
    const stale = open(page, options, null, 5000);
    assert.equal(stale.body.className, 'closed');
    assert.equal(stale.body.hidden, false);
    assert.equal(stale.timers.length, 0);
    for (const bad of [undefined, now, visit.expiresAt + 1]) {
      assert.doesNotMatch(render(page, { ...options, linkedUntil: bad }), /Pine|Alex|0109|data-lifetime/);
    }
  }
  const setup = open('prepare', { assignment: 'linked', linkedUntil }, null, 5000);
  assert.deepEqual(setup.timers.map(timer => timer.delay), [67000]);
});

test('Request expires to a manual visit check, discarding any pending assignment, result or receipt action', () => {
  const { open } = browser();
  const managePath = '/manage/' + 'b'.repeat(64);
  const checkRef = 'c'.repeat(64), linkedUntil = now + 5000;
  for (const state of [
    { assignment: 'unassigned', request: null },
    { assignment: 'unassigned', request: null, hasReader: true, assignmentPath: '/request/' + 'a'.repeat(64) },
    { assignment: 'waiting', linkedUntil, checkRef, request: null },
    { assignment: 'linked', linkedUntil, checkRef, receiptRef: 'd'.repeat(64), delivery: { status: 'pending' } },
  ]) {
    const options = { ...state, managePath };
    for (const hidden of [false, true]) {
      const tab = open('request', options);
      assert.match(tab.html, state.linkedUntil ? /Link expires [^<]*12:00:05/ : /Visit ends [^<]*12:01:12/);
      assert.match(tab.html, /action="\/server\/demo\/stop"><input type="hidden" name="proof" value="private-proof">/);
      assert.ok(tab.html.includes('href="' + basePath + managePath + '">Manage visit</a>'));
      if (hidden) {
        tab.hide();
        if (state.checkRef) assert.match(tab.body.children[1].href, /check-request/);
        if (state.assignmentPath) assert.equal(tab.body.children[1].href, basePath + state.assignmentPath);
      }
      if (hidden) tab.advance(tab.timers[0].delay);
      else tab.timers[0].fn();
      tab.restore();
      assert.equal(tab.body.children.length, 2);
      assert.match(tab.body.children[0].textContent, state.linkedUntil ? /still needs to be stopped/ : /^Visit expired/);
      assert.equal(tab.body.children[1].textContent, 'Open Prepare');
      assert.equal(tab.body.children[1].href, basePath + managePath);
    }
    const clean = open('display', options);
    assert.doesNotMatch(clean.html, /data-manage|\/manage\/|Visit ends|Link expires|Stop visit|private-proof|<form|<a /);
    clean.hide();
    clean.timers[0].fn();
    assert.equal(clean.body.children.length, 1);
    assert.doesNotMatch(clean.body.children[0].textContent, /stopped|Prepare/);
  }
});

test('operator re-entry without tab messaging keeps visit links and leaves the sample independent', () => {
  const { open } = browser();
  const visitPaths = { prepare: '/manage/' + 'a'.repeat(64), request: '/request/' + 'b'.repeat(64),
    operations: '/operations/' + 'c'.repeat(64), proof: '/proof/' + 'd'.repeat(64) };
  const options = { visitPaths, assignment: 'linked', linkedUntil: now + 5000 };
  for (const page of ['prepare', 'operations', 'request']) {
    const tab = open(page, options, null);
    assert.doesNotMatch(tab.html, /href="[^"]*\/(?:prepare|request|operations|proof)"/);
    assert.ok(tab.html.includes('href="' + basePath + '/sample"'));
    tab.leave();
    tab.restore();
    assert.equal(tab.body.children[1].href, basePath + visitPaths.prepare);
    tab.timers[0].fn();
    assert.equal(tab.body.children[1].href, basePath + visitPaths.prepare);
  }
  for (const page of ['display', 'sample']) {
    assert.doesNotMatch(render(page, options), /data-manage|data-return-to|href=|<nav|<form/);
  }
  for (const request of [undefined, '/request', visitPaths.operations, visitPaths.request + '?x', 'https://example.invalid']) {
    assert.throws(() => render('operations', { visitPaths: { ...visitPaths, request } }), /unavailable/);
  }
});

test('Check assignment is a visit-specific manual action on the active connected operator screen only', () => {
  const path = '/request/' + 'd'.repeat(64);
  const options = { assignment: 'unassigned', request: null, hasReader: true, assignmentPath: path };
  const tab = browser().open('request', options);
  assert.ok(tab.html.includes('href="' + basePath + path + '">Check assignment</a>'));
  assert.doesNotMatch(tab.html, /check-inbox|check-request|fetch\(|setInterval\(|http-equiv="refresh"/);
  tab.hide();
  tab.restore();
  assert.equal(tab.body.children[1].href, basePath + path);
  for (const page of ['display', 'prepare', 'operations', 'sample', 'proof']) {
    const html = render(page, options);
    assert.ok(!html.includes(path) && !html.includes('Check assignment'));
  }
  for (const changes of [{ hasReader: false }, { request }, { visit: null }, { assignment: 'held' },
    { visit: { ...visit, expiresAt: now } }, { assignmentPath: 'https://example.invalid' },
    { assignmentPath: path + '?visit=last' }, { assignmentPath: '/request' }]) {
    assert.doesNotMatch(render('request', { ...options, ...changes }), /Check assignment/);
  }
});

test('the unassigned clean view explains a practice setup and never shows operator controls', () => {
  const unassigned = { assignment: 'unassigned', request: null };
  const display = render('display', unassigned);
  assert.match(display, /Fictional details only\. Telephone routing is off\./);
  assert.match(display, /Practice setup only[\s\S]*verified call/);
  assert.doesNotMatch(display, /No verified request|No telephone assignment|<form|href=|<nav|<button/);
  for (const page of ['request', 'operations']) {
    assert.match(render(page, unassigned), /Telephone routing is off/);
    assert.match(render(page, { ...unassigned, hasReader: true }), /Telephone routing is off/);
  }
  assert.match(render('prepare', { request: null }), /Telephone routing is off/);
  assert.doesNotMatch(render('prepare', { request: null, hasReader: true }), /Telephone routing is/);
});

test('only Operations measures hang-up to demo mailbox independently of send confirmation', () => {
  const hangupAt = now - 65_000;
  const base = { assignment: 'linked', linkedUntil: now + 5000, hangupAt,
    request: { ...request, confirmedAt: hangupAt - 1000, callbackConfirmed: true } };
  for (const ms of [0, 60_000, 60_001]) {
    const delivery = { aliasOnly: true, status: 'uncertain', sylvaraObservedAt: hangupAt + ms };
    const linked = { ...base, delivery };
    const label = 'Hang-up to demo mailbox</dt><dd>' + (ms / 1000).toFixed(3) + ' s';
    const html = render('operations', linked);
    assert.ok(html.includes(label));
    assert.match(html, /Office inbox receipt<\/dt><dd>Unverified/);
    assert.match(html, /Office acknowledgment<\/dt><dd>Unconfirmed/);
    assert.doesNotMatch(html, /Hang-up to inbox/);
    for (const page of ['request', 'display', 'prepare', 'sample', 'proof']) {
      assert.doesNotMatch(render(page, linked), /Hang-up to demo mailbox/);
    }
    assert.doesNotMatch(render('operations', { ...linked, hangupAt: undefined }), /Hang-up to demo mailbox/);
  }
  for (const sylvaraObservedAt of [hangupAt - 1, now + 1, undefined]) {
    const delivery = { aliasOnly: true, status: 'pending', sylvaraObservedAt };
    assert.doesNotMatch(render('operations', { ...base, delivery }), /Hang-up to demo mailbox/);
  }
});

test('a missing alias checkpoint permits only a same-visit read on a confirmed internal request', () => {
  const options = { assignment: 'linked', linkedUntil: now + 5000, checkRef: 'd'.repeat(64),
    request: { ...request, action: 'internal_review', callbackConfirmed: true, confirmedAt: now - 2000 },
    delivery: { status: 'held', aliasCheckpointMissing: true } };
  assert.match(render('request', options), /Check for update/);
  for (const page of ['display', 'operations', 'proof', 'sample']) {
    assert.doesNotMatch(render(page, options), /check-request|check-inbox|Check for update/);
  }
  for (const change of [{ assignment: 'held' }, { linkedUntil: now }, { checkRef: undefined },
    { request: { ...options.request, action: 'outside_scope' } },
    { request: { ...options.request, callbackConfirmed: false } },
    { delivery: { status: 'held' } }, { delivery: { ...options.delivery, receivedAt: now } }]) {
    assert.doesNotMatch(render('request', { ...options, ...change }), /check-request|check-inbox|Check for update/);
  }
});

test('a direct result keeps Stop and its read-only controls ahead of long request details', () => {
  const linked = { refreshOnly: true, assignment: 'linked', linkedUntil: now + 5000,
    displayRef: 'c'.repeat(64), checkRef: 'd'.repeat(64),
    request: { ...request, confirmedAt: now - 2000, callbackConfirmed: true } };
  for (const delivery of [{ status: 'not_sent' }, { status: 'uncertain', aliasOnly: true },
    { status: 'accepted', aliasOnly: true, providerAcceptedAt: now - 500, sylvaraObservedAt: now }]) {
    const view = { ...linked, delivery };
    const html = render('request', view);
    const panel = html.indexOf('<div class="eyebrow">Service request</div>');
    assert.ok(panel > 0);
    for (const label of ['>Stop visit', '>Clean display', '>Manage visit', '>Link expires']) {
      assert.equal(html.split(label).length, 2, label);
      assert.ok(html.indexOf(label) < panel, label);
    }
    assert.equal(html.includes('Check for update'), delivery.status === 'uncertain');
    if (delivery.status === 'uncertain') assert.ok(html.indexOf('Check for update') < panel);
    assert.deepEqual(html.match(/<form[^>]*>/g), ['<form method="post" action="' + basePath + '/stop">']);
    assert.doesNotMatch(render('display', view), /<form|Check for update|Stop visit|Manage visit|Clean display/);
    assert.doesNotMatch(render('request', { ...view, linkedUntil: now }), /<form|Check for update|Stop visit|Clean display/);
  }
});

test('only the current linked request can show a demo mailbox observation or request a stored update', () => {
  const checkRef = 'd'.repeat(64);
  const options = { assignment: 'linked', linkedUntil: now + 5000, checkRef, receiptRef: 'e'.repeat(64),
    request: { ...request, confirmedAt: now - 2000, callbackConfirmed: true }, hangupAt: now - 1000 };
  for (const status of ['pending', 'uncertain', 'accepted']) {
    const pending = { ...options, delivery: { aliasOnly: true, status,
      ...(status === 'accepted' && { providerAcceptedAt: now }) } };
    const page = render('request', pending);
    assert.ok(page.includes('href="' + basePath + '/check-request/' + checkRef + '">Check for update</a>'));
    assert.doesNotMatch(page, /Received by Sylvara|check-inbox|check-office|fetch\(|setInterval\(/);
    assert.deepEqual(page.match(/<form[^>]*>/g), ['<form method="post" action="' + basePath + '/stop">']);
    const waiting = render('display', pending);
    for (const view of [page, waiting, render('operations', pending)]) {
      assert.match(view, /Demo mailbox<\/dt><dd>Awaiting receipt as of [^<]*12:00:00/);
      assert.match(view, /Office inbox receipt<\/dt><dd>Unverified/);
      assert.doesNotMatch(view, /<dt>Inbox receipt|Received by Sylvara/);
    }
    assert.doesNotMatch(waiting, /Received by Sylvara|Do not resend|original message|Check for update/);
    assert.doesNotMatch(render('request', { ...pending, checkRef: undefined }), /Check for update|check-inbox/);
    const closed = { ...pending, request: { ...pending.request, confirmedAt: now - 65_000 },
      hangupAt: now - 61_000, delivery: { ...pending.delivery, aliasWindowClosed: true } };
    const conflict = { ...closed, delivery: { ...closed.delivery, sylvaraObservedAt: now - 1000 } };
    assert.doesNotMatch(render('request', conflict), /Demo mailbox window closed|Received by Sylvara/);
    for (const view of ['request', 'operations']) {
      const html = render(view, closed);
      assert.match(html, /Demo mailbox window closed\. Review the original message\. Do not resend\./);
      assert.equal(html.match(/Do not resend/g).length, 1);
      assert.match(html, /Office inbox receipt<\/dt><dd>Unverified/);
      assert.doesNotMatch(html, /Awaiting receipt|<dt>Inbox receipt/);
      assert.match(html, /Office acknowledgment<\/dt><dd>Unconfirmed/);
      assert.doesNotMatch(html, /Check for update|Received by Sylvara|Inbox check window closed|check-request|check-inbox|check-office/);
    }
    const expired = render('display', closed);
    assert.match(expired, /Demo mailbox<\/dt><dd>Receipt window closed/);
    assert.doesNotMatch(expired, /Received by Sylvara|Do not resend|original message|check-request|check-inbox|check-office/);
    const observed = { ...pending, delivery: { ...pending.delivery, sylvaraObservedAt: now - 1000 } };
    for (const view of ['request', 'operations', 'display']) {
      const html = render(view, observed);
      assert.match(html, /Received by Sylvara<\/dt><dd>[^<]*11:59:59[^<]* · Demo mailbox only/);
      assert.doesNotMatch(html, /check-inbox|check-office|check-request|Verified ·|Acknowledged ·|Hang-up to inbox/);
      assert.match(html, /Office inbox receipt<\/dt><dd>Unverified/);
      assert.doesNotMatch(html, /Awaiting receipt|<dt>Inbox receipt/);
      if (view === 'display') {
        assert.match(html, /Office acknowledgment<\/dt><dd>Unconfirmed/);
        assert.match(html, /Human follow-up<\/dt><dd>Unverified/);
        assert.doesNotMatch(html, /Do not resend|original message|Awaiting receipt|<nav|<form|href=/);
      } else if (status !== 'accepted') assert.match(html, /Do not resend/);
      if (view !== 'request') assert.doesNotMatch(render(view, pending), /Check for update|check-inbox|check-request/);
    }
    for (const view of ['proof', 'prepare', 'sample']) {
      assert.doesNotMatch(render(view, observed), /Received by Sylvara|Demo mailbox only|Check for update/);
    }
    for (const assignment of ['unassigned', 'waiting', 'held', undefined]) {
      assert.doesNotMatch(render('request', { ...observed, assignment }), /Received by Sylvara|Demo mailbox only|Check for update/);
    }
  }
});

test('Back after a signed demo arrival restores only the cleared operator page and an explicit Prepare link', () => {
  const { open } = browser();
  const options = { assignment: 'linked', linkedUntil: now + 5000, checkRef: 'a'.repeat(64),
    request: { ...request, confirmedAt: now - 2000, callbackConfirmed: true }, hangupAt: now - 1000,
    delivery: { aliasOnly: true, status: 'uncertain', sylvaraObservedAt: now - 500 } };
  const operator = open('request', options);
  operator.leave();
  const clean = open('display', options);
  clean.leave();
  operator.restore();
  assert.equal(operator.body.children.length, 2);
  assert.equal(operator.body.children[0].textContent, 'Visit hidden.');
  assert.equal(operator.body.children[1].textContent, 'Open Prepare');
  assert.equal(operator.body.children[1].href, basePath + '/prepare');
  assert.doesNotMatch(operator.html, /check-request|check-inbox|check-office|fetch\(|location\./);
  clean.restore();
  assert.equal(clean.body.children.length, 1);
  assert.equal(clean.body.children[0].textContent, 'Visit hidden. Use Back to return.');
  assert.doesNotMatch(clean.html, /data-return-to|href=|<form|<button/);
});

test('only a linked Request offers a waiting GET or separate pending receipt POST', () => {
  const checkRef = 'd'.repeat(64);
  const receiptRef = 'e'.repeat(64);
  const waiting = { checkRef, linkedUntil: now + 5000, assignment: 'waiting', request: null };
  const pending = { checkRef, receiptRef, linkedUntil: now + 5000, assignment: 'linked', delivery: { status: 'pending' } };
  const href = 'href="' + basePath + '/check-request/' + checkRef + '">';
  assert.ok(render('request', waiting).includes(href + 'Check for request</a>'));
  for (const status of ['pending', 'accepted', 'uncertain']) {
    const html = render('request', { ...pending, delivery: { status } });
    assert.ok(html.includes('method="post" action="' + basePath + '/check-inbox"'));
    assert.ok(html.includes('name="proof" value="' + receiptRef + '"'));
    assert.match(html, /<button type="submit">Check inbox receipt<\/button>/);
    assert.ok(!html.includes('/check-request/' + receiptRef));
    const closed = render('request', { ...pending, delivery: { status, receiptCheckClosed: true } });
    assert.doesNotMatch(closed, /check-request|Check inbox receipt/);
    assert.match(closed, /Inbox check window closed\. Review the original message\. Do not resend\./);
    assert.equal(closed.match(/Do not resend/g).length, 1);
    assert.doesNotMatch(html, /Check for request|href="[^"]*check-inbox|fetch\(|setInterval\(|http-equiv="refresh"/);
  }
  for (const ref of [undefined, checkRef, 'bad', receiptRef + '/other']) {
    assert.doesNotMatch(render('request', { ...pending, receiptRef: ref }), /check-request|Check inbox receipt/);
  }
  for (const options of [waiting, pending]) {
    const tab = browser().open('request', options);
    tab.hide();
    assert.equal(tab.body.children[1].href, basePath + '/check-request/' + checkRef);
    for (const page of ['request', 'display', 'operations']) {
      assert.doesNotMatch(render(page, options), /Telephone routing is|Practice setup only/);
    }
    for (const page of ['display', 'operations', 'proof', 'sample', 'prepare']) {
      assert.doesNotMatch(render(page, options), /Check for request|Check inbox receipt|check-request/);
    }
    for (const ref of [undefined, '', 'latest', checkRef + '/next', checkRef + '"']) {
      assert.doesNotMatch(render('request', { ...options, checkRef: ref }), /check-request/);
    }
    for (const assignment of ['held', 'unassigned', undefined]) {
      assert.doesNotMatch(render('request', { ...options, assignment }), /check-request/);
    }
  }
  for (const delivery of [{ status: 'accepted', receivedAt: now }, { status: 'pending', acknowledgedAt: now },
    { status: 'sent' }, { status: 'failed' }, { status: 'not_sent' }, { status: 'held' }, undefined]) {
    const settled = browser().open('request', { ...pending, delivery });
    assert.doesNotMatch(settled.html, /check-request|check-inbox/);
    settled.hide();
    settled.restore();
    assert.equal(settled.body.children.length, 2);
    assert.equal(settled.body.children[0].href, undefined);
    assert.equal(settled.body.children[1].href, basePath + '/prepare');
  }
  assert.doesNotMatch(render('request', { ...waiting, request }), /check-request/);
  assert.doesNotMatch(render('request', { ...pending, request: null }), /check-request/);
});

test('standalone proof and sample never get substituted for missing visit evidence', () => {
  const proof = render('proof');
  assert.match(proof, /Synthetic data[\s\S]*Storage proof[\s\S]*Alex Sample/);
  assert.match(proof, /Example callback<\/dt><dd>\+12025550109/);
  assert.doesNotMatch(proof, /Confirmed callback|0107|private-proof|Pine|data-lifetime|<form/);
  const sample = render('sample', { notice: 'private notice' });
  assert.match(sample, /Sample Seven-Day Report[\s\S]*Illustrative figures only/);
  assert.doesNotMatch(sample, /Pine|Alex|private|0109|data-lifetime|<script\b|<form/i);
  assert.match(render('request', { request: null }), /No verified request/);
  for (const page of ['request', 'display', 'operations']) {
    assert.doesNotMatch(render(page, { visit: null }), /Pine|Alex|0109|Slow drain/);
  }
});

test('the presentable sample separates four calls from two requests and one confirmed callback', () => {
  const sample = render('sample', { visitRevision: 'a'.repeat(64), displayRef: 'b'.repeat(64),
    officeProof: 'office-only', leadProof: 'lead-only', assignment: 'linked', linkedUntil: now + 5000 });
  assert.doesNotMatch(sample, /<nav|<button|<form|<script|href=|data-watch|data-return-to|office-only|lead-only|[ab]{64}/i);
  assert.match(sample, /Fictional example/);
  assert.equal((sample.match(/<li>/g) ?? []).length, 7);
  assert.equal((sample.match(/No calls/g) ?? []).length, 3);
  assert.match(sample, /<strong>4<\/strong>Captured calls/);
  assert.match(sample, /<strong>2<\/strong>Qualified new requests/);
  assert.match(sample, /<strong>2<\/strong>Callbacks requested/);
  assert.match(sample, /<strong>1<\/strong>Callbacks confirmed/);
  assert.match(sample, /Mon<\/strong>.*Water heater leak\s*<small>Called back/);
  assert.match(sample, /Fri<\/strong>.*Clogged drain\s*<small>Callback pending/);
  assert.match(sample, /No jobs or revenue have been confirmed/);
  const comparison = sample.split('<summary>What if the same homeowner calls twice?</summary>')[1];
  assert.match(comparison, /Separate fictional example[\s\S]*One clogged drain, two calls/);
  assert.deepEqual([...comparison.matchAll(/<dt>([^<]+)<\/dt>/g)].map(item => item[1]),
    ['After hours', 'Daytime overflow', 'After hours + overflow', 'Around the clock', 'Custom hours']);
  assert.match(comparison, /Two connected calls, one verified missed ring and one request/);
  assert.match(comparison, /Neither call proves the office missed a ring/);
  assert.match(comparison, /An inbox alert does not prove anyone called back or booked/);
  assert.equal(render('sample', {}), sample);
});

test('a separate office check control appears only on an active Operations receipt', () => {
  const state = { officeProof: 'office-only', delivery: { status: 'pending', receivedAt: now } };
  const ops = render('operations', state);
  assert.match(ops, /method="post" action="\/server\/demo\/check-office">\s*<input type="hidden" name="proof" value="office-only"/);
  assert.match(ops, /Check office acknowledgment/);
  for (const page of ['prepare', 'request', 'display', 'sample', 'proof']) {
    assert.doesNotMatch(render(page, state), /office-only|check-office/);
  }
  for (const patch of [{ officeProof: undefined }, { visit: null }, { request: null },
    { delivery: { status: 'pending' } }, { delivery: { ...state.delivery, acknowledgedAt: now } }]) {
    assert.doesNotMatch(render('operations', { ...state, ...patch }), /office-only|check-office/);
  }
});

test('provider acceptance, inbox receipt, acknowledgment and follow-up remain separate', () => {
  const accepted = { status: 'accepted', providerAcceptedAt: now - 2000 };
  const first = render('proof', { delivery: accepted });
  assert.match(first, /Accepted · Jan 1, 11:59:58 AM CST/);
  assert.match(first, /Inbox receipt<\/dt><dd>Unverified/);
  assert.match(first, /Office acknowledgment<\/dt><dd>Unconfirmed/);
  const received = { ...accepted, receivedAt: now - 1000 };
  const second = render('request', { delivery: received });
  assert.match(second, /Verified · Jan 1, 11:59:59 AM CST/);
  assert.doesNotMatch(second, /Acknowledged ·/);
  const third = render('operations', { delivery: { ...received, acknowledgedAt: now } });
  assert.match(third, /Acknowledged · Jan 1, 12:00:00 PM CST/);
  assert.match(third, /Human follow-up<\/dt><dd>Unverified/);
  for (const status of ['uncertain', 'pending', 'held']) {
    const uncertain = render('operations', { delivery: { status, receivedAt: now + 1 } });
    assert.match(uncertain, /Do not resend/);
    assert.doesNotMatch(uncertain, /Verified ·|action="[^"]*send"/);
  }
  assert.match(render('request', { delivery: { status: 'failed' } }), /Review the delivery failure/);
  const failed = render('display', { delivery: { status: 'failed' } });
  assert.match(failed, /Mail submission<\/dt><dd>Failed/);
  assert.doesNotMatch(failed, /Review the delivery failure|Do not resend/);
});

test('tablet content is escaped and inline assets match restrictive response headers', () => {
  const attack = '<img src=x onerror="go()">';
  const html = render('prepare', { proof: attack, notice: attack, visit: { ...visit, companyName: attack } });
  assert.doesNotMatch(html, /<img\b|<link\b|<script\b[^>]*\bsrc\s*=|https?:/i);
  assert.ok(html.includes('&lt;img src=x onerror=&quot;go()&quot;&gt;'));
  for (const tag of ['style', 'script']) {
    const bytes = html.split('<' + tag + '>')[1].split('</' + tag + '>')[0];
    const hash = createHash('sha256').update(bytes).digest('base64');
    assert.ok(tabletHeaders['Content-Security-Policy'].includes(tag + "-src 'sha256-" + hash + "'"));
  }
  assert.match(tabletHeaders['Cache-Control'], /no-store/);
  assert.match(tabletHeaders['Content-Security-Policy'], /form-action 'self'; frame-ancestors 'none'/);
  for (const path of ['//wrong', '/server/../x', '/server?x', 'auth://x', '/s\\evil']) {
    assert.throws(() => render('prepare', { basePath: path }));
  }
  assert.throws(() => render('toString'));
});
