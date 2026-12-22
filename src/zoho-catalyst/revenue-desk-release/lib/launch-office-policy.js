'use strict';

const { isDeepStrictEqual, types } = require('node:util');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { e164 } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation');

const fields = ['companyId', 'agentId', 'configurationVersion', 'destinationId', 'environment', 'profile'];
const reference = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const exact = (value, keys) => value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
  && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, 'value');
  });
const same = (candidate, pin) => exact(candidate, fields) && fields.every(key => candidate[key] === pin[key]);
const time = value => Number.isSafeInteger(value) && value >= 0;
const held = Object.freeze({ disposition: 'hold', eligibility: null });
const reconcile = Object.freeze({ disposition: 'reconcile_transfer', eligibility: null });
const acceptanceFields = ['binding', 'operationKey', 'payloadDigest', 'ruleVersion', 'transferAttemptId',
  'transferDestinationId', 'connectedAt', 'acceptedAt', 'observedAt', 'validUntil', 'answeredBy', 'status', 'connection'];
const decisionFields = ['binding', 'operationKey', 'payloadDigest', 'ruleVersion', 'observedAt', 'validUntil',
  'service', 'activationVerified', 'permission', 'consentVerified', 'customer', 'coverage', 'serviceSupported',
  'confirmedCallbackNumber', 'callbackConfirmed', 'urgency', 'office', 'officeDestinationId', 'nextAction',
  'transfer'];

function normalizedDecision(row) {
  // Extra state, such as a disconnect, must be reconciled by the trusted
  // reader. Never silently drop it when matching a positive disposition.
  const optional = ['callbackApproved', 'callbackQueueMonitored', 'callbackFallbackApproved',
    'transferApproved', 'transferDestinationId'];
  return exact(row, [...decisionFields, ...optional.filter(name => Object.hasOwn(row, name)),
    ...(row.transfer === 'connected' ? ['transferAttemptId', 'connectedAt'] : [])]);
}

function oneAcceptance(rows) {
  if (!Array.isArray(rows) || types.isProxy(rows) || rows.length !== 1 || Reflect.ownKeys(rows).length !== 2) return null;
  const proof = Object.getOwnPropertyDescriptor(rows, 0)?.value;
  return exact(proof, acceptanceFields) ? proof : null;
}

function current(row, key, at) {
  return same(row?.binding, key.binding) && row.operationKey === key.operationKey
    && row.payloadDigest === key.payloadDigest && row.ruleVersion === key.ruleVersion
    && time(at) && time(row.observedAt) && time(row.validUntil) && row.observedAt <= at && at < row.validUntil;
}

function restriction(row, key, number, at) {
  if (!current(row, key, at) || row.service !== 'active' || row.activationVerified !== true
      || row.permission !== 'current' || row.consentVerified !== true) return held;
  if (row.urgency === 'immediate_danger') {
    return Object.freeze({ disposition: 'safety_escalation', eligibility: null });
  }
  if (!['new', 'existing'].includes(row.customer) || row.coverage !== 'eligible'
      || row.serviceSupported !== true || row.confirmedCallbackNumber !== number
      || row.callbackConfirmed !== true || !['routine', 'urgent'].includes(row.urgency)
      || !['available', 'unavailable'].includes(row.office)
      || row.officeDestinationId !== key.binding.destinationId) return held;
  return null;
}

/**
 * Offline adapter for the Launch handoff's resolveEligibility boundary.
 * The trusted host pins a deployment and a reviewed rule, then reads the current
 * service and confirmed intake independently of the model. A transfer decision
 * is an operator disposition only. It never authorizes an ordinary notification.
 */
function createLaunchOfficePolicy({ binding, ruleVersion, readReview, readAcceptance, now = Date.now, timeoutMs = 5000 } = {}) {
  if (!exact(binding, fields) || !fields.every(key => reference(binding[key]))
      || binding.environment !== 'development' || binding.profile !== 'launch_v1'
      || !reference(ruleVersion) || typeof readReview !== 'function' || typeof now !== 'function'
      || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000) {
    throw new Error('A pinned Development Launch policy is required.');
  }
  const pin = Object.freeze({ ...binding });

  async function reviewConnection(row, key, number, since) {
    const { transferAttemptId, connectedAt, validUntil, urgency, customer } = row;
    if (typeof readAcceptance !== 'function' || readAcceptance === readReview
        || row.office !== 'available' || !reference(transferAttemptId)
        || !time(connectedAt) || connectedAt > row.observedAt) return reconcile;
    const controller = new AbortController();
    try {
      // The office must independently supply the connection time and its
      // affirmative response. Never send the intake or a proposed outcome.
      const lookup = Object.freeze({ ...key, transferAttemptId });
      const rows = await bounded(() => readAcceptance(lookup, controller.signal), Math.min(timeoutMs, validUntil - since));
      const at = now();
      const proof = oneAcceptance(rows);
      if (!current(proof, key, at) || at < since || at - since >= timeoutMs
          || at >= validUntil || proof.observedAt < since
          || proof.transferAttemptId !== transferAttemptId || proof.transferDestinationId !== pin.destinationId
          || proof.connectedAt !== connectedAt || !time(proof.acceptedAt)
          || proof.acceptedAt <= connectedAt || proof.acceptedAt > proof.observedAt
          || proof.answeredBy !== 'human' || proof.status !== 'accepted' || proof.connection !== 'active') return reconcile;

      // A delayed office read may overlap revocation or a different attempt.
      // Never route a changed review back through callback eligibility.
      const snapshot = structuredClone(proof);
      const latest = await bounded(() => readReview(key), Math.min(timeoutMs, validUntil - at, proof.validUntil - at));
      const end = now();
      if (!time(end) || end < at || end - at >= timeoutMs || end >= validUntil || end >= snapshot.validUntil
          || !isDeepStrictEqual(oneAcceptance(rows), snapshot)) return reconcile;
      const blocked = restriction(latest, key, number, end);
      if (blocked) return blocked;
      if (!normalizedDecision(latest) || latest.observedAt < at || latest.urgency !== urgency || latest.customer !== customer
          || latest.nextAction !== 'warm_transfer' || latest.transfer !== 'connected' || latest.office !== 'available'
          || latest.transferApproved !== true || latest.transferDestinationId !== pin.destinationId
          || latest.transferAttemptId !== transferAttemptId || latest.connectedAt !== connectedAt) return reconcile;
      return Object.freeze({ disposition: 'human_accepted', eligibility: null });
    } catch { return reconcile; }
    finally { controller.abort(); }
  }

  async function review(request) {
    try {
      if (!exact(request, ['binding', 'operationKey', 'payloadDigest', 'intake'])
          || !same(request.binding, pin) || !exact(request.intake, ['issue', 'serviceAddress', 'callbackNumber'])) {
        return held;
      }
      const { operationKey, payloadDigest, intake } = request;
      if (typeof operationKey !== 'string' || !/^launch_[a-f0-9]{64}$/.test(operationKey)
          || typeof payloadDigest !== 'string' || !/^[a-f0-9]{64}$/.test(payloadDigest)) return held;
      const number = e164(intake.callbackNumber, 'callbackNumber');
      // Only immutable identity crosses the lookup boundary. Never ask the
      // reviewer to confirm a number supplied in the lookup itself.
      const key = Object.freeze({ binding: pin, operationKey, payloadDigest, ruleVersion });
      // A late promise can settle before the event loop runs its timeout.
      const started = now();
      if (!time(started)) return held;
      const row = await bounded(() => readReview(key), timeoutMs);
      const at = now();
      if (!time(at) || at < started || at - started >= timeoutMs) return held;
      const blocked = restriction(row, key, number, at);
      if (blocked) return blocked;

      const eligible = (disposition, status) => Object.freeze({ disposition,
        eligibility: Object.freeze({ ...key, status, confirmedCallbackNumber: number }) });
      const unresolved = () => eligible('urgent_unresolved', 'urgent_destination_unavailable');

      if (!normalizedDecision(row)) return reconcile;
      if (row.nextAction === 'warm_transfer') {
        // A known refusal can use a separately approved callback fallback.
        // An unanswered API request may already have connected a person.
        if (row.transferApproved !== true || row.transferDestinationId !== pin.destinationId) return held;
        if (['uncertain', 'voicemail', 'machine', 'disconnected'].includes(row.transfer)) return reconcile;
        if (row.transfer === 'connected') return reviewConnection(row, key, number, at);
        if (row.transfer === 'unattempted' && row.office === 'available') {
          return Object.freeze({ disposition: 'review_warm_transfer', eligibility: null });
        }
        if (row.transfer !== 'unavailable' && row.transfer !== 'unattempted') return held;
        if (row.urgency === 'urgent') return unresolved();
        if (row.callbackFallbackApproved !== true) return held;
      } else if (row.nextAction !== 'callback' || row.transfer !== 'unattempted') return held;

      if (row.urgency === 'urgent') {
        return row.office === 'unavailable' ? unresolved()
          : Object.freeze({ disposition: 'review_on_call_escalation', eligibility: null });
      }
      if (row.callbackApproved !== true || row.callbackQueueMonitored !== true) return held;
      return eligible('callback', 'eligible_normal_intake');
    } catch {
      // Missing, stale or unavailable private evidence never yields permission.
      return held;
    }
  }

  return Object.freeze({ review, resolveEligibility: async request => (await review(request)).eligibility });
}

module.exports = { createLaunchOfficePolicy };
