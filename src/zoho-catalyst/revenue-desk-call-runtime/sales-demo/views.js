'use strict';

const { categoryChart } = require('../../revenue-desk-analytics/tools/report-packet-layout');
const { logoSvg } = require('../../revenue-desk-analytics/tools/report-brand');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');

const styles = readFileSync(join(__dirname, 'tablet.css'), 'utf8').replaceAll('\r\n', '\n');
const hash = createHash('sha256').update(styles).digest('base64');
const calculator = readFileSync(join(__dirname, 'ui-calculator.js'), 'utf8').replaceAll('\r\n', '\n');
const calculatorHash = createHash('sha256').update(calculator).digest('base64');
const calculatorScript = `<script>${calculator}</script>`;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function response(status, body = '', location) {
  const controls = body.includes(calculatorScript)
    ? `script-src 'sha256-${calculatorHash}'; connect-src 'none'; form-action 'none'`
    : "form-action 'self'";
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${hash}'; ${controls}; frame-ancestors 'none'; base-uri 'none'` };
  if (location) headers.Location = location;
  return new Response(body || (status >= 400 ? 'This view is unavailable.' : ''), { status, headers });
}

function facts(entries) {
  return '<dl>' + entries.map(([name, value]) =>
    `<div><dt>${name}</dt><dd>${escape(value)}</dd></div>`).join('') + '</dl>';
}

function describe(plan) {
  return facts([['Services', plan.services.join(' · ')], ['Hours', plan.hours],
    ['Service ZIP codes', plan.serviceArea.join(', ')]]);
}

function form(action, proof, label) {
  return `<form method="post" action="/${action}"><input type="hidden" name="proof" value="${proof}">
    <button type="submit">${label}</button></form>`;
}

const trades = { plumbing: 'Plumbing', hvac: 'Heating & cooling', garage_door: 'Garage doors' };

function preparation(plan, token) {
  const options = values => values.map(value => `<option>${escape(value)}</option>`).join('');
  const group = (title, key) => `<fieldset><legend>${title}</legend><div class="choices">${plan[key].map(value =>
    `<label><input name="${key}" type="checkbox" value="${escape(value)}" checked>${escape(value)}</label>`).join('')}
    </div></fieldset>`;
  return `<section><div class="eyebrow">${escape(trades[plan.trade || 'plumbing'])}</div>
    <h2>${escape(plan.companyName)}</h2>
    <form method="post" action="/prepare"><input type="hidden" name="proof" value="${token}">
    <div class="options"><label>Company<select name="companyName">${options(plan.choices.names)}</select></label>
    <label>Business hours<select name="hours">${options(plan.choices.hours)}</select></label></div>
    ${group('Services', 'services')}${group('Service ZIP codes', 'serviceArea')}
    <p class="hint">One call from the approved phone ending in ${escape(plan.route.testCaller.slice(-4))}.
      Check the phone before starting. This freezes the settings for this visit.</p>
    <button type="submit">Start demo</button></form></section>`;
}

function callCard(plan, viewer) {
  const { trade = 'plumbing', services, serviceArea } = plan;
  const service = services.find(name => /water heater/i.test(name)) || services[0];
  let issue = `I’d like someone to call me about ${service.toLowerCase()}.`;
  if (trade === 'plumbing' && /water heater/i.test(service)) issue = 'My water heater has a slow drip. Could someone call me back?';
  else if (trade === 'plumbing' && /drain/i.test(service)) issue = 'The kitchen sink drains slowly. Could someone call me back?';
  else if (trade === 'hvac' && /cooling|air condition|^ac$/i.test(service)) issue = 'My air conditioner runs but the house stays warm. Could someone call me back?';
  else if (trade === 'garage_door' && /door|opener/i.test(service)) issue = 'My garage door makes a noise as it opens. Could someone call me back?';
  const line = plan.route.receivingLine.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '+1 ($1) $2-$3');
  return `<h2>Waiting for the call</h2>
    ${viewer ? '' : `<p class="hint">Rehearsal only. Do not dial. The approved demo line is <strong>${escape(line)}</strong>.</p>`}
    <aside><strong>Practice with fictional details</strong>
      <p>Wait for the full notice. Press 1 once only if you agree. Otherwise hang up.</p></aside>
    ${facts([['Name', 'Casey Example'], ['Issue', issue],
      ['Address', '15 Fiction Lane, Sample City ' + serviceArea[0]], ['First number', '(202) 555-0107'],
      ['Correction', 'Please use (202) 555-0109 instead.']])}
    <p>Confirm the corrected number when you hear it. The request will appear here after the call.</p>`;
}

function requestView(row, plan, viewer) {
  if (row?.conflict) return '<h2>Review needed</h2><p>Call details conflict. No result is available.</p>';
  if (!row) return callCard(plan, viewer);
  if (!row?.report) {
    const status = row.events ? 'Checking the call details' : 'Call in progress';
    return `<h2>${status}</h2><p>This page checks for a completed request every five seconds.</p>`;
  }
  const r = JSON.parse(row.report);
  const action = { internal_review: 'Review the request internally', urgent_unresolved: 'Urgent request unresolved',
    outside_scope: 'Outside service scope', no_callback: 'No callback requested' }[r.action];
  const fit = { in_area: 'Service and ZIP code match', unsupported_service: 'Unsupported service',
    out_of_area: 'Outside service area' }[r.fit];
  const requested = { callback: 'Call back', information: 'Provide information', none: 'No action requested' };
  return `<h2>${escape(r.issue)}</h2><p class="summary">${escape(r.summary)}</p>
    ${facts([['Caller', r.callerName], ['Confirmed callback', r.callbackNumber], ['Service address', r.serviceAddress],
      ['Service', r.service], ['Urgency', r.urgency === 'urgent' ? 'Urgent' : 'Routine'], ['Fit', fit],
      ...(Object.hasOwn(requested, r.requestedAction) ? [['Caller request', requested[r.requestedAction]]] : [])])}
    <aside><strong>${action}</strong><p>No appointment, dispatch or callback has been arranged.</p></aside>`;
}

function deliveryFacts(row) {
  const status = { pending: 'Unconfirmed', accepted: 'Submitted', uncertain: 'Uncertain', failed: 'Failed' };
  return [['Notification', status[row.status] || 'No attempt'],
    ['Inbox receipt', row.inboxRef ? 'Verified · ' + new Date(row.receivedAt).toISOString() : 'Unverified'],
    ['Office acknowledgment', row.officeRef ? 'Acknowledged · ' + new Date(row.acknowledgedAt).toISOString() : 'Unconfirmed'],
    ['Human follow-up', 'Unverified']];
}

function statusView(row) {
  if (!row) return '<p>Waiting for a verified admission.</p>';
  if (row.conflict) return '<p>Conflicting evidence. Pause and reconcile the original request.</p>';
  return facts([['Call evidence', row.events + ' of 2 events'], ['Internal request', row.report ? 'Saved' : 'Pending'],
    ...deliveryFacts(row)])
    + (row.report ? `<p class="ref">Request ID <code>${escape(row.operationKey)}</code></p>` : '')
    + (row.status === 'failed' ? '<aside>Delivery failed. Review the rejection before authorizing any recovery.</aside>'
      : row.status && !row.inboxRef ? '<aside>Receipt unverified. Check the original message. Do not resend.</aside>' : '');
}

// These illustrative category counts are presentation-only. The shared chart
// uses a numeric list for small samples. No session facts or receipts enter it.
function sampleReport() {
  const mix = [
    { category: 'new_job_opportunities', calls: 2 },
    { label: 'Existing customer', calls: 1 },
    { label: 'Outside service area', calls: 1 },
  ];
  return `<section><h2>Monday through Sunday</h2>
    <p class="summary">Illustrative figures only. This sample is separate from every visit.</p>
    <div class="example"><strong>Why people called</strong>${categoryChart(mix)}</div>
    <aside><strong>Office review</strong><p>Check which inquiries received a response before counting any booked work.</p></aside>
    </section><section><div class="eyebrow">Example only</div><h2>How many jobs cover the cost?</h2>
    <p>Divide the total monthly cost, including usage, by the amount left from one extra completed job after direct costs.
      Round up to the next whole job.</p>
    <aside class="math"><strong>Sample break-even point · 2 jobs</strong>
      <p>If a month costs 1.6 times the contribution from one job, it takes two extra paid jobs to cover that cost.</p></aside>
    <p class="ref">This illustration uses no customer results or pricing. A captured call alone earns no revenue.</p></section>
    <section id="estimate" hidden><div class="eyebrow">Private calculation</div>
      <h2>Estimate your break-even point</h2>
      <p>Include all monthly charges. For each extra paid job, subtract labor, materials and other direct costs from the amount collected.</p>
      <div class="options">
        <label>Total monthly cost (USD)
          <input id="monthly-cost" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"></label>
        <label>Gross contribution per completed job (USD)
          <input id="job-contribution" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"></label>
      </div>
      <output id="job-count" for="monthly-cost job-contribution" aria-live="polite"></output>
      <button id="clear-estimate" type="button">Clear amounts</button>
      <p class="ref">This estimate stays on this device and clears when you switch away. The calculator sends and saves nothing.</p>
    </section>${calculatorScript}`;
}

function practice() {
  return `<section><h2>A slow kitchen drain</h2><p>Fictional practice scenario. Use only the sample details below.</p>
    ${facts([['Caller', 'Alex Sample'], ['Issue', 'The kitchen sink drains slowly. There is no flooding.'],
      ['Service address', '15 Fiction Lane, Sample City 00010'], ['First number', '(202) 555-0107'],
      ['Correction', 'Please use (202) 555-0109 instead.']])}
    <aside><strong>What to check</strong><p>Confirm the corrected number when it is read back.
    Only the final number should appear on the request.</p></aside></section>`;
}

function nextSteps() {
  return `<section><h2>Continue in CRM</h2>
    <p>First look for the existing Lead or Deal. Use only information the representative has agreed to share.</p>
    <details><summary>Start a free-test request</summary>
    <p>Open the matching Lead and choose <strong>Start Free-Test Request</strong>. Review the submitted request before converting once.</p></details>
    <details><summary>Resume an existing setup</summary>
    <p>Return to the original Deal. Check the access status and issue time before opening setup.
      If issuance is uncertain, reconcile the existing link first. Signing and activation are separate decisions.</p></details>
    <details><summary>Arrange a setup visit</summary>
    <p>Agree on a time and time zone with the representative. In CRM, check for an existing activity on the matching record.
      Record the agreed visit once and verify it appears there. This screen does not schedule a visit or send an invitation.</p></details>
    <details><summary>Save for follow-up</summary>
    <p>Confirm permission to follow up and the preferred time and channel. In CRM, update the existing task or add one
      to the matching record. Verify its owner and due date. Leave setup and activation unchanged.</p></details>
    <aside>These are manual steps. This demo creates no CRM entry, reminder, invitation or activation.</aside>
    </section><a class="button" href="/">Return to visits</a>`;
}

function render({ page, plan, row, operations, viewer, eligible, archive, archivePage = 1, more, proof, resultPath, seconds }) {
  const result = page === 'result';
  const title = result ? plan.companyName : { prepare: 'Prepare a visit', operations: 'Operations',
    sample: 'Sample Seven-Day Report', scenario: 'Practice scenario', next: 'Choose the next step' }[page];
  let body;
  if (result) {
    const details = row?.report && !row.conflict
      ? `<section><h2>Office handoff</h2>${facts(deliveryFacts(row))}</section>` : '';
    const actions = viewer
      ? '<a class="button" href="/present/sample">View the sample report</a><a href="/present">Refresh visit</a>'
      : `${form('present', proof('present', plan), 'Lock for viewing')}<a href="/">Manage visit</a>`;
    body = `<div class="actions handover">${actions}</div>
      ${viewer ? '' : '<p class="hint">Lock before handing over the iPad. Sign in again to manage the visit.</p>'}
      <div class="result"><section>${requestView(row, plan, viewer)}</section>${details}</div>`;
  } else if (page === 'sample') {
    body = (viewer ? '<a class="button" href="/present">Back to this visit</a>' : '') + sampleReport();
  } else if (page === 'scenario') {
    body = practice();
  } else if (page === 'next') {
    body = nextSteps();
  } else if (page === 'operations') {
    const list = n => n === 1 ? '/operations' : '/operations/' + n;
    const action = archivePage === 1 ? 'reconcile' : 'reconcile/' + archivePage;
    body = plan ? `<section><h2>${escape(plan.companyName)}</h2>${describe(plan)}${statusView(row)}
      ${row?.status && row.status !== 'failed' && !row.conflict && !row.officeRef ? form('reconcile', proof('reconcile', plan), 'Check receipt') : ''}
      <p><a href="/operations/analytics">View private demo metrics (JSON)</a></p>
      <a href="/">Manage or close visit</a></section>` : '<section>No active visit.</section>'
      + archive.map(({ plan: p, prepared, awaitingInbox }) =>
        `<section><h2>${escape(p.companyName)}</h2><p>Closed visit · ${new Date(prepared).toISOString()}</p>
        <p>${awaitingInbox ? 'Inbox receipt unverified' : 'Waiting for office acknowledgment'}</p>
        ${form(action, proof('reconcile', p), 'Check receipt')}</section>`).join('')
      + (archivePage > 1 ? `<a href="${list(archivePage - 1)}">Previous visits</a>` : '')
      + (more ? `<a href="${list(archivePage + 1)}">More visits</a>` : '');
  } else if (plan) {
    body = `<section><h2>${escape(plan.companyName)}</h2>${describe(plan)}<div class="actions">
      <a class="button" href="${resultPath(plan)}">Open result</a>
      ${form('close', proof('close', plan), 'Close visit')}</div></section>`;
  } else {
    body = eligible.length ? '<p class="summary">Choose an approved company. Adjust its services, hours and coverage if needed.</p>'
      + eligible.map(p => preparation(p, proof('prepare', p))).join('') : '<section>No approved visit is available.</section>';
  }
  const nav = result || viewer ? '' : `<nav><a href="/">Visits</a><a href="/scenario">Practice</a><a href="/sample">Sample report</a>${operations ? '<a href="/operations">Operations</a>' : ''}</nav>`;
  const expires = plan && !viewer ? `<small>Visit ends at ${new Date(plan.route.expiresAt).toISOString().slice(11, 19)} UTC</small>` : '';
  // The sample contains only static examples and a private calculator.
  // A five-second result refresh would repeatedly erase its in-progress inputs.
  const refresh = result ? Math.min(seconds, 5) : seconds;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="refresh" content="${refresh}">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="format-detection" content="telephone=no">
    <title>${result ? 'Current request' : escape(title)} · Sylvara</title><style>${styles}</style></head>
    <body><header><div class="brand">${logoSvg()}Sylvara</div>${nav}<small>Offline demo</small></header>
    <main><div class="eyebrow">${result ? 'Current request' : 'Revenue Desk'}</div>
    <h1>${escape(title)}</h1>${expires}${body}<footer>Fictional details only · No live service</footer></main></body></html>`;
}

module.exports = { response, render };
