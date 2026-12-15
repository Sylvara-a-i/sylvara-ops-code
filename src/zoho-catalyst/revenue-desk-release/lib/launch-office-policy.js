'use strict';

const { e164 } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation');

const fields = ['companyId', 'agentId', 'configurationVersion', 'destinationId', 'environment', 'profile'];
const reference = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const same = (candidate, pin) => exact(candidate, fields) && fields.every(key => candidate[key] === pin[key]);
const time = value => Number.isSafeInteger(value) && value >= 0;
const held = Object.freeze({ disposition: 'hold', eligibility: null });

/**
 * Offline adapter for the Launch handoff's resolveEligibility boundary.
 * The trusted host pins a deployment and a reviewed rule, then reads the current
 * service and confirmed intake independently of the model. A transfer decision
 * is an operator disposition only. It never authorizes an ordinary notification.
 */
function createLaunchOfficePolicy({ binding, ruleVersion, readReview, now = Date.now } = {}) {
  if (!exact(binding, fields) || !fields.every(key => reference(binding[key]))
      || binding.environment !== 'development' || binding.profile !== 'launch_v1'
      || !reference(ruleVersion) || typeof readReview !== 'function' || typeof now !== 'function') {
    throw new Error('A pinned Development Launch policy is required.');
  }
  const pin = Object.freeze({ ...binding });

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
      const row = await readReview(key);
      const at = now();
      if (!same(row?.binding, pin) || row.operationKey !== operationKey || row.payloadDigest !== payloadDigest
          || row.ruleVersion !== ruleVersion || !time(at) || !time(row.observedAt) || !time(row.validUntil)
          || row.observedAt > at || at >= row.validUntil || row.service !== 'active'
          || row.activationVerified !== true || row.permission !== 'current'
          || row.consentVerified !== true) return held;

      if (row.urgency === 'immediate_danger') {
        return Object.freeze({ disposition: 'safety_escalation', eligibility: null });
      }
      if (!['new', 'existing'].includes(row.customer) || row.coverage !== 'eligible'
          || row.serviceSupported !== true || row.confirmedCallbackNumber !== number
          || row.callbackConfirmed !== true || !['routine', 'urgent'].includes(row.urgency)
          || !['available', 'unavailable'].includes(row.office)
          || row.officeDestinationId !== pin.destinationId) return held;

      const eligible = (disposition, status) => Object.freeze({ disposition,
        eligibility: Object.freeze({ ...key, status, confirmedCallbackNumber: number }) });
      const unresolved = () => eligible('urgent_unresolved', 'urgent_destination_unavailable');

      if (row.nextAction === 'warm_transfer') {
        // A known refusal can use a separately approved callback fallback.
        // An unanswered API request may already have connected a person.
        if (row.transferApproved !== true || row.transferDestinationId !== pin.destinationId) return held;
        if (row.transfer === 'uncertain') return Object.freeze({ disposition: 'reconcile_transfer', eligibility: null });
        if (row.transfer === 'connected') return Object.freeze({ disposition: 'connected', eligibility: null });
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
