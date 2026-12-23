'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { createLocationSettings } = require('./location-settings');
const { installedOfficeReview } = require('./launch-installed-office');
const { reviewCoverage, reviewSchedule } = require('./launch-coverage');
const { schedule, id, time, snapshot } = require('./launch-appointment-policy');
const { exact, records, reference } = require('./carrier-evidence');

const versions = new WeakMap();
const labels = Object.freeze({ AfterHoursOnly: 'After hours', NoAnswerOverflowOnly: 'Daytime overflow',
  AfterHoursAndOverflow: 'After hours and daytime overflow', AlwaysOn: 'Every day, all hours',
  CustomHours: 'Approved custom hours' });
const businessFields = ['binding', 'locationId', 'templateVersion', 'name', 'office', 'serviceArea',
  'mainRef', 'numberRef', 'businessHours', 'customHours', 'transferHours', 'ownerId', 'backupOwnerId',
  'dueMinutes', 'reportDestinationId', 'urgentPolicyId', 'excludedServices', 'pairingId',
  'integrationVersion', 'calendar', 'presets'];
const proofFields = ['scope', 'catalog', 'ruleVersion', 'observedAt', 'validUntil', 'approvalId'];
const approvalFields = [...proofFields, 'approvedBy', 'approvedAt', 'facts', 'decision'];
const readbackFields = [...proofFields, 'status', 'observedRuleAt', 'activationReference',
  'routeRef', 'pairingId', 'integrationVersion', 'reportDestinationId', 'permission', 'tests'];

function requireValid(condition) {
  if (!condition) throw new Error('Location setup requires review.');
}

function coverageLabel(route) {
  if (!route.answering) {
    const delay = route.ringSeconds ? ' after ' + route.ringSeconds + ' seconds' : '';
    return labels[route.coverageMode] + delay;
  }
  const { staff, onCall } = route.answering;
  const rule = value => {
    if (!value) return 'Sylvara first';
    if (value.condition === 'busy') return 'busy only';
    return (value.condition === 'either' ? 'busy or ' : '') + 'no answer after ' + value.ringSeconds + 's';
  };
  if (route.coverageMode === 'AfterHoursAndOverflow') return 'Day · ' + rule(staff) + ' / Night · ' + rule(onCall);
  return labels[route.coverageMode] + ' · ' + rule(staff || onCall);
}

function compile(source) {
  const site = snapshot(source);
  requireValid(exact(site, businessFields) && [site.ownerId, site.backupOwnerId, site.reportDestinationId,
    site.urgentPolicyId, site.pairingId, site.integrationVersion, site.templateVersion].every(id)
    && site.ownerId !== site.backupOwnerId && Number.isSafeInteger(site.dueMinutes)
    && site.dueMinutes > 0 && site.dueMinutes <= 1440);
  const calendar = schedule(site.calendar).policy;
  const services = calendar.services.map(item => item.code);
  const exclusions = records(site.excludedServices, 40, 0);
  const serviceNames = [...services, ...exclusions].map(name => {
    requireValid(id(name));
    return name.toLowerCase();
  });
  requireValid(new Set(serviceNames).size === serviceNames.length);
  const businessHours = reviewSchedule(site.businessHours);
  const transferHours = reviewSchedule(site.transferHours);
  requireValid([transferHours.timeZone, calendar.timeZone].every(zone => zone === businessHours.timeZone));
  const presets = records(site.presets, 12);
  requireValid((site.customHours !== null) === presets.some(item => item.coverageMode === 'CustomHours'));
  // Never mix earlier choices into a new location's signed menu.
  requireValid(presets.every(preset => Object.hasOwn(preset, 'answering') === Object.hasOwn(presets[0], 'answering')));
  const coverage = (preset, ruleVersion) => reviewCoverage({ binding: site.binding,
    locationId: site.locationId, mainRef: site.mainRef, numberRef: site.numberRef, businessHours,
    customHours: preset.coverageMode === 'CustomHours' ? site.customHours : null,
    coverageMode: preset.coverageMode, ruleVersion, ...(Object.hasOwn(preset, 'answering')
      ? { answering: preset.answering } : { ringSeconds: preset.ringSeconds }) });
  const options = presets.map(preset => {
    const rule = Object.hasOwn(preset, 'answering') ? 'answering' : 'ringSeconds';
    requireValid(exact(preset, ['coverageMode', rule, 'newCaller', 'existingCaller',
      'callbackFallback', 'backupMinutes', 'allowRoutineBooking']) && preset.backupMinutes <= site.dueMinutes);
    const route = coverage(preset, site.templateVersion);
    return { hours: coverageLabel(route), area: site.serviceArea, services,
      newCaller: preset.newCaller, existingCaller: preset.existingCaller,
      callbackFallback: preset.callbackFallback, backupMinutes: preset.backupMinutes,
      allowRoutineBooking: preset.allowRoutineBooking };
  });
  // The exact calendar, business facts, owners and other non-editor inputs
  // are part of the existing location catalog. Changing any invalidates the
  // earlier approval, even when the human-readable preset labels look alike.
  const templateVersion = createHash('sha256').update(JSON.stringify(['managed-location/1', site])).digest('hex');
  const settings = createLocationSettings({ binding: site.binding, locationId: site.locationId, templateVersion,
    name: site.name, office: site.office, options });
  return { site, settings, coverage, transferHours, calendar };
}

/**
 * Build the existing draft editor and a read-only Development preflight from
 * one company-owned configuration. An operator save or a public suggestion
 * cannot satisfy the independent customer decision and installed readback.
 */
function createLaunchSetup(input) {
  const { site, settings, coverage, transferHours, calendar } = compile(input);
  const { binding, locationId, ownerId, backupOwnerId, dueMinutes, pairingId, integrationVersion,
    reportDestinationId, urgentPolicyId } = site;
  const scope = Object.freeze({ companyId: binding.companyId, locationId,
    environment: binding.environment, profile: binding.profile });

  // Transfer eligibility uses the approved job scope even in office-only
  // mode. Do not expose slot lengths or calendar authority to this reader.
  const services = Object.freeze(calendar.services.map(({ code, intent }) => Object.freeze({ code, intent })));

  function dryRun(draft, at) {
    const revision = settings.inspectDraft(draft, at);
    const selected = site.presets[revision.option];
    const { ruleVersion } = revision;
    const transfer = [selected.newCaller, selected.existingCaller].includes('warm_transfer');
    return Object.freeze({ scope, revision, coverage: coverage(selected, ruleVersion),
      ownerId, backupOwnerId, dueMinutes, backupMinutes: selected.backupMinutes, reportDestinationId, urgentPolicyId,
      // A reviewed calendar identifies the pairing. The selected preset
      // separately controls whether this location can offer routine visits.
      appointments: selected.allowRoutineBooking ? Object.freeze({ binding, locationId,
        ownerId, backupOwnerId, pairingId, integrationVersion,
        policyVersion: ruleVersion, policy: calendar }) : null,
      transfer: transfer ? Object.freeze({ binding, locationId, ruleVersion, transferHours, services,
        newCaller: selected.newCaller, existingCaller: selected.existingCaller }) : null,
      status: 'draft', runtimeAuthority: false });
  }

  async function verify(draft, { readApproval, readRelease, now = Date.now, timeoutMs = 5000, signal } = {}) {
    const controller = new AbortController();
    try {
      const stop = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      requireValid(typeof readApproval === 'function' && typeof readRelease === 'function'
        && readApproval !== readRelease && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
      let last = now(), validUntil = Infinity;
      const deadline = last + timeoutMs;
      const plan = dryRun(draft, last);
      const { revision } = plan;
      const lookup = Object.freeze({ ...settings.key, ruleVersion: revision.ruleVersion });
      function clock() {
        stop.throwIfAborted();
        const at = now();
        requireValid(time(last) && time(at) && at >= last && time(deadline) && at < Math.min(deadline, validUntil));
        return last = at;
      }
      async function read(reader, fields) {
        const start = clock();
        const [row] = records(snapshot(await bounded(() => reader(lookup, stop),
          Math.min(deadline, validUntil) - start)), 1);
        requireValid(exact(row, fields) && row.scope === lookup.scope && row.catalog === lookup.catalog
          && row.ruleVersion === lookup.ruleVersion && reference(row.approvalId)
          && time(row.observedAt) && row.observedAt >= start && row.observedAt <= clock() && time(row.validUntil));
        validUntil = Math.min(validUntil, row.validUntil);
        clock();
        const { observedAt, validUntil: expiry, ...facts } = row;
        return facts;
      }
      const approval = await read(readApproval, approvalFields);
      requireValid(approval.facts === 'confirmed_by_company' && approval.decision === 'approved'
        && reference(approval.approvedBy) && time(approval.approvedAt)
        && approval.approvedAt >= revision.at && approval.approvedAt <= last);
      const installed = await read(readRelease, readbackFields);
      requireValid(installed.status === 'active' && installed.permission === 'current'
        && installed.tests === 'passed' && installed.approvalId === approval.approvalId
        && id(installed.activationReference) && time(installed.observedRuleAt)
        && installed.observedRuleAt >= approval.approvedAt && installed.observedRuleAt <= last
        && installed.routeRef === plan.coverage.routeRef && installed.reportDestinationId === reportDestinationId
        && installed.pairingId === pairingId && installed.integrationVersion === integrationVersion);
      requireValid(isDeepStrictEqual(approval, await read(readApproval, approvalFields)));
      requireValid(isDeepStrictEqual(installed, await read(readRelease, readbackFields)));
      const result = Object.freeze({ ...plan, status: 'matched', approvedAt: approval.approvedAt,
        activationReference: installed.activationReference, effectiveAt: installed.observedRuleAt,
        observedAt: clock(), validUntil });
      // A new approval can share a timestamp with the old one. Match both
      // complete observations before reusing even a short-lived review.
      versions.set(result, { approval, installed, now, readApproval, readRelease, refresh: signal =>
        verify(revision, { readApproval, readRelease, now, timeoutMs, signal }) });
      return result;
    } catch { return null; }
    finally { controller.abort(); }
  }

  // Keep the smaller policy's two checks around its office decision. Each
  // must refresh the entire installation using the original readers. A
  // draft or a six-field status projection alone cannot prove permission.
  function office({ setup, paid, readReview, readAcceptance, timeoutMs = 5000, ...extra } = {}) {
    const saved = versions.get(setup);
    requireValid(saved && setup.scope === scope && exact(extra, [])
      && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
    const review = installedOfficeReview(setup, paid, { readReview, readAcceptance,
      readApproval: saved.readApproval, readRelease: saved.readRelease }, saved.now);
    return settings.office({ approved: setup.revision, readReview: review, readAcceptance, now: saved.now, timeoutMs,
      async readRelease(key, signal) {
        const current = await refreshSetup(setup, signal);
        requireValid(current && key === settings.key);
        return [{ ...key, ruleVersion: current.revision.ruleVersion, status: saved.installed.status,
          observedAt: current.observedAt, validUntil: Math.min(setup.validUntil, current.validUntil) }];
      } });
  }

  return Object.freeze({ key: settings.key, initial: settings.initial, editor: settings.editor, office, dryRun, verify });
}

async function refreshSetup(assessment, signal) {
  try {
    const saved = versions.get(assessment);
    const start = saved?.now();
    if (!time(start) || start < assessment.observedAt || start >= assessment.validUntil) return null;
    const current = await saved.refresh(signal);
    const fresh = versions.get(current);
    if (!fresh || current.observedAt < start || current.observedAt >= assessment.validUntil
      || !isDeepStrictEqual(saved.approval, fresh.approval) || !isDeepStrictEqual(saved.installed, fresh.installed)) {
      return null;
    }
    return current;
  }
  catch { return null; }
}

async function currentSetupExpiry(assessment) {
  const current = await refreshSetup(assessment);
  return current ? Math.min(assessment.validUntil, current.validUntil) : null;
}

// The managed review needs the original company decision even when a
// replacement approval has the very same revision and timestamp.
function setupApproval(assessment) {
  const proof = versions.get(assessment);
  if (!proof) return null;
  const { approvalId, approvedBy, approvedAt } = proof.approval;
  return Object.freeze({ approvalId, approvedBy, approvedAt });
}

module.exports = { createLaunchSetup, currentSetupExpiry, setupApproval, isVerifiedSetup: value => versions.has(value),
  // The independently installed pairing survives an office-only preset.
  installedPairingId: value => versions.get(value)?.installed.pairingId ?? null,
  isCurrentSetup: async value => (await currentSetupExpiry(value)) !== null };
