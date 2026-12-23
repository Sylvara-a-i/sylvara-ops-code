'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchSetup, isCurrentSetup } = require('../lib/launch-setup');
const { renderLocationView } = require('../lib/location-view');
const { decideCoverage } = require('../lib/launch-coverage');
const { coverageEvidence } = require('./helpers/launch-coverage');
const { locationFixture } = require('./helpers/launch-setup');
const { THURSDAY } = require('./helpers/office-follow-through');

test('a draft, a customer decision and an active configuration are separate facts', async () => {
  const f = locationFixture();
  const dry = f.setup.dryRun(f.rows[0], THURSDAY);
  assert.equal(dry.status, 'draft');
  assert.equal(dry.runtimeAuthority, false);
  assert.equal(await isCurrentSetup(dry), false);
  const current = await f.verify();
  assert.equal(await isCurrentSetup(current), true);
  assert.equal(current.runtimeAuthority, false);
  assert.equal(current.transfer.ruleVersion, current.revision.ruleVersion);
  assert.equal(current.appointments.policyVersion, current.revision.ruleVersion);
  assert.equal(current.coverage.ruleVersion, current.revision.ruleVersion);
  assert.ok(Object.isFrozen(current.appointments.policy.services[0]));
  const trace = coverageEvidence(current.coverage, THURSDAY + 60000);
  assert.equal(decideCoverage(current.coverage, trace, THURSDAY + 60000).disposition, 'admission_required');
  assert.equal(await isCurrentSetup({ ...current }), false);
  const { formToken, view } = await f.editor.open();
  const html = renderLocationView(view, formToken);
  assert.match(html, /Draft settings/);
  assert.match(html, /New caller handoff/);
  assert.match(html, /Existing caller handoff/);
  assert.match(html, /Routine visits/);
  assert.match(html, /Confirm only after the calendar and job record agree/);
  assert.match(html, /Office schedules all visits/);
  assert.doesNotMatch(html, /name="allowRoutineBooking"/);
  const incomplete = structuredClone(view);
  delete incomplete.options[2].allowRoutineBooking;
  assert.throws(() => renderLocationView(incomplete, formToken));
  assert.match(html, /Flag for backup after 45 minutes/);
  assert.match(html, /Flag for backup after 10 minutes/);
  assert.ok(!html.includes(f.site.reportDestinationId) && !html.includes(f.site.pairingId));
  assert.equal((await f.choose(1)).view.message, 'saved');
  assert.equal(await f.verify(), null);
  assert.equal(await isCurrentSetup(current), true);
  f.accept();
  assert.equal(await isCurrentSetup(current), false);
  assert.equal((await f.verify()).backupMinutes, 10);
  assert.equal((await f.choose(0)).view.message, 'saved');
  assert.equal(await f.verify(), null);
  f.accept();
  const restored = await f.verify();
  assert.equal(restored.revision.action, 'restore');
  assert.notEqual(restored.revision.ruleVersion, current.revision.ruleVersion);
  assert.equal(restored.backupMinutes, 45);
});

test('two locations share code but cannot inherit a decision, a service change or a route', async () => {
  const f = locationFixture();
  const other = locationFixture({ companyId: 'shop-two', locationId: 'location-two' });
  const [a, b] = await Promise.all([f.verify(), other.verify()]);
  assert.notEqual(a.revision.scope, b.revision.scope);
  assert.equal(await f.verify(other.rows[0]), null);
  assert.equal(await f.setup.verify(f.rows[0], other.readers), null);
  assert.equal(decideCoverage(b.coverage, coverageEvidence(a.coverage, THURSDAY), THURSDAY).disposition, 'hold');
  const changed = structuredClone(f.site);
  changed.calendar.travelMinutes++;
  assert.equal(await createLaunchSetup(changed).verify(f.rows[0], f.readers), null);
  f.release.permission = 'withdrawn';
  assert.equal(await isCurrentSetup(a), false);
  assert.equal(await isCurrentSetup(b), true);
  other.approval.approvalId = other.release.approvalId = 'c'.repeat(64);
  assert.equal(await isCurrentSetup(b), false);
});

test('unconfirmed suggestions and an unfitted or stale setup cannot be used as a release', async () => {
  for (const patch of [
    { facts: 'suggested' }, { decision: 'pending' }, { approvedAt: THURSDAY + 1000 },
    { approvedAt: THURSDAY - 700000 }, { approvedBy: '' },
  ]) {
    const f = locationFixture();
    Object.assign(f.approval, patch);
    assert.equal(await f.verify(), null);
  }
  for (const patch of [
    { status: 'staged' }, { tests: 'pending' }, { approvalId: 'a'.repeat(64) }, { observedRuleAt: THURSDAY + 1 },
    { permission: 'unknown' }, { routeRef: 'b'.repeat(64) }, { pairingId: 'other' }, { integrationVersion: 'old' },
    { reportDestinationId: 'elsewhere' }, { validUntil: THURSDAY }, { observedAt: THURSDAY - 1 },
  ]) {
    const f = locationFixture();
    Object.assign(f.release, patch);
    assert.equal(await f.verify(), null);
  }
  let at = THURSDAY;
  const f = locationFixture({ now: () => at });
  const action = await f.verify();
  at += 5000;
  assert.equal(await isCurrentSetup(action), false);
  const read = f.readers.readRelease;
  f.readers.readRelease = () => {
    f.approval.decision = 'withdrawn';
    return read();
  };
  assert.equal(await f.verify(), null);
});

test('bad service area, operating policy, staffing or isolation cannot enter the location catalog', () => {
  const { site } = locationFixture();
  for (const change of [
    x => { x.mainRef = x.numberRef; }, x => { x.backupOwnerId = x.ownerId; },
    x => { x.excludedServices.push('Drain'); }, x => { x.calendar.postalCodes = []; },
    x => { x.calendar.timeZone = 'America/Denver'; }, x => { x.transferHours.timeZone = 'America/Denver'; },
    x => { x.presets[0].backupMinutes = 0; }, x => { x.presets[0].backupMinutes = x.dueMinutes + 1; },
    x => { delete x.presets[0].allowRoutineBooking; }, x => { x.presets[0].allowRoutineBooking = 'false'; },
    x => { x.binding.profile = 'free_test'; }, x => { x.extra = 'unverified'; },
  ]) {
    const changed = structuredClone(site);
    change(changed);
    assert.throws(() => createLaunchSetup(changed));
  }
});
