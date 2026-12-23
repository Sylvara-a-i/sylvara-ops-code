'use strict';

const { createOfficeFollowThrough } = require('../../lib/office-follow-through');

const THURSDAY = Date.parse('2027-01-07T23:00:00.000Z');
const development = Object.freeze({ companyId: 'shop-A', locationId: 'location-A',
  environment: 'development', profile: 'free_test' });

// A complete fictional read of the source system and its separate office audit trail.
// No changes or bookings are inferred by the projection from caller-supplied data.
function officeFixture({ scope = development, now = () => THURSDAY, ownerId = 'dispatcher',
  backupOwnerId = 'supervisor', requestId = 'drain-A', periodId = 'period-A', callSource = 'reviewed' } = {}) {
  const initial = now();
  const authority = () => ({ scope, periodId, access: 'approved', observedAt: now(), validUntil: now() + 60000 });
  const source = { ...authority(), complete: true, startAt: initial - 86400000, endAt: initial + 6 * 86400000,
    lineRef: 'primary-line', scheduleRef: 'closed-hours', calls: [], changeIds: [] };
  const changes = [];
  function call(callId, category = 'service_request', details = {}, sample = {}) {
    const connectedAt = sample.connectedAt ?? initial - 300000 + source.calls.length * 1000;
    const dueAt = details.dueAt ?? initial + 3600000;
    return { scope, periodId, callId, evidenceId: 'evidence-' + callId,
      connectedAt, connectedMs: 45000,
      category, details: ['likely_spam', 'wrong_number', 'sales_pitch'].includes(category) ? null
        : { requestId, issueRef: 'drain-issue', sourceRevision: 'revision-one',
          intent: category === 'service_request' ? 'service' : null, jobRef: null, reason: 'drain', serviceArea: 'north',
          preferredTime: 'friday_morning', contactRef: 'contact-one', contactStatus: 'confirmed',
          eligibility: 'eligible', ownerId, backupOwnerId, dueAt,
          ...(scope.profile === 'launch_v1' ? { backupAt: Math.min(dueAt, connectedAt + 45 * 60000) } : {}),
          transferResult: 'none', saveStatus: 'none', bookingOperationKey: null, ...details }, ...sample };
  }
  source.calls.push(call('first'));

  function adjust(patch) {
    const target = patch.requestId ?? requestId;
    const callLevel = patch.action === 'reclassify';
    const latest = changes.findLast(row => callLevel ? row.callId === patch.callId : row.requestId === target);
    const original = source.calls.findLast(row => callLevel ? row.callId === patch.callId
      : row.details?.requestId === target);
    const row = { scope, periodId, evidenceId: 'update-' + (changes.length + 1),
      previous: (latest ?? original)?.evidenceId, actorId: ownerId, source: 'office', at: now(),
      ...(callLevel ? {} : { requestId: target }), ...patch };
    changes.push(row);
    source.changeIds.push(row.evidenceId);
    return row;
  }

  const readOffice = async () => ({ ...source, observedAt: now(), validUntil: now() + 60000 });
  const readApprovedChanges = async () => ({ ...authority(), changes });
  const config = { scope, now, callSource, readOffice, readApprovedChanges };
  return { source, call, adjust, changes, config, readOffice, readApprovedChanges,
    ...createOfficeFollowThrough(config) };
}

function canonical({ category, ...row }, analysis, nonService = null) {
  return { ...row, analysis, nonService };
}

const nonRequest = Object.freeze({ outcome: 'spam', customerType: 'new', requestKind: 'unknown',
  urgency: 'routine', configuredAnalysisComplete: true, sensitiveDataMinimized: false,
  officeFollowUpRequired: false, callbackNumberConfirmed: false, bookableOpportunity: false });
module.exports = { officeFixture, THURSDAY, development, canonical, nonRequest };
