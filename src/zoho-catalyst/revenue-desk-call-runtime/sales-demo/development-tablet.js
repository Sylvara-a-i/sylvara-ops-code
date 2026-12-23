'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { scenarios, validateScenario, excludedServices, demoCompany, demoHours, demoArea } = require('./visit-scenarios');
const { TTL } = require('./visit-journal');
const { walkthrough, mountWalkthrough } = require('./coverage-walkthrough');

const css = readFileSync(join(__dirname, 'development-tablet.css'), 'utf8').replaceAll('\r\n', '\n');
// Keep the setup form in memory. The host validates the entire selection
// independently. Only opaque direct-visit invalidations can outlive a page.
const script = `'use strict';
${[demoCompany, demoHours, demoArea].map(fn => fn.toString().replaceAll('\r\n', '\n')).join('\n')}
let form = document.querySelector('form[data-setup]');
const review = document.body.dataset.businessReview;
const fromLead = document.body.hasAttribute('data-business-setup');
if (review) {
  const picker = document.querySelector('[data-business-services]');
  if (picker) picker.addEventListener('change', () => {
    const values = Array.from(picker.querySelectorAll('input:checked'), input => input.value);
    picker.querySelector('input[name=services]').value = values.join(', ');
  });
}
if (form) {
  const { companyName: company, services, serviceArea, hours } = form.elements;
  const picker = form.querySelector('[data-picker]');
  function showExclusions() {
    const option = form.querySelector('input[name=preset]:checked');
    const choices = option?.dataset.services.split(', ') ?? [];
    const included = services.value.split(',').map(name => name.trim());
    const excluded = choices.filter(name => !included.includes(name)).sort();
    form.querySelector('[data-exclusions]').textContent = !choices.length ? 'Select a scenario to review exclusions.'
      : 'Excluded services · ' + (excluded.join(', ') || 'None in this scenario');
    if (!fromLead) return;
    const problem = !choices.length ? 'Choose a scenario first.'
      : !included.includes(choices[0]) ? 'This scenario needs ' + choices[0] + '. Switch scenarios or confirm the service with the shop.'
      : new Set(included).size !== included.length || included.some(name => !choices.includes(name))
      ? 'List each service once. Choose from ' + choices.join(', ') + '.' : '';
    services.setCustomValidity(problem);
    const hint = form.querySelector('[data-options]');
    hint.textContent = problem || 'Choose from ' + choices.join(', ') + '.';
    hint.className = problem ? 'conflict' : '';
    form.querySelector('button[type=submit]').disabled = Boolean(problem);
  }
  let edited;
  function selectScenario(option) {
    // A practice scenario can suggest services. It never supplies or
    // replaces a business fact from CRM, including an intentionally blank one.
    if (fromLead) return;
    if (company.value === company.defaultValue) {
      company.value = company.defaultValue = option.dataset.company;
    }
    const choices = option.dataset.services.split(', ');
    const { trade } = option.dataset;
    if (edited?.trade !== trade) edited = undefined;
    const boxes = [];
    const selected = () => choices.filter((_, i) => boxes[i].checked);
    const labels = choices.map((value, index) => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      boxes.push(box);
      box.type = 'checkbox';
      box.checked = index === 0 || (edited ? edited.services.has(value) : index === 1);
      box.disabled = index === 0;
      box.addEventListener('change', () => {
        // After the first edit, remember only the changed option. A temporary
        // requirement belongs in this submission but cannot undo a correction.
        const current = selected();
        if (!edited) edited = { trade, services: new Set(current) };
        else if (box.checked) edited.services.add(value);
        else edited.services.delete(value);
        services.value = current.join(', ');
        showExclusions();
      });
      label.append(box, value + (index === 0 ? ' (required)' : ''));
      return label;
    });
    picker.querySelector('div').replaceChildren(...labels);
    services.value = selected().join(', ');
    services.type = 'hidden';
    services.parentElement.hidden = true;
    picker.hidden = false;
  }
  selectScenario(form.querySelector('input[name=preset]:checked'));
  showExclusions();
  form.addEventListener('change', event => {
    if (event.target.name === 'preset') {
      selectScenario(event.target);
      showExclusions();
    }
  });
  function preview() {
    const name = demoCompany(company.value);
    const schedule = demoHours(hours.value);
    const changes = [];
    if (name && name !== company.value) changes.push(name);
    if (schedule && schedule !== hours.value) changes.push(schedule);
    form.querySelector('[data-preview]').textContent = changes.length ? 'Demo wording · ' + changes.join(' · ') : '';
  }
  form.addEventListener('input', event => {
    event.target.setCustomValidity('');
    showExclusions();
    preview();
  });
  form.addEventListener('submit', event => {
    if (fromLead) showExclusions();
    company.setCustomValidity(demoCompany(company.value) ? '' : 'Use a short name starting with a letter or number. Check spaces, commas and parentheses.');
    hours.setCustomValidity(demoHours(hours.value) ? '' : 'Use 24/7 or enter a schedule with the time zone.');
    serviceArea.setCustomValidity(demoArea(serviceArea.value) ? '' : 'Enter 1 to 32 different five-digit ZIP codes.');
    if (!form.reportValidity()) event.preventDefault();
  });
}
// Only clear a tab. Returning requires a fresh authenticated GET.
const lifetime = Number(document.body.dataset.lifetime);
const display = document.body.hasAttribute('data-display');
const { watch, clear, returnTo, manage } = document.body.dataset;
const direct = document.body.hasAttribute('data-direct');
const marker = 'sylvara-direct-clear:';
const markerTime = value => /^[1-9][0-9]{12}$/.test(value);
// A response already in transit can miss a Stop broadcast. Store only the
// one-way channel and an expiry. A marker can hide a view, never select one.
function remember(label, probe = false) {
  const store = window.localStorage;
  const now = Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error();
  for (let i = store.length - 1; i >= 0; i--) {
    const key = store.key(i);
    if (!key?.startsWith(marker) || !/^[a-f0-9]{64}(:probe)?$/.test(key.slice(marker.length))) continue;
    const value = store.getItem(key);
    if (markerTime(value) && Number(value) <= now) store.removeItem(key);
  }
  const key = marker + label + (probe ? ':probe' : '');
  const prior = probe ? null : store.getItem(key);
  const until = String(Math.min(now + ${TTL}, markerTime(prior) ? Number(prior) : Infinity));
  try {
    store.setItem(key, until);
    if (store.getItem(key) !== until) throw new Error();
  } finally {
    if (probe) store.removeItem(key);
  }
}
let unavailable = false;
if (direct && !display && clear) {
  try { remember(clear); } catch { unavailable = true; }
}
if (lifetime > 0 || form || review) {
  // Every timed screen starts hidden. Deduct the full navigation time
  // before revealing even an unassigned visit. An unknown age expires it.
  const linked = document.body.hasAttribute('data-linked');
  let remaining = 0;
  if (lifetime > 0) {
    try {
      const elapsed = window.performance?.now?.();
      if (Number.isFinite(elapsed) && elapsed >= 0) remaining = Math.max(0, lifetime - Math.ceil(elapsed));
    } catch { /* Keep the expiry immediate if the clock is unavailable. */ }
  }
  const end = lifetime > 0 ? Date.now() + remaining : Infinity;
  let listener;
  let cleared = false;
  const clearVisit = (message, expired = false, keepStop = false) => {
    if (cleared && !((linked || fromLead || manage) && expired)) return;
    const stop = keepStop && !display && document.querySelector('form[action$="/stop"]');
    cleared = !stop;
    const heading = document.createElement('h1');
    heading.textContent = review || (display ? message + ' Use Back to return.' : message);
    document.body.replaceChildren(heading);
    document.body.className = 'closed';
    if (stop) document.body.append(stop);
    form = null;
    // Once a check expires, discard it even if this page was already hidden.
    const target = (expired || stop) && manage ? manage : returnTo;
    const prepare = target && (target === manage || target.endsWith('/prepare'));
    if (!display && target && !(fromLead && expired) && (!linked || !expired || prepare)) {
      const link = document.createElement('a');
      link.className = 'button';
      link.href = target;
      link.textContent = fromLead ? 'Resume setup' : prepare ? 'Open Prepare' : 'Check current visit';
      document.body.append(link);
    }
    if (cleared) {
      listener?.close();
      window.removeEventListener('storage', stored);
    }
  };
  function checkMarker(value) {
    if (value === null) return;
    if (markerTime(value) && Number(value) <= Date.now() + ${TTL}) clearVisit('Visit changed.');
    else clearVisit('Visit details hidden. Unable to verify this view.', false, true);
  }
  function stored(event) {
    if (event.key === marker + watch) checkMarker(event.newValue);
  }
  const expire = () => clearVisit(linked && manage ? 'Request view expired. Check whether the visit still needs to be stopped.'
    : linked ? 'Request view expired.' : 'Visit expired.', true);
  const checkVisibility = () => {
    if ((lifetime > 0 && remaining === 0) || Date.now() >= end) expire();
    else if (document.hidden) clearVisit('Visit hidden.');
  };
  window.addEventListener('pagehide', () => clearVisit('Visit hidden.'));
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      // The browser can restore a page before its suspended timer runs.
      checkVisibility();
      clearVisit('Visit hidden.');
    }
  });
  document.addEventListener('visibilitychange', checkVisibility);
  if (remaining > 0) setTimeout(expire, remaining);
  if (watch && typeof BroadcastChannel === 'function') {
    try {
      listener = new BroadcastChannel('sylvara-visit-' + watch);
      listener.onmessage = event => {
        if (event.data === 'clear') clearVisit('Visit changed.');
      };
    } catch { /* Visibility and expiry still clear this screen. */ }
  }
  if (direct && lifetime > 0) {
    window.addEventListener('storage', stored);
    try {
      if (unavailable || !watch) throw new Error();
      // Read-only storage can look empty even when recording Stop failed.
      // Probe only this channel, without ever overwriting its clear marker.
      if (!clear) remember(watch, true);
      checkMarker(window.localStorage.getItem(marker + watch));
    } catch {
      checkMarker(undefined);
    }
  }
  checkVisibility();
  if (lifetime > 0) document.body.hidden = false;
}
// A fresh operator read can recover a lost Stop redirect even on an empty
// screen. A delayed broadcast can blank only the confirmed predecessor.
if (!display && clear && typeof BroadcastChannel === 'function') {
  try {
    const sender = new BroadcastChannel('sylvara-visit-' + clear);
    try { sender.postMessage('clear'); } finally { sender.close(); }
  } catch { /* Other tabs retain their own visibility and expiry guards. */ }
}`;

const trialScript = `'use strict';
(${mountWalkthrough.toString().replaceAll('\r\n', '\n')})(document.querySelector('[data-walkthrough]'));`;

const digest = value => createHash('sha256').update(value).digest('base64');
const tabletHeaders = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  // A same-origin form navigation must retain its Origin for the POST check.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${digest(css)}'; script-src 'sha256-${digest(script)}' 'sha256-${digest(trialScript)}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
});

const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const choice = (options, value) => Object.hasOwn(options, value) ? options[value] : 'Unverified';
const date = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const time = value => date.format(value);
const instant = value => Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime());
const pages = { prepare: 'Visit', request: 'Request', proof: 'Storage proof', operations: 'Operations', sample: 'Sample report' };

function facts(entries) {
  return '<dl>' + entries.map(([label, value]) =>
    `<div><dt>${label}</dt><dd>${escape(value || 'Unverified')}</dd></div>`).join('') + '</dl>';
}

function proofField(value) {
  if (typeof value !== 'string' || !value) throw new Error('Action proof unavailable.');
  return `<input type="hidden" name="proof" value="${escape(value)}">`;
}

function introduction(label, title, description) {
  return `<div class="intro"><div class="eyebrow">${label}</div><h1>${escape(title)}</h1>
    <p>${escape(description)}</p></div>`;
}

function reviewLead(base, proof, details, choices) {
  if (!details) throw new Error('Business details unavailable.');
  function field(name, label, max) {
    const value = details[name] ?? '';
    if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value)) {
      throw new Error('Business details unavailable.');
    }
    return `<label>${label}<input${name === 'companyName' ? ' required' : ''} name="${name}" maxlength="${max}" value="${escape(value)}"></label>`;
  }
  const services = choices ? '<fieldset data-picker data-business-services><legend>Services</legend>'
    + '<input type="hidden" name="services" value="' + escape(details.services) + '"><div>'
    + choices.map(name => '<label><input type="checkbox" value="' + escape(name) + '"'
      + (details.services.split(', ').includes(name) ? ' checked' : '') + '>' + escape(name) + '</label>').join('')
    + '</div></fieldset>' : field('services', 'Services (separate with commas)', 255);
  return introduction('Operator only', 'Review business details',
    'Review these details with the owner. Only your changes will be saved to the selected Lead in Zoho CRM.')
    + `<form method="post" action="${base}/lead-review" autocomplete="off" class="card setup">
      ${proofField(proof)}
      <div class="fields">
        ${field('companyName', 'Company name (required)', 200)}
        ${field('primaryServiceArea', 'Primary service area', 2000)}
        ${field('hours', 'Business hours', 120)}
        ${services}
      </div>
      <div class="bar"><div><strong>Next, prepare the demonstration</strong>
        <p>Leave unknown details blank. Practice scenarios are never saved to the Lead.</p></div>
        <button type="submit">Save corrections &amp; prepare</button></div>
    </form>`;
}

function pairingSteps(base, pairing, reviewPath) {
  if (!pairing) {
    return reviewPath ? `<div class="intro"><a class="button" href="${base}${reviewPath}">Review saved Lead</a></div>` : '';
  }
  if (!reviewPath || typeof pairing.proof !== 'string' || !/^[a-f0-9]{64}$/.test(pairing.proof)) {
    throw new Error('Pairing unavailable.');
  }
  return `<section class="card crm-steps" aria-label="Use a saved Lead">
    <div><strong>1. Connect this browser</strong>
      ${pairing.paired ? '<p role="status">Paired for this visit</p>'
        : `<form method="post" action="${base}/pair"><button name="pair" value="${pairing.proof}" type="submit">Pair this iPad</button></form>`}
    </div>
    <div><strong>2. Choose the business</strong>
      <p>Open the Lead in Zoho CRM and tap <b>Run demo</b>.</p>
    </div>
    <div><strong>3. Confirm the details</strong>
      <a class="button" href="${base}${reviewPath}">Review saved Lead</a>
    </div>
  </section>`;
}

function prepare(base, proof, closed, leadDefaults, reviewPath, direct, pairing) {
  const fromLead = leadDefaults !== undefined;
  if (reviewPath !== undefined && (fromLead || typeof reviewPath !== 'string'
    || !/^\/lead-review\/[a-f0-9]{64}$/.test(reviewPath))) throw new Error('Review unavailable.');
  const first = scenarios.drain;
  const values = fromLead ? leadDefaults : { preset: 'drain', companyName: first.company, hours: 'Mon-Fri 8 AM-5 PM CT',
    services: first.required + ', ' + first.extra, serviceArea: '00010, 00011' };
  if (!['preset', 'companyName', 'hours', 'services', 'serviceArea'].every(key => typeof values?.[key] === 'string')
    || (values.preset && !Object.hasOwn(scenarios, values.preset))) throw new Error('Visit details unavailable.');
  const choices = Object.entries(scenarios).filter(([, choice]) => !direct || choice.trade === 'plumbing');
  if (fromLead && values.preset && !choices.some(([id]) => id === values.preset)) {
    return introduction('Operator only', 'Choose a residential plumbing Lead',
      'The saved services fall outside this demo. Select another Lead or practice with fictional details.')
      + '<a class="button" href="' + base + '/prepare">Return to Prepare</a>';
  }
  const presets = choices.map(([id, { label, company, trade, required, extra, optional }], i) =>
    `<label><input name="preset" type="radio" value="${id}" data-company="${fromLead ? '' : escape(company)}"
      data-services="${escape([required, extra, optional].filter(Boolean).join(', '))}"${fromLead ? '' : ' data-trade="' + escape(trade) + '"'}
      ${values.preset === id ? ' checked' : ''}${fromLead && !i ? ' required' : ''}><span>${label}</span></label>`).join('');
  const status = closed === 'stopped' ? 'Visit stopped. No visit is active.'
    : closed === 'expired' ? 'The previous visit expired. No visit is active.' : '';
  const description = fromLead
    ? 'Check that this is the right business. Changes here apply only to this 15-minute demonstration.'
    : pairing ? 'Use one signed-in browser for this visit. Confirm the shop before you start.'
    : reviewPath ? 'Check your selection from Zoho CRM or practice with fictional details below.'
    : 'Start a 15-minute visit when you’re ready to practice.';
  return `${introduction('Operator only', 'Prepare a visit', description)}
    ${status ? `<aside role="status">${status}</aside>` : ''}
    ${pairingSteps(base, pairing, reviewPath)}
    ${pairing ? '<details class="practice"><summary>Practice with a sample</summary>' : ''}
    ${fromLead && values.crmOnlyServices ? `<aside class="intro"><strong>Services outside this demo</strong>
      <p>${escape(values.crmOnlyServices)}</p><p>These stay on the Lead. This visit uses the services listed below.</p></aside>` : ''}
    <form method="post" action="${base}/start" autocomplete="off" data-setup class="card setup">
      ${proofField(proof)}
      <fieldset><legend>${direct ? 'Residential plumbing scenario' : 'Practice scenario'}</legend>
        <div class="scenarios">${presets}</div></fieldset>
      <div class="fields">
        <label>Company name<input required name="companyName" maxlength="96" value="${escape(values.companyName)}"${fromLead ? ' readonly' : ''}>
          <small>${fromLead ? 'Demo wording for the confirmed Lead. The original name stays in CRM.' : 'Use a fictional business. Commas and parentheses become spaces in the demo.'}</small></label>
        <label>Business hours<input required name="hours" maxlength="120" value="${escape(values.hours)}">
          <small>Enter 24/7 or include the time zone with your schedule.</small></label>
        <label>Services<input required name="services" value="${escape(values.services)}"${fromLead ? ' aria-describedby="service-hint"' : ''}>
          ${fromLead ? '<small id="service-hint" data-options aria-live="polite">Select a scenario to see available services.</small>'
            : '<small>Use services from one trade. Include the service in your scenario.</small>'}</label>
        <fieldset data-picker hidden><legend>Services</legend><div></div></fieldset>
        <label>Service ZIP codes<input required name="serviceArea" value="${escape(values.serviceArea)}">
          <small>Separate up to 32 ZIP codes with spaces or commas.</small></label>
      </div>
      <div data-exclusions role="status"></div>
      <div data-preview role="status"></div>
      <div class="bar"><div><strong>${direct ? 'Visit setup only' : 'Telephone routing is off'}</strong>
        <p>Starting saves this setup for one visit. No calls or messages are sent.</p></div>
        <button type="submit">Start visit</button></div>
    </form>${pairing ? '</details>' : ''}`;
}

function practiceGuide(visit) {
  if (!validateScenario(visit)) return '';
  const { label, issue } = scenarios[visit.preset];
  return `<details class="practice"><summary>Practice script · ${escape(label)}</summary>
    <p>Rehearsal only. Use fictional details and leave the phone disconnected.</p>
    ${facts([['Caller', 'Casey Example'], ['Say', issue],
      ['Address', '15 Fiction Lane, Sample City ' + visit.serviceArea[0]], ['First number', '(202) 555-0107'],
      ['Correction', 'Please use (202) 555-0109 instead.']])}
    <p>Confirm the corrected number when you hear it. This script creates no request.</p></details>`;
}

function elapsed(label, ms) {
  return Number.isSafeInteger(ms) && ms >= 0 ? [[label, (ms / 1000).toFixed(3) + ' s']] : [];
}

function stopForm(base, proof) {
  return `<form method="post" action="${base}/stop">${proofField(proof)}<button class="stop" type="submit">Stop visit</button></form>`;
}

function configuration(visit, base, proof, deadline, requestUrl, setupMs) {
  const excluded = excludedServices(visit.preset, visit.services);
  return `<section class="card"><div class="heading"><h2>Visit details</h2>
    <span class="tag">${escape(deadline)}</span></div>
    ${facts([['Business', visit.companyName], ['Hours', visit.hours], ['Services', visit.services.join(', ')],
      ...(excluded ? [['Excluded services', excluded.join(', ') || 'None in this scenario']] : []),
      ['Service ZIP codes', visit.serviceArea.join(', ')], ...elapsed('Prepare to Start · server', setupMs)])}
    <div class="actions"><a class="button" href="${requestUrl}">View request</a>
      ${stopForm(base, proof)}
    </div></section>`;
}

// A demo alias observation has its own timestamp. It can never supply
// independent inbox, office or follow-up evidence.
function validAliasProjection(delivery, request, hangupAt, now) {
  if (delivery?.aliasOnly !== true) {
    return delivery?.sylvaraObservedAt === undefined && delivery?.aliasWindowClosed === undefined
      && (delivery?.aliasOnly === undefined || delivery.aliasOnly === false);
  }
  const { status, providerAcceptedAt, sylvaraObservedAt, aliasWindowClosed } = delivery;
  const confirmed = request?.confirmedAt;
  return ['pending', 'uncertain', 'accepted'].includes(status)
    && Reflect.ownKeys(delivery).every(key => ['status', 'providerAcceptedAt', 'aliasOnly',
      'sylvaraObservedAt', 'aliasWindowClosed'].includes(key))
    && request?.callbackConfirmed === true && instant(confirmed) && confirmed <= now
    && (hangupAt === undefined || (instant(hangupAt) && hangupAt >= confirmed && hangupAt <= now))
    && (aliasWindowClosed === undefined || (aliasWindowClosed === true
      && sylvaraObservedAt === undefined && now - (hangupAt ?? confirmed) > 60_000))
    && (status === 'accepted' ? instant(providerAcceptedAt)
      && providerAcceptedAt >= (hangupAt ?? confirmed) && providerAcceptedAt <= now : providerAcceptedAt === undefined)
    && (sylvaraObservedAt === undefined || (instant(sylvaraObservedAt)
      && sylvaraObservedAt >= (hangupAt ?? confirmed) && sylvaraObservedAt <= now));
}

function deliveryPanel(delivery, now, { base, proof, reviewProof, hangupAt, display = false } = {}) {
  const { status, providerAcceptedAt, receivedAt, acknowledgedAt } = delivery || {};
  const observed = t => instant(t) && t <= now;
  const sent = choice({ unclaimed: 'No claim found', not_sent: 'Not sent', held: 'On hold', pending: 'Pending reconciliation',
    uncertain: 'Uncertain', failed: 'Failed', accepted: 'Accepted', sent: 'Accepted' }, status);
  const demo = delivery?.aliasOnly === true;
  const alias = demo && observed(delivery.sylvaraObservedAt);
  const received = !delivery?.aliasOnly && observed(receivedAt);
  const acknowledged = !delivery?.aliasOnly && observed(acknowledgedAt);
  const accepted = ['accepted', 'sent'].includes(status) && observed(providerAcceptedAt);
  const closed = delivery?.receiptCheckClosed === true && !received;
  const aliasClosed = demo && delivery.aliasWindowClosed === true;
  const needsReview = ['uncertain', 'pending', 'held'].includes(status) && !received && !closed && !aliasClosed;
  const checkOffice = !display && proof && received && acknowledgedAt === undefined
    && ['accepted', 'pending', 'uncertain'].includes(status);
  // The operator and Clean display must name the same two destinations.
  // A closed window already has a recovery warning on the operator pages.
  const showDemoStatus = demo && !alias && (display || !aliasClosed);
  return `<section class="card delivery"><h2>Notification</h2>
    ${facts([['Mail submission', accepted ? 'Accepted · ' + time(providerAcceptedAt) : sent],
      ...(alias ? [['Received by Sylvara', time(delivery.sylvaraObservedAt) + ' · Demo mailbox only']] : []),
      ...(showDemoStatus ? [['Demo mailbox', aliasClosed ? 'Receipt window closed' : 'Awaiting receipt as of ' + time(now)]] : []),
      [demo ? 'Office inbox receipt' : 'Inbox receipt', received ? 'Verified · ' + time(receivedAt) : 'Unverified'],
      ['Office acknowledgment', acknowledged ? 'Acknowledged · ' + time(acknowledgedAt) : 'Unconfirmed'],
      ['Human follow-up', 'Unverified'],
      ...(alias && observed(hangupAt)
        ? elapsed('Hang-up to demo mailbox', delivery.sylvaraObservedAt - hangupAt) : []),
      ...(received && observed(hangupAt) ? elapsed('Hang-up to inbox', receivedAt - hangupAt) : [])])}
    ${status === 'unclaimed' ? '<p>No notification claim was found for this test request. Sending remains off.</p>' : ''}
    ${closed ? `<p class="warning">Inbox check window closed.${display ? '' : ' Review the original message. Do not resend.'}</p>` : ''}
    ${!display && aliasClosed ? '<p class="warning">Demo mailbox window closed. Review the original message. Do not resend.</p>' : ''}
    ${!display && needsReview ? '<p class="warning">Check the original message before any further action. Do not resend.</p>' : ''}
    ${!display && status === 'failed' ? observed(delivery.manualReviewAt)
      ? `<p>Operator took this request for manual review at ${time(delivery.manualReviewAt)}. No message was resent.</p>`
      : reviewProof ? `<form class="actions" method="post" action="${base}/take-review">
          <p>Delivery failed. Take responsibility for this request without resending the message.</p>
          ${proofField(reviewProof)}<button type="submit">Take for manual review</button></form>`
        : '<p class="warning">Review the delivery failure before attempting recovery.</p>' : ''}
    ${checkOffice ? `<form class="actions" method="post" action="${base}/check-office">
      ${proofField(proof)}<button type="submit">Check office acknowledgment</button></form>` : ''}
    </section>`;
}

const waitingStates = new Set(['waiting', 'end_reported', 'outcome_review']);

function emptyRequest(assignment, operations = false, pendingMs) {
  const disconnected = ['waiting', 'outcome_review'].includes(assignment)
    && Number.isSafeInteger(pendingMs) && pendingMs >= 0;
  const ended = !disconnected ? '' : pendingMs <= 30000 ? 'Call ended. ' : 'Call ended over 30 seconds ago. ';
  const timing = disconnected && operations ? facts(elapsed('Hang-up to this check', pendingMs)) : '';
  const messages = {
    unassigned: 'No telephone assignment for this visit. Starting a visit saves the setup. Only a verified call can create a request.',
    waiting: !disconnected ? 'Waiting for a verified request.'
      : ended + (pendingMs <= 30000 ? 'Check for a verified request without calling again.'
        : 'Review this visit. Do not redial or resend.'),
    end_reported: 'An end signal arrived. Review this visit. Do not redial or resend.',
    outcome_review: ended + 'Request on hold. Review this visit. Do not redial or resend.',
    held: 'Review the original records. Do not repeat the call or resend a notification.',
    declined: 'The caller chose the alternative. Stop this visit and do not redial.',
    no_consent: 'The keypad response did not confirm consent. Stop this visit and do not redial.',
  };
  const detail = Object.hasOwn(messages, assignment) ? messages[assignment]
    : operations ? 'No notification to reconcile.' : 'There is no service request to show here.';
  return `<section class="card empty"><h2>${operations ? 'No current request' : 'No verified request'}</h2><p>${detail}</p>${timing}</section>`;
}

function manualCheck(base, ref, receiptRef, assignment, request, delivery, refreshOnly, checkingVoice) {
  if (typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref)) return null;
  const waiting = !request && waitingStates.has(assignment);
  const pending = request && assignment === 'linked' && ['accepted', 'pending', 'uncertain'].includes(delivery?.status)
    && delivery.receiptCheckClosed !== true && delivery.receivedAt === undefined && delivery.acknowledgedAt === undefined;
  const missing = assignment === 'linked' && request?.action === 'internal_review' && request.callbackConfirmed === true
    && delivery?.status === 'held' && (refreshOnly
      || (delivery.aliasCheckpointMissing === true && Reflect.ownKeys(delivery).length === 2));
  if (!waiting && !pending && !missing) return null;
  const returnTo = base + '/check-request/' + ref;
  // Direct inbox observation runs separately. Refresh only the stored
  // result, even when the assigned mailbox is dedicated to this visit.
  if (missing || (pending && (refreshOnly || delivery.aliasOnly === true))) {
    if (delivery.sylvaraObservedAt !== undefined || delivery.aliasWindowClosed) return null;
    return { returnTo, control: `<a class="button" href="${returnTo}">Check for update</a>` };
  }
  if (pending && (typeof receiptRef !== 'string' || !/^[a-f0-9]{64}$/.test(receiptRef) || receiptRef === ref)) return null;
  const label = refreshOnly && checkingVoice === true && assignment === 'waiting'
    ? 'Check voice status' : 'Check for request';
  const control = waiting ? `<a class="button" href="${returnTo}">${label}</a>`
    : `<form method="post" action="${base}/check-inbox">${proofField(receiptRef)}<button type="submit">Check inbox receipt</button></form>`;
  return { returnTo, control };
}

function requestPanel(report, delivery, now, { example, direct, assignment, display = false, pendingMs }) {
  if (!report) return emptyRequest(assignment, false, display ? undefined : pendingMs);
  const callbackLabel = example ? 'Example callback' : direct ? 'Confirmed callback number' : 'Confirmed callback';
  const type = !example && Object.hasOwn(report, 'customerType') && report.customerType;
  const customer = type === 'new' ? 'New customer' : type === 'existing' ? 'Existing customer' : undefined;
  const fit = choice({ in_area: 'In service area', unsupported_service: 'Service unavailable',
    out_of_area: 'Outside service area' }, report.fit);
  const action = choice({ callback: 'Call back', information: 'Provide information', none: 'No action requested' }, report.requestedAction);
  const next = choice({ urgent_unresolved: 'Urgent review needed', internal_review: 'Office review needed',
    outside_scope: 'Outside coverage', no_callback: 'No callback requested' }, report.action);
  return `<div class="split"><section class="card"><div class="heading">
      <div class="eyebrow">Service request</div><span class="tag">${choice({ urgent: 'Urgent', routine: 'Routine' }, report.urgency)}</span>
    </div><h2>${escape(report.issue)}</h2><p>${escape(report.summary)}</p>
    ${facts([['Caller', report.callerName], [callbackLabel, report.callbackNumber],
      ...(customer ? [['Customer type', customer]] : []),
      ['Service address', report.serviceAddress], ['Service', report.service], ['Service fit', fit], ['Caller request', action]])}
    <aside><strong>${next}</strong><p>No callback, booking or dispatch has been arranged.</p></aside></section>
    ${deliveryPanel(delivery, now, { display })}</div>`;
}

// Keep this illustrative breakdown independent of every request and visit.
function sample() {
  // The totals and the daily breakdown describe the same fictional calls.
  // Only a separate office confirmation can move a callback out of pending.
  const days = [
    { day: 'Mon', issue: 'Water heater leak', qualified: true, callback: 'confirmed' },
    { day: 'Tue' },
    { day: 'Wed', issue: 'Existing job question' },
    { day: 'Thu' },
    { day: 'Fri', issue: 'Clogged drain', qualified: true, callback: 'requested' },
    { day: 'Sat', issue: 'Outside service area' },
    { day: 'Sun' },
  ];
  const calls = days.filter(day => day.issue);
  const metrics = [
    ['Captured calls', calls.length],
    ['Qualified new requests', calls.filter(call => call.qualified).length],
    ['Callbacks requested', calls.filter(call => call.callback).length],
    ['Callbacks confirmed', calls.filter(call => call.callback === 'confirmed').length],
  ];
  return `${introduction('Fictional example', 'Sample Seven-Day Report', 'Illustrative figures only. This week is fictional and contains no customer or visit data.')}
    <section class="card"><h2>After-hours calls</h2>
    <div class="metrics">${metrics.map(([label, value]) => `<div><strong>${value}</strong>${label}</div>`).join('')}</div>
    <ol class="week">${days.map(({ day, issue, callback }) => `<li><strong>${day}</strong><span>${issue ?? 'No calls'}
      ${callback ? `<small>${callback === 'confirmed' ? 'Called back' : 'Callback pending'}</small>` : ''}</span></li>`).join('')}</ol>
    <aside><strong>Which call still needs attention?</strong>
      <p>The office confirmed Monday’s callback. Friday’s drain request still needs follow-up.
      The existing job and the out-of-area call are excluded from new requests.</p>
      <p>No jobs or revenue have been confirmed in this example.</p></aside></section>
    <details class="practice">
      <summary>What if the same homeowner calls twice?</summary>
      <div class="eyebrow">Separate fictional example</div>
      <h2>One clogged drain, two calls</h2>
      <p>The homeowner calls Thursday at 8 p.m. and again Friday at 9 a.m. The office is closed Thursday evening.
      On Friday, assume nobody picks up if the office rings first. The weekly totals above stay the same.</p>
      ${facts([
        ['After hours', 'Sylvara takes Thursday’s call. The office keeps Friday. Friday’s outcome is unknown here.'],
        ['Daytime overflow', 'Only Friday reaches Sylvara after a verified unanswered ring. Check earlier messages before counting new work.'],
        ['After hours + overflow', 'Two connected calls, one verified missed ring and one request. Link Friday’s repeat to Thursday’s callback.'],
        ['Around the clock', 'Sylvara answers both calls first. Neither call proves the office missed a ring.'],
        ['Custom hours', 'With a 6 p.m. to 7 a.m. window, Sylvara takes Thursday’s call. Friday follows the usual phone rules.'],
      ])}
      <p>Keep one callback owner. An inbox alert does not prove anyone called back or booked the job.</p>
    </details>`;
}

// A separate one-way label prevents a journal key, action proof or display
// link from becoming browser messaging data. Labels only select tabs to blank.
function channelAttribute(name, revision, direct) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) return '';
  // The empty direct and practice journals share the operator's initial
  // revision. Keep practice tabs on their original clear-only channel.
  const prefix = direct ? 'tablet-direct-clear-only-v1:' : 'tablet-clear-only-v1:';
  const label = createHash('sha256').update(prefix + revision).digest('hex');
  return ' data-' + name + '="' + label + '"';
}

function tabletBase(basePath) {
  if (typeof basePath !== 'string' || !/^(?:\/[A-Za-z0-9_-]+)*\/?$/.test(basePath)) throw new Error('Tablet view unavailable.');
  return basePath.replace(/\/$/, '');
}

// Authentication, record ownership and receipt verification belong to the
// host. Never fall back from an empty visit to a standalone synthetic record.
function renderTablet({ page, basePath = '', proof, officeProof, reviewProof, assignProof, displayRef, checkRef, receiptRef, visitPaths, refreshOnly,
  assignmentPath = visitPaths?.request, managePath = visitPaths?.prepare, hasReader, visit, closed, request,
  serviceProof, serviceCheckedAt, checkingVoice, discussTest,
  delivery, notice, setupMs, hangupAt, pendingHangupAt, assignment, linkedUntil, visitRevision, previousRevision,
  leadReview, leadDefaults, leadProof, leadUntil, leadRef, reviewPath, pairing, serviceChoices, now = Date.now() }) {
  const review = page === 'lead-review';
  if ((refreshOnly && page === 'proof') || (!Object.hasOwn(pages, page) && page !== 'display' && !review)
    || !instant(now)) throw new Error('Tablet view unavailable.');
  const base = tabletBase(basePath);
  const display = page === 'display';
  function pageUrl(name) {
    if (visitPaths === undefined || name === 'sample') return base + '/' + name;
    const path = visitPaths[name];
    const route = typeof path === 'string' && /^\/([a-z]+)\/[a-f0-9]{64}$/.exec(path);
    if (!route || route[1] !== (name === 'prepare' ? 'manage' : name)) throw new Error('Visit navigation unavailable.');
    return base + path;
  }
  const end = visit?.expiresAt ?? visit?.activeUntil;
  const linked = ['request', 'display', 'operations'].includes(page)
    && (waitingStates.has(assignment) || ['linked', 'declined', 'no_consent'].includes(assignment));
  const visibleUntil = linked ? linkedUntil : end;
  // The operator may still manage a visit after the phone link expires.
  // On linked pages, show the same deadline used to clear the view.
  const deadline = label => (visibleUntil < end ? 'Link expires' : label) + ' ' + time(visibleUntil);
  const active = instant(end) && instant(visibleUntil) && visibleUntil <= end && visibleUntil > now
    && !review && !['proof', 'sample'].includes(page);
  const business = review || (page === 'prepare' && !active && leadDefaults !== undefined);
  if (business && (!instant(leadUntil) || leadUntil <= now)) throw new Error('Business review expired.');
  const lifetime = business ? leadUntil - now : active ? visibleUntil - now : 0;
  const pendingMs = active && !display && !request && instant(pendingHangupAt) ? now - pendingHangupAt : undefined;
  if (!validAliasProjection(delivery, request, hangupAt, now)
    || (delivery?.aliasOnly && (!active || !linked || assignment !== 'linked'))) delivery = { status: 'held' };
  // A held or unfinished call takes precedence over the free-test discussion.
  // A delivery visit needs receipt evidence. A sender-free visit has no inbox.
  const receiptAt = delivery?.aliasOnly ? delivery.sylvaraObservedAt : delivery?.receivedAt;
  const complete = assignment === 'linked' && request?.callbackConfirmed === true
    && (delivery?.status === 'not_sent' || (['pending', 'uncertain', 'accepted'].includes(delivery?.status)
      && instant(receiptAt) && receiptAt >= (hangupAt ?? request.confirmedAt) && receiptAt <= now));
  const trial = discussTest === true && active && refreshOnly === true && page === 'request'
    && ((assignment === 'unassigned' && !request) || complete);
  // An assignment verifies a visit association, never the current carrier route.
  const routing = !refreshOnly && (assignment === 'unassigned' || (!hasReader && !assignment && !request))
    ? ' Telephone routing is off.' : '';
  const recheck = active && page === 'request'
    ? manualCheck(base, checkRef, receiptRef, assignment, request, delivery, refreshOnly === true, checkingVoice) : null;
  const assignmentUrl = active && page === 'request' && hasReader === true && assignment === 'unassigned' && !request
    && typeof assignmentPath === 'string' && /^\/request\/[a-f0-9]{64}$/.test(assignmentPath)
    ? base + assignmentPath : undefined;
  const manage = active && !display && typeof managePath === 'string' && /^\/manage\/[a-f0-9]{64}$/.test(managePath)
    ? base + managePath : undefined;
  // Back from Clean display can restore an already blanked Request.
  // Without a pending, visit-bound GET, offer only explicit navigation
  // to Prepare. Never recover a cached result or replay a submission.
  const returnTo = business ? (!review && typeof leadRef === 'string' && /^[a-f0-9]{64}$/.test(leadRef)
    ? base + '/lead-prepare/' + leadRef : undefined) : recheck?.returnTo ?? assignmentUrl ?? manage ?? base + '/prepare';
  const interactive = active || page === 'prepare' || review;
  const stopped = !visit && closed === 'stopped' && ['prepare', 'operations', 'request'].includes(page);
  const watch = (interactive || stopped) && !review ? channelAttribute('watch', visitRevision, refreshOnly) : '';
  const clear = watch && !display && (active || stopped) && previousRevision !== visitRevision
    ? channelAttribute('clear', previousRevision, refreshOnly) : '';
  const direct = refreshOnly && (active || clear) ? ' data-direct' : '';
  let body;
  if (review) {
    body = reviewLead(base, proof, leadReview, serviceChoices);
  } else if (page === 'sample') {
    body = sample();
  } else if (page === 'proof') {
    body = introduction('Synthetic data', 'Storage proof', 'This separate Development check uses a fictional request. It did not come from a telephone call.')
      + requestPanel(request, delivery, now, { example: true });
  } else if (page === 'operations') {
    body = introduction('Internal only', 'Operations', 'Only the current visit is shown.' + routing)
      + (active ? `<div class="split">${configuration(visit, base, proof, deadline('Ends'), pageUrl('request'), setupMs)}
          ${request ? deliveryPanel(delivery, now, { base, proof: officeProof, reviewProof, hangupAt }) : emptyRequest(assignment, true, pendingMs)}</div>`
        : `<section class="card"><h2>No active visit</h2><a href="${base}/prepare">Prepare a visit</a></section>`)
      + (refreshOnly ? '' : `<div class="actions"><a href="${pageUrl('proof')}">Storage proof</a>Historical test only</div>`);
  } else if (page === 'prepare') {
    body = active ? introduction('Active setup', visit.companyName, 'Stop this visit before changing its details.' + routing)
      + configuration(visit, base, proof, deadline('Ends'), pageUrl('request'))
      : prepare(base, proof, closed, leadDefaults, reviewPath, refreshOnly === true, pairing);
  } else if (active) {
    const link = typeof displayRef === 'string' && /^[0-9a-f]{64}$/.test(displayRef)
      ? `<a class="button" href="${base}/display/${displayRef}">Clean display</a>` : '';
    const practice = display && !request && assignment === 'unassigned';
    const inspect = page === 'request' && refreshOnly && !request && assignment === 'waiting'
      && pendingHangupAt === undefined && /^[a-f0-9]{64}$/.test(serviceProof);
    const service = inspect ? `<form method="post" action="${base}/check-service">${proofField(serviceProof)}
      <button type="submit">Check request service</button></form>` : '';
    if (inspect && instant(serviceCheckedAt) && serviceCheckedAt <= now) {
      notice = `Request service was running for this visit when checked ${time(serviceCheckedAt)}. ` + notice;
    }
    const assign = page === 'request' && assignmentUrl && refreshOnly && /^[a-f0-9]{64}$/.test(assignProof)
      ? `<form method="post" action="${base}/assign-call">${proofField(assignProof)}
          <button type="submit">Link approved test line</button></form>` : '';
    const continueLead = page === 'request' && typeof leadProof === 'string' && leadProof.trim()
      && ![proof, officeProof, receiptRef, checkRef].includes(leadProof)
      ? `<form method="post" action="${base}/lead-continue">${proofField(leadProof)}
          <button type="submit">Continue to Free-Test Request</button></form>` : '';
    const panel = (practice ? `<section class="card empty"><h2>Practice setup only</h2>
          <p>This visit shows the business setup. A service request appears only after a verified call.</p></section>`
        : requestPanel(request, delivery, now, { direct: refreshOnly, display, pendingMs,
          assignment: display && assignment !== 'waiting' ? undefined : assignment }))
      + (!display && !request && assignment === 'unassigned' ? practiceGuide(visit) : '');
    const controls = display ? '' : `<div class="actions">${assignmentUrl
        ? `<a class="button" href="${assignmentUrl}">Check assignment</a>` : ''}${assign}${service}${recheck?.control ?? ''}${link}${continueLead}
        <a href="${manage ?? base + '/prepare'}">Manage visit</a></div>
        <div class="bar"><span class="tag">${escape(deadline('Visit ends'))}</span>${stopForm(base, proof)}</div>`;
    // A full result can push Stop and the receipt check below a tablet screen.
    // Move the original controls together without duplicating their proofs.
    body = introduction('Current visit', visit.companyName, (display ? 'Fictional details only.'
      : 'Keep the iPad with you. Clean display hides controls while you stay signed in.') + routing)
      + (refreshOnly && request && !display
        ? `<div class="result-controls">${controls}</div>` + panel : panel + controls)
      + (trial ? walkthrough() : '');
  } else {
    body = introduction('Visit closed', 'No active visit', 'There is no current request to display.');
  }
  const nav = display || business || page === 'sample' ? '' : '<nav aria-label="Revenue Desk">' + Object.entries(pages)
    .filter(([path]) => path !== 'proof').map(([path, label]) =>
    `<a href="${pageUrl(path)}"${page === path ? ' aria-current="page"' : ''}>${label}</a>`).join('') + '</nav>';
  const status = notice && !display && page !== 'sample' ? `<p role="status" class="warning">${escape(notice)}</p>` : '';
  const privatePage = review ? ' data-business-review="Review closed. Reopen the selected Lead in Zoho CRM."'
    : business ? ' data-business-setup' : active && linked ? ' data-linked' : '';
  const expiry = lifetime ? ` data-lifetime="${Math.min(lifetime, 2147483647)}"${privatePage} hidden` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <meta name="format-detection" content="telephone=no,address=no,email=no">
    <title>${review ? 'Review business details' : display ? 'Current visit' : pages[page]} · Sylvara Revenue Desk</title>
    <style>${css}</style></head><body${display ? ' data-display' : ''}${expiry}${direct}${watch}${clear}${trial ? ' data-trial-plan' : ''}${manage ? ' data-manage="' + manage + '"' : ''}${interactive && !display && returnTo ? ' data-return-to="' + returnTo + '"' : ''}>
    <header><div class="wrap"><div class="brand">Sylvara<span>Revenue Desk</span></div>
      <span class="tag">Development</span>${nav}</div></header>
    <main class="wrap">${status}${body}</main>
    ${interactive || clear ? '<script>' + script + '</script>' : ''}${trial ? '<script>' + trialScript + '</script>' : ''}</body></html>`;
}

// Only a rejected setup is known to precede every write. A lost POST
// response must not offer a retry or reveal either business.
function renderVisitRecovery(status, display, basePath) {
  const invalid = !display && status === 400;
  const base = basePath === undefined ? '.' : tabletBase(basePath);
  const heading = invalid ? 'Check the setup' : status === 409 ? 'Visit changed' : 'State unconfirmed';
  const guidance = display ? 'Please return the iPad to the operator.'
    : invalid ? 'No visit started. Choose a residential plumbing scenario. '
      + 'Include its required service and use five-digit ZIP codes. Keep phone numbers out of the name and hours. '
      + 'Use 24/7 or a schedule like Mon-Fri 8 AM-5 PM CT. Review a saved name on the Lead.'
    : 'Do not repeat the action. Reopen your saved Sylvara bookmark and check Operations for the current visit.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <title>${heading} · Sylvara</title><style>${css}</style></head>
    <body class="closed"><main class="wrap"><section class="card"><h1>${heading}</h1>
    <p>${guidance}</p>
    ${invalid ? '<a class="button" href="' + base + '/prepare">Return to Prepare</a>' : ''}</section></main></body></html>`;
}

module.exports = { renderTablet, renderVisitRecovery, tabletHeaders, validAliasProjection };
