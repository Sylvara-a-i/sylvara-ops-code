'use strict';

const { createHash } = require('node:crypto');
const { createLaunchSetup } = require('../../lib/launch-setup');
const { coveragePlan } = require('./launch-coverage');
const { appointmentFixture } = require('./launch-appointment');
const { THURSDAY } = require('./office-follow-through');

function locationFixture({ companyId = 'fixture-company', locationId = 'fixture-shop', now = () => THURSDAY,
  coverageMode = 'AfterHoursOnly' } = {}) {
  const route = coveragePlan();
  const line = type => createHash('sha256').update(JSON.stringify([type, companyId, locationId])).digest('hex');
  const binding = { ...route.binding, companyId, destinationId: 'dispatch-' + companyId };
  const pair = appointmentFixture({ binding, locationId });
  const calendar = pair.config.policy;
  pair.close();
  const regular = { coverageMode, ringSeconds: 0, newCaller: 'callback',
    existingCaller: 'warm_transfer', callbackFallback: true, backupMinutes: 45, allowRoutineBooking: true };
  const site = { templateVersion: 'plumbing-one', name: 'Example Plumbing', office: 'Dispatch team',
    serviceArea: 'North', binding, locationId, ownerId: 'dispatcher', backupOwnerId: 'supervisor',
    mainRef: line('business'), numberRef: line('forwarding'), businessHours: route.businessHours,
    customHours: null, transferHours: route.businessHours, calendar,
    pairingId: 'fixture-pair', integrationVersion: 'pair-v1', reportDestinationId: 'reports-' + companyId,
    urgentPolicyId: 'route-to-staff', excludedServices: ['fixtures'], dueMinutes: 60,
    presets: [regular, { ...regular, backupMinutes: 10 }, { ...regular, allowRoutineBooking: false }] };
  const setup = createLaunchSetup(site);
  const actor = 'd'.repeat(64);
  const token = 'e'.repeat(64);
  const rows = [setup.initial(0, actor, now() - 600000)];
  const validity = () => ({ ...setup.key, observedAt: now(), validUntil: now() + 5000 });
  const editor = setup.editor({
    now,
    authorize: async () => [{ ...validity(), actor, permission: 'edit', formToken: token }],
    readDraft: async () => [{ ...validity(), current: rows.at(-1), previous: rows.at(-2) ?? null }],
    append: async ({ expected, next }) => {
      if (expected === rows.at(-1).ruleVersion) rows.push(next);
    },
  });
  const choose = option => editor.save({ option: String(option), ruleVersion: rows.at(-1).ruleVersion, formToken: token });
  let approval, release;
  function accept(draft = rows.at(-1), at = now()) {
    const prepared = setup.dryRun(draft, now());
    const approvalId = String(draft.sequence).padStart(64, '0');
    approval = { approvalId, ruleVersion: draft.ruleVersion, approvedBy: 'f'.repeat(64), approvedAt: at,
      facts: 'confirmed_by_company', decision: 'approved' };
    release = { approvalId, ruleVersion: draft.ruleVersion, observedRuleAt: at, status: 'active', permission: 'current',
      activationReference: 'active-one', tests: 'passed', reportDestinationId: site.reportDestinationId,
      routeRef: prepared.coverage.routeRef, pairingId: site.pairingId, integrationVersion: site.integrationVersion };
  }
  accept(rows[0], now() - 500000);
  const readers = { now, readApproval: async () => [{ ...validity(), ...approval }],
    readRelease: async () => [{ ...validity(), ...release }] };
  const verify = (draft = rows.at(-1)) => setup.verify(draft, readers);
  return { site, rows, setup, editor, choose, accept, verify, readers,
    get approval() { return approval; }, get release() { return release; } };
}

module.exports = { locationFixture };
