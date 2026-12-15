'use strict';

const { categoryChart } = require('../../revenue-desk-analytics/tools/report-packet-layout');
const { logoSvg } = require('../../revenue-desk-analytics/tools/report-brand');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');

const styles = readFileSync(join(__dirname, 'tablet.css'), 'utf8').replaceAll('\r\n', '\n');
const hash = createHash('sha256').update(styles).digest('base64');
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function response(status, body = '', location) {
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${hash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` };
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

function preparation(plan, token) {
  const options = values => values.map(value => `<option>${escape(value)}</option>`).join('');
  const group = (title, key) => `<fieldset><legend>${title}</legend><div class="choices">${plan[key].map(value =>
    `<label><input name="${key}" type="checkbox" value="${escape(value)}" checked>${escape(value)}</label>`).join('')}
    </div></fieldset>`;
  return `<section><form method="post" action="/prepare"><input type="hidden" name="proof" value="${token}">
    <div class="options"><label>Company<select name="companyName">${options(plan.choices.names)}</select></label>
    <label>Business hours<select name="hours">${options(plan.choices.hours)}</select></label></div>
    ${group('Services', 'services')}${group('Service ZIP codes', 'serviceArea')}
    <button type="submit">Prepare visit</button></form></section>`;
}

function requestView(row) {
  if (row?.conflict) return '<h2>Review needed</h2><p>Call details conflict. No result is available.</p>';
  if (!row?.report) {
    const status = !row ? 'Waiting for the call' : row.events ? 'Waiting for the second event' : 'Call in progress';
    return `<h2>${status}</h2><p>This page checks for a completed request every five seconds.</p>`;
  }
  const r = JSON.parse(row.report);
  const action = { internal_review: 'Review the request internally', urgent_unresolved: 'Urgent request unresolved',
    outside_scope: 'Outside service scope' }[r.action];
  const fit = { in_area: 'Service and ZIP code match', unsupported_service: 'Unsupported service',
    out_of_area: 'Outside service area' }[r.fit];
  return `<h2>${escape(r.issue)}</h2><p class="summary">${escape(r.summary)}</p>
    ${facts([['Caller', r.callerName], ['Confirmed callback', r.callbackNumber], ['Service address', r.serviceAddress],
      ['Service', r.service], ['Urgency', r.urgency === 'urgent' ? 'Urgent' : 'Routine'], ['Fit', fit]])}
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
    + (row.report ? `<p class="ref">Request ID <code>${escape(row.operationKey)}</code></p>` : '');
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
    </section>`;
}

function practice() {
  return `<section><h2>A slow kitchen drain</h2><p>Fictional practice scenario. Use only the sample details below.</p>
    ${facts([['Caller', 'Alex Sample'], ['Issue', 'The kitchen sink drains slowly. There is no flooding.'],
      ['Service address', '15 Fiction Lane, Sample City 00010'], ['First number', '(202) 555-0107'],
      ['Correction', 'Please use (202) 555-0109 instead.']])}
    <aside><strong>What to check</strong><p>Confirm the corrected number when it is read back.
    Only the final number should appear on the request.</p></aside></section>`;
}

function render({ page, plan, row, operations, eligible, archive, proof, resultPath, seconds }) {
  const result = page === 'result';
  const title = result ? plan.companyName : { prepare: 'Prepare a visit', operations: 'Operations',
    sample: 'Sample Seven-Day Report', scenario: 'Practice scenario' }[page];
  let body;
  if (result) {
    const details = row?.report && !row.conflict
      ? `<section><h2>Office handoff</h2>${facts(deliveryFacts(row))}</section>` : '';
    body = `<div class="result"><section>${requestView(row)}</section>${details}</div>
      <a class="button" href="${resultPath(plan)}">Refresh result</a>`;
  } else if (page === 'sample') {
    body = sampleReport();
  } else if (page === 'scenario') {
    body = practice();
  } else if (page === 'operations') {
    body = plan ? `<section><h2>${escape(plan.companyName)}</h2>${statusView(row)}
      ${row?.status && row.status !== 'failed' && !row.conflict && !row.officeRef ? form('reconcile', proof('reconcile', plan), 'Check receipt') : ''}
      </section>` : '<section>No active visit.</section>' + archive.map(p =>
      `<section><h2>${escape(p.companyName)}</h2><p>Closed visit · Receipt check only</p>
        ${form('reconcile', proof('reconcile', p), 'Check receipt')}</section>`).join('');
  } else if (plan) {
    body = `<section><h2>${escape(plan.companyName)}</h2>${describe(plan)}<div class="actions">
      <a class="button" href="${resultPath(plan)}">Open result</a>
      ${form('close', proof('close', plan), 'Close visit')}</div></section>`;
  } else {
    body = eligible.map(p => preparation(p, proof('prepare', p))).join('')
      || '<section>No approved visit is available.</section>';
  }
  const nav = result ? '' : `<nav><a href="/">Visits</a><a href="/scenario">Practice</a><a href="/sample">Sample report</a>${operations ? '<a href="/operations">Operations</a>' : ''}</nav>`;
  const expires = plan ? `<small>Visit ends at ${new Date(plan.route.expiresAt).toISOString().slice(11, 19)} UTC</small>` : '';
  const refresh = result && !row?.conflict && !row?.officeRef && row?.status !== 'failed'
    ? Math.min(seconds, row?.report ? 15 : 5) : seconds;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="refresh" content="${refresh}">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${result ? 'Current request' : escape(title)} · Sylvara</title><style>${styles}</style></head>
    <body><header><div class="brand">${logoSvg()}Sylvara</div>${nav}<small>Offline demo</small></header>
    <main><div class="eyebrow">${result ? 'Current request' : 'Revenue Desk'}</div>
    <h1>${escape(title)}</h1>${expires}${body}<footer>Fictional details only · No live service</footer></main></body></html>`;
}

module.exports = { response, render };
