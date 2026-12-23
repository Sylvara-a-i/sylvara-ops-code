'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderLocationView } = require('../lib/location-view');

const formToken = 'a'.repeat(64);
const ruleVersion = 'b'.repeat(64);
const original = {
  hours: 'Weeknights', area: 'North & West', services: ['Drains', 'Leak repair'],
  newCaller: 'callback', existingCaller: 'callback', callbackFallback: false,
};
const active = { ...original, existingCaller: 'warm_transfer', callbackFallback: true };
const other = { ...active, hours: 'Weekends', newCaller: 'warm_transfer' };
const view = {
  name: 'Sample Plumbing', office: 'North desk', version: 4, ruleVersion,
  current: 1, previous: 0, options: [original, active, other],
};
const render = changes => renderLocationView({ ...view, ...changes }, formToken);

test('location view identifies one Development version and shows complete current settings', () => {
  const html = render();
  assert.ok(html.startsWith('<!doctype html>'));
  for (const text of ['Development', view.name, view.office, 'Version 4', 'Live routing requires a separate release',
    'places no calls and sends no messages']) assert.ok(html.includes(text));
  const panel = html.match(/<section>[^]*?<\/section>/)[0];
  assert.match(panel, /New callers<\/dt><dd>Take a callback request/);
  assert.match(panel, /Existing callers<\/dt><dd>Warm transfer after office staff accept/);
  assert.match(panel, /If staff cannot take a transfer<\/dt><dd>Offer an approved callback/);
  for (const text of ['Weeknights', 'North &amp; West', 'Drains', 'Leak repair']) assert.ok(panel.includes(text));
  assert.doesNotMatch(panel, /Weekends|<button|<input|warm_transfer/);
});

test('each review exposes just the differences and posts one index with the two hidden fields', () => {
  const html = render({ actor: 'PRIVATE', locationId: 'PRIVATE', customer: 'PRIVATE' });
  assert.doesNotMatch(html, /PRIVATE|<(?:a|script|link|iframe|img|textarea|select)\b|\s(?:[\w-]*action|on\w+|src|href)=/i);
  assert.deepEqual(html.match(/<form\b[^>]*>/g), ['<form method="POST">']);
  assert.deepEqual(html.match(/<input\b[^>]*>/g), [
    `<input type="hidden" name="formToken" value="${formToken}">`,
    `<input type="hidden" name="ruleVersion" value="${ruleVersion}">`,
  ]);
  const form = html.match(/<form [^]*?<\/form>/)[0];
  assert.doesNotMatch(form, /Sample Plumbing|North desk|Drains|Leak repair|Service area/);
  assert.deepEqual(form.match(/<button[^>]*>[^<]*<\/button>/g), [
    '<button type="submit" name="option" value="0">Restore as new version</button>',
    '<button type="submit" name="option" value="2">Save preset 3</button>',
  ]);
  const [previous, next] = form.match(/<details>[^]*?<\/details>/g);
  assert.match(previous, /Previous settings .*Existing callers · If staff cannot take a transfer/);
  assert.match(previous, /<small>Proposed<\/small>Transfers off/);
  assert.match(next, /New callers · Hours/);
  assert.match(next, /<small>Current<\/small>Weeknights[^]*?<small>Proposed<\/small>Weekends/);
  assert.doesNotMatch(next, /Existing callers|Restore as new version/);
});

test('current settings alone need no form or token, and a previous preset must be explicit', () => {
  const html = render({ version: 1, current: 0, previous: null, options: [active] });
  assert.doesNotMatch(html, /<form|<button|<input|[ab]{64}/);
  assert.doesNotMatch(render({ previous: null }), /Restore as new version/);
});

test('labels are escaped in current settings and proposed changes, including service lists', () => {
  const label = `<b title="x">&'</b>`;
  const option = { ...active, hours: label, area: label, services: [label] };
  const html = render({ name: label, office: label, options: [original, option] });
  assert.doesNotMatch(html, /<b title|<\/b>/);
  assert.equal(html.split('&lt;b title=&quot;x&quot;&gt;&amp;&#39;&lt;/b&gt;').length - 1, 8);
});

test('status text is fixed and invalid state never produces a save form', () => {
  assert.equal(render({ message: 'ready' }), render());
  assert.match(render({ message: 'saved' }), /role="status">New version saved/);
  assert.match(render({ message: 'unchanged' }), /No new version was created/);
  assert.match(render({ message: 'stale' }), /role="alert">The settings changed\. Your update was not saved/);
  for (const changes of [{ message: 'constructor' }, { message: '<raw>' }, { version: 0 }, { current: -1 },
    { previous: 3 }, { ruleVersion: 'b'.repeat(63) }, { options: [original, { ...active, newCaller: 'other' }] },
    { options: [original, { ...active, callbackFallback: 'false' }] }]) {
    assert.throws(() => render(changes), /Location view unavailable/);
  }
  assert.throws(() => renderLocationView(view, formToken + '"'), /Location view unavailable/);
});
