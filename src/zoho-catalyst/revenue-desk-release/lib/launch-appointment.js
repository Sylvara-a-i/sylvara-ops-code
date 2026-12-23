'use strict';

const { randomBytes } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded, snapshotBinding, launchOperationKey } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { keyedDigest } = require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/security');
const { exact, records } = require('./carrier-evidence');
const { check, id, time, snapshot, schedule, activePaidService, eligibleCall, restriction } = require('./launch-appointment-policy');
const { isVerifiedSetup, currentSetupExpiry } = require('./launch-setup');
const { matchesPaidAdmission } = require('./launch-coverage');

const verified = new WeakMap();
const calendarOnly = new WeakMap();
const reversals = new WeakMap();
const readers = ['readPaid', 'readReview', 'readCall', 'readClaim', 'readSelection', 'readAvailability',
  'readAppointment', 'readJob'];
const operations = [...readers, 'insertClaim', 'reserve', 'saveJob'];
const pins = ['locationId', 'pairingId', 'integrationVersion', 'policyVersion', 'termsVersion', 'ownerId',
  'backupOwnerId', 'origin', 'entryEvidenceKey', 'paidAcceptanceId', 'activationReference'];
const requestFields = ['logicalRequestId'];
const selectionFields = [...requestFields, 'slotId', 'offerId', 'accepted'];

// A brand only identifies an in-process result. A later consumer must obtain
// a new reconcile() result to check for revocation, cancellation and staff edits.
const isVerifiedBooking = value => verified.has(value);
function isInstalledBooking(value, source) {
  const route = verified.get(value);
  return !!route && source?.lineRef === route.mainRef && source.scheduleRef === route.routeRef;
}

// This reference is for the authorized office to investigate. It cannot
// substitute for a linked CRM update, a confirmed visit or permission to retry.
function isInstalledCalendarOnly(value, source) {
  const route = calendarOnly.get(value);
  return !!route && source?.lineRef === route.mainRef && source.scheduleRef === route.routeRef;
}

// A terminal read is never a booking. Check the office event time against
// the original visit without exposing its time on the exception receipt.
function isInstalledReversal(value, source, eventAt = value?.observedAt) {
  const proof = reversals.get(value);
  return !!proof && source?.lineRef === proof.route.mainRef && source.scheduleRef === proof.route.routeRef
    && time(eventAt) && proof.earliestAt <= eventAt && eventAt <= value.observedAt;
}

// Receivers compare this commitment with their own current intake under
// the write lock. Neither the claim nor the calendar needs the raw intake.
function reviewReference(keySecret, operationKey, review) {
  return keyedDigest(keySecret, 'launch-appointment-review/1', [operationKey, JSON.stringify(snapshot(review))]);
}

// Use the same commitment on the offer and each conditional write. Fresh
// observation times can change without changing the underlying authorization.
function serviceReference(keySecret, { entry, acceptance, service }) {
  return keyedDigest(keySecret, 'launch-active-service/1', [JSON.stringify(snapshot([entry, acceptance, service]))]);
}

/**
 * Development only. The host supplies one approved pairing and independently
 * scoped readers. The caller cannot choose identities, versions or permissions.
 * readReview resolves the original request across call legs. readCall verifies
 * the originating call still owns this action. readSelection independently
 * witnesses explicit consent to the exact offer on that same call.
 * The unique claim also assigns unresolved work to the office until both
 * authoritative records match. No external adapters are installed here.
 */
function createLaunchAppointment(options) {
  return appointmentWorkflow(options, 'location');
}

// Explicit, isolated qualification with fictional adapters only. Never infer
// this mode from a missing location or an office-only release.
function createPairingExercise(options) {
  return appointmentWorkflow(options, 'isolated_pairing');
}

function appointmentWorkflow({ binding: supplied, policy, adapter, keySecret, setup, paidOwner,
  timeoutMs = 5000, now = Date.now, ...settings } = {}, purpose) {
  check(purpose === 'isolated_pairing' ? setup === undefined : isVerifiedSetup(setup) && setup.appointments);
  const binding = snapshotBinding(snapshot(supplied));
  const scope = snapshot({ ...settings, binding });
  const owner = snapshot(paidOwner);
  const calendar = schedule(policy);
  check(exact(settings, pins) && pins.every(name => id(scope[name]))
    && scope.ownerId !== scope.backupOwnerId && ['direct_paid', 'reviewed_free_test'].includes(scope.origin)
    && new Set([scope.entryEvidenceKey, scope.paidAcceptanceId, scope.activationReference]).size === 3
    && typeof keySecret === 'string' && keySecret.length >= 32 && keySecret.length <= 256
    && typeof now === 'function' && time(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000);
  const required = setup === undefined ? operations : [...operations, 'readAdmission'];
  const io = Object.fromEntries(required.map(name => [name, adapter?.[name]]));
  check(required.every(name => typeof io[name] === 'function') && new Set(Object.values(io)).size === required.length);
  const { companyId, profile, environment } = binding;
  const { locationId, ownerId, backupOwnerId, pairingId } = scope;
  const serviceLookup = Object.freeze({ companyId, locationId, configurationVersion: binding.configurationVersion });
  // The isolated pairing check can run before installation. The combined
  // Development journey additionally pins the effective location and cannot
  // reuse the shop's earlier release or replace its calendar or staff.
  if (setup !== undefined) {
    check(setup.activationReference === scope.activationReference
      && same(setup.appointments, { binding, locationId, ownerId, backupOwnerId, pairingId,
        integrationVersion: scope.integrationVersion, policyVersion: scope.policyVersion, policy: calendar.policy }));
  }
  // An isolated pairing exercise cannot be replayed through a later setup
  // and acquired as an installed office receipt, even with identical settings.
  const sign = parts => keyedDigest(keySecret, 'launch-appointment-offer/1',
    [setup?.coverage.routeRef ?? 'pairing', JSON.stringify(snapshot(parts))]);

  async function execute(mode, input) {
    let logicalRequestId = null, operationKey = null, intent = null, appointmentId = null;
    let failure = 'input_invalid', claimed = false, validUntil = setup?.validUntil ?? Infinity;
    const result = (outcome, reason, more) => Object.freeze({ companyId, locationId, logicalRequestId, operationKey,
      profile, environment, ownerId, backupOwnerId, outcome, reason, intent, appointmentId,
      appointmentVerified: appointmentId !== null, crmRecordId: null, crmVerified: false,
      slotId: null, startMs: null, endMs: null, runtimeAuthority: false, ...more });

    try {
      const request = snapshot(input);
      check(exact(request, mode === 'select' ? selectionFields : requestFields) && id(request.logicalRequestId));
      logicalRequestId = request.logicalRequestId;
      operationKey = launchOperationKey(keySecret, binding, logicalRequestId);
      const key = Object.freeze({ companyId, locationId, pairingId, logicalRequestId, operationKey });
      const identity = Object.freeze({ scope, logicalRequestId, operationKey });
      let last = now();
      const deadline = last + timeoutMs;
      function current() {
        const at = now();
        check(time(last) && time(at) && last <= at && at < Math.min(validUntil, deadline));
        return last = at;
      }

      async function location() {
        if (setup === undefined) return;
        failure = 'location_unverified';
        const at = current();
        check(at >= setup.observedAt);
        const expiry = await bounded(() => currentSetupExpiry(setup), Math.min(deadline, validUntil) - at);
        check(time(expiry));
        validUntil = Math.min(validUntil, expiry);
        current();
      }

      async function invoke(name, payload) {
        failure = name === 'reserve' ? 'appointment_uncertain'
          : name === 'saveJob' ? 'crm_uncertain' : name === 'readPaid' ? 'activation_unverified' : 'evidence_unavailable';
        const controller = new AbortController();
        const budget = Math.min(deadline, validUntil) - current();
        try {
          const response = await bounded(() => {
            current();
            return io[name](payload, controller.signal);
          }, budget);
          current();
          return snapshot(response);
        } finally { controller.abort(); }
      }

      // A caller-side timeout cannot retract a write dispatched to another
      // system. Require the receiver to enforce this exclusive deadline on
      // the conditional write, including claims and the final job update.
      function write(name, command) {
        return invoke(name, snapshot({ ...identity, ...command, expectedReviewRef, expectedServiceRef: service,
          notAfterMs: Math.min(validUntil, deadline) }));
      }

      // The reader gets lookup keys only. A write receipt, supplied expected
      // values, multiple candidates, or an old observation cannot prove a save.
      async function read(name, extra, optional = false) {
        const start = current();
        const rows = records(await invoke(name, Object.freeze({ ...key, ...extra })), 1, optional ? 0 : 1);
        if (!rows.length) return null;
        const [row] = rows;
        check(exact(row, ['scope', 'logicalRequestId', 'operationKey', 'observedAt', 'validUntil', 'data'])
          && same(row.scope, scope) && row.logicalRequestId === logicalRequestId && row.operationKey === operationKey
          && time(row.observedAt) && start <= row.observedAt && row.observedAt <= current()
          && time(row.validUntil) && row.data !== null && typeof row.data === 'object'
          && Array.isArray(row.data) === (name === 'readAvailability'));
        validUntil = Math.min(validUntil, row.validUntil, row.observedAt + 60_000);
        current();
        return row.data;
      }

      let activeSince = setup?.effectiveAt ?? 0;
      async function paidEvidence() {
        // Keep the private owner and commercial evidence on the host. Only
        // a keyed commitment enters the offer and writes, never the private records.
        const start = current();
        const [proof] = records(await invoke('readPaid', serviceLookup), 1);
        check(activePaidService(proof, owner, scope)
          && time(proof.observedAt) && start <= proof.observedAt && proof.observedAt <= current()
          && time(proof.validUntil));
        activeSince = Math.max(activeSince, proof.service.startedAtMs);
        validUntil = Math.min(validUntil, proof.validUntil, proof.observedAt + 60_000);
        current();
        return serviceReference(keySecret, proof);
      }

      await location();
      const service = await paidEvidence();
      const review = await read('readReview');
      const blocked = restriction(review, calendar.policy);
      if (blocked) return result(blocked === 'safety_escalation' ? blocked
        : blocked === 'activation_unverified' ? 'held' : 'office_review', blocked);
      intent = review.intent;
      const expectedReviewRef = reviewReference(keySecret, operationKey, review);
      const { subject, serviceCode, revision, sourceRevision, contactRef, issueRef, callId } = review;
      const { customerId, propertyId, jobId, crmRecordId, crmVersion } = subject;
      const job = { customerId, propertyId, jobId, crmRecordId, serviceCode, intent, issueRef };
      const jobKey = { jobId };
      const originalJob = { ...job, version: crmVersion, status: 'open', booking: null };
      const openJob = async () => same(await read('readJob', jobKey), originalJob);
      const currentReview = async () => {
        const latest = await read('readReview');
        failure = restriction(latest, calendar.policy) ?? 'review_changed';
        check(same(latest, review));
      };
      const currentPaid = async () => check(await paidEvidence() === service);
      const currentAuthority = async () => {
        await location();
        await currentPaid();
      };
      // The caller, calendar and CRM can change while paid access is being
      // checked. Keep the check between reads, then verify the installation
      // and paid owner again at the write or confirmation boundary.
      const beforeReadback = async () => {
        await currentReview();
        await currentPaid();
      };

      async function readCall() {
        // Read historical routing first. The final live observation must
        // include a hang-up or transfer during the slower admission lookup.
        const admission = setup === undefined ? null : await read('readAdmission', { callId });
        const row = await read('readCall');
        failure = 'call_unverified';
        check(eligibleCall(row, callId, activeSince, current(), mode === 'reconcile'));
        if (setup === undefined) return row;
        failure = 'admission_unverified';
        check(matchesPaidAdmission(setup.coverage, admission, row, activeSince));
        return { ...row, admission };
      }

      function offerIdFor(slot, issued, expires) {
        // Sign the immutable call identity, not its eventual terminal status.
        return [issued, expires, sign([identity, service, calendar.policy, review,
          sourceCall.connectedAtMs, sourceCall.callRef, sourceCall.admission ?? null,
          slot, issued, expires])].join('.');
      }

      function matchesOffer(slot, consent, live) {
        if (!exact(consent, ['selectionId', 'offerId', 'slotId', 'accepted', 'selectedAtMs', 'callId'])
          || !id(consent.selectionId) || consent.accepted !== true || typeof consent.offerId !== 'string'
          || !time(consent.selectedAtMs) || consent.slotId !== slot.slotId || consent.callId !== callId
          || (sourceCall.endedAtMs !== null && consent.selectedAtMs >= sourceCall.endedAtMs)) return false;
        const [issued, expires] = consent.offerId.split('.').map(Number);
        const at = current();
        return time(issued) && time(expires) && sourceCall.connectedAtMs <= issued
          && issued <= consent.selectedAtMs && consent.selectedAtMs <= at
          && consent.selectedAtMs < expires && (!live || (at < expires && at < slot.fromMs))
          && consent.offerId === offerIdFor(slot, issued, expires);
      }

      // Durable selection IDs identify individual decisions. An identical
      // affirmative choice after a withdrawal cannot revive the original claim.
      async function currentSelection(consent) {
        const latest = await read('readSelection');
        failure = 'selection_changed';
        check(same(latest, consent));
      }

      async function openings() {
        const { resourceId, beforeMinutes, afterMinutes, travelMinutes } = calendar.policy;
        const slots = records(await read('readAvailability',
          { resourceId, serviceCode, beforeMinutes, afterMinutes, travelMinutes }), 128, 0);
        check(new Set(slots.map(s => s.slotId)).size === slots.length);
        return slots.map(slot => calendar.opening(slot, review, current())).filter(Boolean)
          .sort((a, b) => a.startMs - b.startMs);
      }

      function visit(slot, { selectionId, selectedAtMs }) {
        const { slotId, startMs, endMs, resourceId, fromMs, untilMs } = slot;
        return { ...job, slotId, startMs, endMs, resourceId, fromMs, untilMs,
          callId, selectedAtMs, selectionId, revision, sourceRevision, contactRef };
      }

      async function appointment(slot, consent, expectedId, expectedStatus = 'scheduled') {
        const record = await read('readAppointment', undefined, true);
        failure = 'appointment_unverified';
        const status = record?.status;
        check(id(record?.appointmentId) && (expectedId === null || expectedId === record.appointmentId)
          && (expectedStatus === null ? ['scheduled', 'cancelled', 'missed'].includes(status) : status === expectedStatus)
          && same(record, { appointmentId: record.appointmentId, status, ...visit(slot, consent) }));
        return record;
      }

      function patch(slot, consent, visitId) {
        return { status: intent === 'estimate' ? 'estimate_visit_booked' : 'service_visit_booked',
          booking: { ...visit(slot, consent), appointmentId: visitId, intake: review.intake } };
      }

      // Recheck service after the records. Keep the final caller observations
      // after that permission check too, so a hang-up or transfer during it
      // cannot produce a live confirmation. Admission is historical.
      async function finalCallerCheck(consent) {
        await currentAuthority();
        await currentSelection(consent);
        const { admission, ...original } = sourceCall;
        const latest = await read('readCall');
        failure = 'call_unverified';
        check(same(latest, original));
        await currentReview();
      }

      async function confirm(slot, consent, expectedId = null) {
        // Hold the reference locally until both calendar reads around the CRM
        // observation agree. A changed ID or cancellation cannot leave behind
        // a positive appointment flag on the exception returned to the office.
        await currentSelection(consent);
        const installedRead = mode === 'reconcile' && setup !== undefined;
        const { appointmentId: visitId, status } = await appointment(slot, consent, expectedId,
          installedRead ? null : 'scheduled');
        const reversed = status !== 'scheduled';
        const saved = await read('readJob', jobKey);
        failure = 'crm_unverified';
        // Only the original, independently observed, still-open job can
        // establish a calendar-only exception. An unavailable or edited
        // record, conflicting link or different company remains unproven.
        const unlinked = installedRead && !reversed && same(saved, originalJob);
        // A staff reversal must keep the exact original booking on the
        // same job. An empty calendar or missing CRM link proves nothing.
        const change = reversed ? { status, lastChange: 'staff' }
          : { lastChange: { operationKey, previousVersion: crmVersion } };
        check(unlinked || (id(saved?.version) && saved.version !== crmVersion
          && same(saved, { ...job, ...patch(slot, consent, visitId), ...change, version: saved.version })));
        await beforeReadback();
        await location();
        await currentCall();
        // Staff may have edited either record during those checks. Require
        // the same CRM revision (even for the original open job), then the
        // same visit and status, within the original confirmation deadline.
        // Native confirmation still needs a coherent conditional read across
        // both systems to exclude simultaneous edits between observations.
        const latest = await read('readJob', jobKey);
        failure = 'crm_unverified';
        check(same(latest, saved));
        await appointment(slot, consent, visitId, status);
        await finalCallerCheck(consent);
        const observedAt = current();
        const source = { sourceRevision, contactRef, issueRef, serviceCode, callId,
          selectedAtMs: consent.selectedAtMs, observedAt, validUntil };
        if (reversed) {
          const earliestAt = status === 'missed' ? slot.endMs : consent.selectedAtMs;
          check(earliestAt <= observedAt);
          const receipt = result('office_review', 'inactive_pair',
            { ...source, reversal: status, priorAppointmentRef: visitId });
          reversals.set(receipt, { route: setup.coverage, earliestAt });
          return receipt;
        }
        if (unlinked) {
          const pending = result('reconcile', 'crm_unverified', { ...source, calendarOnlyRef: visitId });
          calendarOnly.set(pending, setup.coverage);
          return pending;
        }
        appointmentId = visitId;
        // The office must join these opaque source references and service
        // identity. A logical request key alone survives contact corrections.
        const booked = result('booked', 'verified_pair', { ...source, crmRecordId, crmVerified: true,
          slotId: slot.slotId, startMs: slot.startMs, endMs: slot.endMs });
        verified.set(booked, setup?.coverage);
        return booked;
      }

      const prior = await read('readClaim', undefined, true);
      claimed = !!prior;
      if (!prior && mode === 'reconcile') return result('office_review', 'claim_missing');
      const sourceCall = await readCall();
      const currentCall = async () => check(same(await readCall(), sourceCall));
      if (prior) {
        failure = 'original_changed';
        check(exact(prior, ['nonce', 'slot', 'consent']) && id(prior.nonce)
          && matchesOffer(prior.slot, prior.consent, false)
          && (mode !== 'select' || (request.offerId === prior.consent.offerId
            && request.slotId === prior.slot.slotId && request.accepted === true)));
        return await confirm(prior.slot, prior.consent);
      }
      if (mode === 'select' && request.accepted !== true) return result('office_review', 'selection_declined');
      if (await read('readAppointment', undefined, true)) return result('reconcile', 'appointment_exists');
      if (!await openJob()) return result('office_review', 'job_changed');
      const available = await openings();
      if (mode === 'offer') {
        if (!available.length) return result('office_review', 'no_opening');
        const [slot] = available;
        validUntil = Math.min(validUntil, slot.fromMs);
        await currentReview();
        await currentCall();
        await currentAuthority();
        await currentReview();
        const issued = current();
        return result('offered', 'selection_required', { slotId: slot.slotId,
          startMs: slot.startMs, endMs: slot.endMs, timeZone: calendar.policy.timeZone,
          offerId: offerIdFor(slot, issued, validUntil), validUntil });
      }

      const slot = available.find(s => s.slotId === request.slotId);
      if (!slot) return result('office_review', 'slot_unavailable');
      // A long permission read cannot keep a slot open past the first travel
      // or buffer minute. Historical read-only reconciliation is independent.
      validUntil = Math.min(validUntil, slot.fromMs);
      const consent = await read('readSelection');
      if (request.offerId !== consent.offerId || !matchesOffer(slot, consent, true)) {
        return result('office_review', 'selection_unverified');
      }
      validUntil = Math.min(validUntil, Number(consent.offerId.split('.')[1]));
      const proposed = snapshot({ nonce: randomBytes(16).toString('hex'), slot, consent });
      // One durable owner per company and logical request across restarts,
      // corrections and retries. Never re-enter a partially completed write.
      await currentReview();
      await currentCall();
      await currentAuthority();
      claimed = true;
      const inserted = await write('insertClaim', { data: proposed });
      const claimedRow = await read('readClaim');
      if (inserted !== true || !same(claimedRow, proposed)) return result('reconcile', 'claim_uncertain');

      if (!(await openings()).some(item => same(item, slot)) || !await openJob()
        || await read('readAppointment', undefined, true)) return result('reconcile', 'selection_changed');
      await currentSelection(consent);
      await beforeReadback();
      await currentSelection(consent);
      await currentCall();
      await currentAuthority();
      // Distinct requests can contend for the same resource. A unique request
      // key cannot protect capacity. The adapter must condition the insert on
      // the current resource version, interval capacity and absence of this job.
      // Claim, reserve and save must also condition each write on the same
      // active paid service and installation, active call, no competing
      // effect and the latest affirmative choice.
      const reserved = await write('reserve', { data: visit(slot, consent),
        expectedVersion: slot.version, capacity: calendar.policy.capacity });
      if (reserved !== true) return result('reconcile', 'reservation_conflict');
      const { appointmentId: reservedId } = await appointment(slot, consent, null);
      if (!await openJob()) return result('reconcile', 'job_changed');
      await beforeReadback();
      // A dispatcher can cancel or move the original visit while we check
      // the service. The receiver must also condition the actual CRM change
      // on the still-scheduled visit in the proposed booking.
      await appointment(slot, consent, reservedId);
      await currentSelection(consent);
      await currentCall();
      await currentAuthority();
      const saved = await write('saveJob', { job, expectedVersion: crmVersion,
        patch: patch(slot, consent, reservedId) });
      if (saved !== true) {
        await currentCall();
        const { appointmentId: visitId } = await appointment(slot, consent, reservedId);
        await finalCallerCheck(consent);
        appointmentId = visitId;
        return result('reconcile', 'crm_conflict');
      }
      return await confirm(slot, consent, reservedId);
    } catch {
      if (failure === 'safety_escalation') return result('safety_escalation', failure);
      return result(claimed || mode === 'reconcile' ? 'reconcile'
        : ['input_invalid', 'activation_unverified'].includes(failure) ? 'held' : 'office_review', failure);
    }
  }

  return Object.freeze({ offer: input => execute('offer', input), select: input => execute('select', input),
    reconcile: input => execute('reconcile', input) });
}

module.exports = { createLaunchAppointment, createPairingExercise, isVerifiedBooking, isInstalledBooking,
  isInstalledCalendarOnly, isInstalledReversal, reviewReference, serviceReference };
