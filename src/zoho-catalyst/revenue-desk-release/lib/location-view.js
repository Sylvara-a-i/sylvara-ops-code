'use strict';

const { createHash } = require('node:crypto');

const messages = {
  ready: '',
  saved: 'New version saved in Development.',
  unchanged: 'These settings are already current. No new version was created.',
  stale: 'The settings changed. Your update was not saved. Review the current version and choose again.',
};

function requireValid(ok) {
  if (!ok) throw new TypeError('Location view unavailable.');
}

function escape(value) {
  requireValid(typeof value === 'string');
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function handling(value) {
  requireValid(value === 'callback' || value === 'warm_transfer');
  return value === 'callback' ? 'Take a callback request' : 'Warm transfer after office staff accept';
}

function settings(option) {
  requireValid(Array.isArray(option?.services) && typeof option.callbackFallback === 'boolean');
  const managed = Object.hasOwn(option, 'backupMinutes');
  requireValid(managed === Object.hasOwn(option, 'allowRoutineBooking'));
  if (managed) requireValid(typeof option.allowRoutineBooking === 'boolean'
    && Number.isSafeInteger(option.backupMinutes) && option.backupMinutes > 0 && option.backupMinutes <= 1440);
  const services = Array.from(option.services, service => `<li>${escape(service)}</li>`);
  return [
    ...(managed ? [['Routine visits', option.allowRoutineBooking
      ? 'Offer eligible times. Confirm only after the calendar and job record agree.'
      : 'Office schedules all visits. Do not offer a time.']] : []),
    [managed ? 'New caller handoff' : 'New callers', handling(option.newCaller)],
    [managed ? 'Existing caller handoff' : 'Existing callers', handling(option.existingCaller)],
    ['If staff cannot take a transfer', option.callbackFallback ? 'Offer an approved callback'
      : [option.newCaller, option.existingCaller].includes('warm_transfer') ? 'Hold for review' : 'Transfers off'],
    ['Hours', escape(option.hours)],
    ...(managed ? [['Unclaimed request', 'Flag for backup after ' + option.backupMinutes
      + (option.backupMinutes === 1 ? ' minute' : ' minutes')]] : []),
    ['Service area', escape(option.area)],
    ['Services', services.length ? `<ul>${services.join('')}</ul>` : 'None selected'],
  ];
}

function review(rows, current, index, previous) {
  const changes = rows.map(([label, value], i) => ({ label, value, prior: current[i][1] }))
    .filter(change => change.prior !== change.value);
  if (!changes.length) return '';
  const title = previous ? 'Previous settings' : `Preset ${index + 1}`;
  const action = previous ? 'Restore as new version' : `Save preset ${index + 1}`;
  const fields = changes.map(change => change.label).join(' · ');
  const comparison = changes.map(({ label, prior, value }) =>
    `<div><dt>${label}</dt><dd><small>Current</small>${prior}</dd>
    <dd><small>Proposed</small>${value}</dd></div>`);
  return `<details><summary>${title} <span>· ${fields}</span></summary>
    <dl class="changes">${comparison.join('')}</dl>
    <button type="submit" name="option" value="${index}">${action}</button></details>`;
}

// The server supplies a single authorized location. Its display labels never become form fields.
function renderLocationView(view, formToken) {
  const { name, office, version, ruleVersion, current, previous, options, message = 'ready' } = view;
  const validIndex = i => Number.isInteger(i) && i >= 0 && i < options.length;
  requireValid(Array.isArray(options) && validIndex(current) && (previous === null || validIndex(previous))
    && Number.isSafeInteger(version) && version >= 1 && typeof message === 'string' && Object.hasOwn(messages, message)
    && [formToken, ruleVersion].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
  const presets = Array.from(options, settings);
  const active = presets[current];
  requireValid(presets.every(preset => preset.length === active.length));
  const rows = active.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`);
  const choices = presets.map((preset, i) => i === current ? '' : review(preset, active, i, i === previous)).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="format-detection" content="telephone=no">
<title>Location call flow · Sylvara Revenue Desk</title><style>${styles}</style></head>
<body><header><div class="wrap bar"><strong>Sylvara Revenue Desk</strong><span>Development</span></div></header>
<main class="wrap"><p class="label">Location call flow</p>
<h1><bdi>${escape(name)}</bdi></h1><p>Office · <bdi>${escape(office)}</bdi></p>
${messages[message] ? `<p role="${message === 'stale' ? 'alert' : 'status'}">${messages[message]}</p>` : ''}
<section><div class="bar"><h2>${Object.hasOwn(options[current], 'backupMinutes') ? 'Draft settings' : 'Current settings'}</h2><strong>Version ${version}</strong></div>
<dl>${rows.join('')}</dl></section>
<h2>${choices ? 'Review a preset' : 'No other presets available'}</h2>
<p>Saving only updates this location in Development. It places no calls and sends no messages.
Live routing requires a separate release.</p>
${choices ? `<form method="POST">
<input type="hidden" name="formToken" value="${formToken}">
<input type="hidden" name="ruleVersion" value="${ruleVersion}">
${choices}</form>` : ''}
</main></body></html>`;
}

const styles = `
* { box-sizing: border-box }
:root { --ink: #122f44; --muted: #455e6c; --accent: #08685e; --line: #d6e2df;
  color: var(--ink); background: #f8f8f4; font: 100%/1.5 -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif }
body, h1, h2, p, dl, dd, ul { margin: 0; padding: 0; overflow-wrap: anywhere }
.wrap { width: min(91%, 48rem); margin: auto }
.bar { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap }
header { background: white; border-bottom: 1px solid var(--line); padding: 1rem 0 }
header span { background: #e5f4ef; padding: .25rem .75rem; border-radius: 2rem; font-size: .875rem }
main { padding: clamp(1.5rem, 4vw, 3rem) 0 4rem }
h1, h2 { line-height: 1.16; letter-spacing: -.03em }
h1 { font-size: clamp(2rem, 5vw, 2.75rem); margin: .3rem 0 }
h2 { font-size: 1.35rem }
h2 + p { margin-top: .5rem }
p, dt, small { color: var(--muted) }
.label, header span, section strong, summary { color: var(--accent); font-weight: 650 }
.label, small { display: block; text-transform: uppercase; letter-spacing: .08em; font-size: .8rem }
[role] { padding: .9rem 1rem; margin-top: 1rem; background: #e5f4ef; color: #07544c }
[role=alert] { background: #fff0d7; color: #753810 }
section, details { padding: 0 clamp(1rem, 3vw, 1.5rem); background: white; border: 1px solid var(--line); border-radius: 1rem }
section { margin: 1.5rem 0 1.75rem; padding-bottom: .5rem }
section .bar { padding: 1.15rem 0 }
dl div { display: grid; grid-template-columns: 32% 1fr; gap: .25rem .8rem; border-top: 1px solid var(--line); padding: .75rem 0 }
dd { font-weight: 600 }
ul { list-style: none }
li { display: inline }
li + li::before { content: ' · ' }
details { margin-top: .85rem }
summary, button { cursor: pointer; min-height: 48px; touch-action: manipulation }
summary { padding: 1rem 0 }
summary span, .changes dd:first-of-type { color: var(--muted); font-weight: 450 }
.changes div { grid-template-columns: 27% 1fr 1fr }
.changes dd:last-child { color: var(--accent) }
button { border: none; background: var(--accent); color: white; font: inherit; font-weight: 650;
  padding: .75rem 1.25rem; margin: .5rem 0 1.25rem; border-radius: .75rem }
button:hover { background: #07544c }
:focus-visible { outline: 3px solid #a74c07; outline-offset: 4px }
@media (max-width: 36rem) {
  dl div, .changes div { grid-template-columns: 1fr }
  .changes dt { font-weight: 650; color: var(--ink) }
  .changes dd { margin-top: .35rem }
  button { width: 100% }
}`;

// Restrict styling to the fixed sheet. No client code or remote resources.
const styleHash = createHash('sha256').update(styles).digest('base64');

module.exports = { renderLocationView, styleHash };
