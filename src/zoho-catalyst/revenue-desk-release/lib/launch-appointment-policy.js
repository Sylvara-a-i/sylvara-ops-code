'use strict';

const { isDeepStrictEqual, types } = require('node:util');
const { normalizedIntake } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { validEntry, validReviewOwner, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { exact, records, reference } = require('./carrier-evidence');

const minute = 60_000;
// Intl also accepts offsets and legacy aliases. Only the canonical regional
// names listed by the runtime can identify an approved business time zone.
const zones = new Set(Intl.supportedValuesOf('timeZone').filter(name => name.includes('/') && !name.startsWith('Etc/')));
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const between = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const postal = value => typeof value === 'string' && /^\d{5}$/.test(value);
const intents = ['service', 'estimate'];
const validDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function check(condition) {
  if (!condition) throw new Error('Appointment evidence unavailable.');
}

// Take immutable, deterministic snapshots before awaiting another reader. Do not
// invoke getters or discard hidden fields when comparing evidence or signing offers.
function snapshot(value, depth = 0) {
  check(depth < 10 && !types.isProxy(value));
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)
      || (typeof value === 'string' && value.length <= 1024)) return value;
  const copy = item => snapshot(item, depth + 1);
  if (Array.isArray(value)) return Object.freeze(records(value, 128, 0).map(copy));
  check(value && typeof value === 'object');
  const fields = Object.keys(value).sort();
  check(fields.length <= 64 && exact(value, fields));
  return Object.freeze(Object.fromEntries(fields.map(name => [name, copy(value[name])])));
}

function distinct(values, validate, min, max) {
  return records(values, max, min).every(validate) && new Set(values).size === values.length;
}

function schedule(input) {
  const p = snapshot(input);
  check(exact(p, ['timeZone', 'weekdays', 'holidays', 'openMinute', 'closeMinute', 'postalCodes',
    'services', 'resourceId', 'capacity', 'travelMinutes', 'beforeMinutes', 'afterMinutes'])
    && zones.has(p.timeZone) && id(p.resourceId)
    && distinct(p.weekdays, day => between(day, 0, 6), 1, 7)
    && distinct(p.holidays, validDate, 0, 128) && distinct(p.postalCodes, postal, 1, 128)
    && between(p.openMinute, 0, 1439) && between(p.closeMinute, p.openMinute + 1, 1440)
    && between(p.capacity, 1, 100)
    && [p.travelMinutes, p.beforeMinutes, p.afterMinutes].every(n => between(n, 0, 720))
    && records(p.services, 20).every(s => exact(s, ['code', 'intent', 'minutes'])
      && id(s.code) && intents.includes(s.intent) && between(s.minutes, 1, 720))
    && new Set(p.services.map(s => s.code)).size === p.services.length);
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: p.timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  function wall(at) {
    const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
    const date = [parts.year, parts.month, parts.day].join('-');
    const minutes = Number(parts.hour) * 60 + Number(parts.minute);
    return { date, minutes, local: Date.parse(date) + minutes * minute };
  }

  // For this narrow schedule all travel and buffers must fit one staffed day.
  // Instants are UTC. Never offer a repeated local time or a window straddling
  // a clock change. The provider must enforce this entire interval atomically.
  function opening(slot, review, at) {
    check(exact(slot, ['slotId', 'startMs', 'endMs', 'resourceId', 'occupied', 'version'])
      && id(slot.slotId) && id(slot.version) && id(slot.resourceId)
      && time(slot.startMs) && time(slot.endMs) && time(slot.occupied));
    const { startMs, endMs } = slot;
    const service = p.services.find(s => s.code === review.serviceCode && s.intent === review.intent);
    const fromMs = startMs - (p.travelMinutes + p.beforeMinutes) * minute;
    const untilMs = endMs + p.afterMinutes * minute;
    if (!service || slot.resourceId !== p.resourceId || slot.occupied >= p.capacity || fromMs <= at
        || startMs < review.earliestMs || endMs > review.latestMs || startMs % minute !== 0
        || endMs - startMs !== service.minutes * minute) return null;
    const start = wall(fromMs), end = wall(untilMs - minute), label = wall(startMs).local;
    if (start.date !== end.date || !p.weekdays.includes(new Date(start.date).getUTCDay())
        || p.holidays.includes(start.date) || start.minutes < p.openMinute || end.minutes >= p.closeMinute
        || end.local - start.local !== untilMs - minute - fromMs
        || [-60, 60].some(offset => wall(startMs + offset * minute).local === label)) return null;
    return Object.freeze({ ...slot, fromMs, untilMs });
  }

  return Object.freeze({ policy: p, opening });
}

// The trusted reader projects only entry, acceptance and active service facts.
// Reuse the billing owner's entry decision. A proposal check requires an absent
// subscription and must not run here against an already active location.
function activePaidService(proof, owner, scope) {
  if (!validReviewOwner(owner) || owner.clientId !== scope.binding.companyId
    || owner.locationKey !== scope.locationId || owner.configurationVersion !== scope.binding.configurationVersion
    || !exact(proof, ['observedAt', 'validUntil', 'entry', 'acceptance', 'service'])) return false;
  const { entry, acceptance, service } = proof;
  return exact(acceptance, ['scope', 'engagementType', 'status', 'plan', 'entryKind', 'entryEvidenceKey',
    'termsVersion', 'paidAcceptanceId', 'acceptedAtMs'])
    && exact(service, ['scope', 'engagementType', 'status', 'origin', 'entryEvidenceKey', 'termsVersion',
      'paidAcceptanceId', 'acceptedAtMs', 'startedAtMs', 'activationReference'])
    && validEntry(entry, owner, acceptance.acceptedAtMs)
    && entry.kind === scope.origin && entry.evidenceKey === scope.entryEvidenceKey
    && [acceptance, service].every(row => isDeepStrictEqual(row.scope, owner)
      && row.engagementType === 'paid_service' && row.termsVersion === scope.termsVersion
      && row.entryEvidenceKey === entry.evidenceKey && row.paidAcceptanceId === scope.paidAcceptanceId)
    && acceptance.plan === 'Launch' && acceptance.status === 'accepted' && acceptance.entryKind === entry.kind
    && service.status === 'active' && service.origin === entry.kind
    && service.activationReference === scope.activationReference && service.acceptedAtMs === acceptance.acceptedAtMs
    && timestamp(service.startedAtMs) && service.acceptedAtMs <= service.startedAtMs
    && service.startedAtMs <= proof.observedAt;
}

// A terminal call is historical evidence only. An attempted handoff, uncertain
// ownership or competing callback cannot coexist with a new AI reservation.
function eligibleCall(row, callId, activeSince, now, historical) {
  if (!exact(row, ['callId', 'callRef', 'connectedAtMs', 'endedAtMs', 'state', 'competingEffect'])
      || row.callId !== callId || !reference(row.callRef) || row.competingEffect !== 'none'
      || !time(row.connectedAtMs) || row.connectedAtMs < activeSince || row.connectedAtMs > now) return false;
  if (row.state === 'active') return row.endedAtMs === null;
  return historical && row.state === 'ended' && time(row.endedAtMs)
    && row.connectedAtMs < row.endedAtMs && row.endedAtMs <= now;
}

/** Only a current, independently resolved service request can reach the calendar. */
function restriction(row, policy) {
  if (row?.permission !== 'current' || row.consentVerified !== true) return 'activation_unverified';
  if (row.urgency === 'immediate_danger') return 'safety_escalation';
  if (row.urgency !== 'routine' || row.sensitive !== false) return 'human_review';
  if (row.relationship === 'existing_appointment') return 'existing_appointment';
  if (row.relationship === 'repeat') return 'repeat_request';
  if (row.relationship !== 'new_request' || !['new', 'existing'].includes(row.customer)) return 'identity_uncertain';
  const { subject, confirmation, intake } = row;
  if (!exact(row, ['permission', 'consentVerified', 'customer', 'relationship', 'urgency', 'sensitive', 'subject', 'revision',
    'sourceRevision', 'contactRef', 'issueRef', 'callId',
    'intake', 'confirmation', 'postalCode', 'serviceCode', 'intent', 'earliestMs', 'latestMs'])
    || !exact(subject, ['customerId', 'propertyId', 'jobId', 'crmRecordId', 'crmVersion'])
    || !Object.values(subject).every(id)) return 'identity_uncertain';
  if (!exact(confirmation, ['callId', 'revision', 'sourceRevision', 'contactRef', 'issueRef', 'issue', 'location',
    'callbackNumber', 'timing', 'intent'])
    || !id(row.callId) || confirmation.callId !== row.callId
    || !id(row.issueRef) || confirmation.issueRef !== row.issueRef
    || !id(row.sourceRevision) || confirmation.sourceRevision !== row.sourceRevision
    || !id(row.contactRef) || confirmation.contactRef !== row.contactRef
    || !time(row.revision) || row.revision < 1 || confirmation.revision !== row.revision
    || confirmation.issue !== true || confirmation.location !== true || confirmation.timing !== true
    || confirmation.callbackNumber !== intake?.callbackNumber || confirmation.intent !== row.intent
    || !time(row.earliestMs) || !time(row.latestMs) || row.earliestMs >= row.latestMs) return 'incomplete';
  try {
    if (!isDeepStrictEqual(normalizedIntake(intake), intake)) return 'incomplete';
  } catch { return 'human_review'; }
  if (!policy.postalCodes.includes(row.postalCode)) return 'out_of_area';
  return policy.services.some(s => s.code === row.serviceCode && s.intent === row.intent)
    ? null : 'unsupported_service';
}

module.exports = { check, id, time, snapshot, schedule, activePaidService, eligibleCall, restriction };
