'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { exact, records } = require('./carrier-evidence');
const { OUTCOMES, URGENCIES, CUSTOMER_TYPES } =
  require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/contracts');

const receipts = new WeakMap();
const flagged = new Set(['likely_spam', 'wrong_number', 'sales_pitch']);
const inactiveBookings = new Set(['cancelled', 'missed']);
const dispositions = Object.freeze({ close: 'closed', unknown: 'unknown', reopen: 'open' });
const categories = new Set(['service_request', 'existing_job', 'uncertain', 'unsuitable', ...flagged]);
const analysisFields = ['outcome', 'customerType', 'requestKind', 'urgency', 'configuredAnalysisComplete',
  'sensitiveDataMinimized', 'officeFollowUpRequired', 'callbackNumberConfirmed', 'bookableOpportunity'];
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const scopeKeys = ['companyId', 'locationId', 'profile', 'environment'];
const outerKeys = ['scope', 'periodId', 'access', 'observedAt', 'validUntil'];

function check(ok) {
  if (!ok) throw new Error('Office evidence requires review.');
}

const fields = (row, keys) => check(exact(row, keys));
const list = rows => records(rows, 10000, 0);

// Use the minimum canonical projection. A keyword, caller number or model tag
// alone must never suppress a request. Retain ambiguous calls for a person.
function classifyOfficeCall(call, nonService = null) {
  if (!exact(call, analysisFields)
    || call.configuredAnalysisComplete !== true || call.sensitiveDataMinimized !== false
    || call.urgency !== 'routine') return 'uncertain';
  const { outcome, customerType, requestKind, officeFollowUpRequired, callbackNumberConfirmed,
    bookableOpportunity } = call;
  if (outcome === 'spam') {
    if (!['new', 'unknown'].includes(customerType) || requestKind !== 'unknown'
      || officeFollowUpRequired !== false || callbackNumberConfirmed !== false
      || bookableOpportunity !== false) return 'uncertain';
    if (nonService === null) return 'likely_spam';
    return flagged.has(nonService) ? nonService : 'uncertain';
  }
  if (nonService !== null || !['new', 'existing'].includes(customerType)) return 'uncertain';
  if (outcome === 'existing_customer' && customerType === 'existing' && requestKind === 'existing_job_follow_up'
    && officeFollowUpRequired === true && bookableOpportunity === false) return 'existing_job';
  if (outcome === 'potential_job' && requestKind === 'new_service_request' && bookableOpportunity === true
    && officeFollowUpRequired === true) return 'service_request';
  if (['out_of_area', 'unsupported_service'].includes(outcome) && bookableOpportunity === false
    && requestKind !== 'existing_job_follow_up') return 'unsuitable';
  return 'uncertain';
}

function freeze(row) {
  if (row && typeof row === 'object' && !Object.isFrozen(row)) {
    for (const item of Object.values(row)) freeze(item);
    Object.freeze(row);
  }
  return row;
}

function unique(rows, key) {
  const seen = new Map();
  for (const row of list(rows)) {
    check(id(row[key]));
    if (seen.has(row[key])) check(isDeepStrictEqual(row, seen.get(row[key])));
    else seen.set(row[key], row);
  }
  return [...seen.values()];
}

// The canonical reader links a specific issue to its request. Never infer this
// from a caller number, name, time window, or similarity of plumbing problems.
function intake(category, details, profile) {
  check(categories.has(category));
  if (flagged.has(category)) return check(details === null);
  fields(details, ['requestId', 'issueRef', 'sourceRevision', 'jobRef', 'reason', 'intent', 'serviceArea', 'preferredTime', 'contactRef',
    'contactStatus', 'eligibility', 'ownerId', 'backupOwnerId', 'dueAt', 'transferResult', 'saveStatus',
    'bookingOperationKey', ...(profile === 'launch_v1' ? ['backupAt'] : []),
    ...(Object.hasOwn(details, 'transferAttemptId') ? ['transferAttemptId'] : [])]);
  const { requestId, issueRef, jobRef, reason, serviceArea, preferredTime, contactRef, contactStatus,
    eligibility, ownerId, backupOwnerId, dueAt, transferResult, saveStatus, bookingOperationKey } = details;
  check([requestId, issueRef, details.sourceRevision, reason, serviceArea, preferredTime, backupOwnerId].every(id)
    && (category === 'service_request' ? ['service', 'estimate'].includes(details.intent) : details.intent === null)
    && (ownerId === null || id(ownerId)) && ownerId !== backupOwnerId && time(dueAt)
    && (profile !== 'launch_v1' || (time(details.backupAt) && details.backupAt <= dueAt))
    && (category === 'existing_job' ? id(jobRef) : jobRef === null)
    && ['confirmed', 'unknown', 'declined'].includes(contactStatus)
    && (contactStatus === 'confirmed' ? id(contactRef) : contactRef === null)
    && ['eligible', 'unknown', 'outside_area', 'unsupported'].includes(eligibility)
    && (category !== 'service_request' || eligibility === 'eligible')
    && (category !== 'unsuitable' || ['outside_area', 'unsupported'].includes(eligibility))
    && ['none', 'failed', 'blocked', 'uncertain', 'pending_readback'].includes(transferResult)
    && (transferResult === 'pending_readback' ? id(details.transferAttemptId) : details.transferAttemptId == null)
    && ['none', 'failed', 'uncertain', 'pending_readback'].includes(saveStatus)
    && (bookingOperationKey === null || (id(bookingOperationKey) && category === 'service_request' && saveStatus !== 'none'))
    && (profile === 'launch_v1' || (transferResult === 'none' && saveStatus === 'none')));
}

// The authenticated host chooses the input contract once, outside caller
// data. Keep historical, already reviewed classifications on their own
// path. Never accept a supplied category in place of canonical screening.
function screenCall(row) {
  fields(row, ['scope', 'periodId', 'callId', 'evidenceId', 'connectedAt', 'connectedMs',
    'analysis', 'nonService', 'details']);
  const { analysis: facts, nonService, details } = row;
  check(nonService === null || flagged.has(nonService));
  if (facts !== null) {
    fields(facts, analysisFields);
    check(OUTCOMES.has(facts.outcome) && CUSTOMER_TYPES.has(facts.customerType) && URGENCIES.has(facts.urgency)
      && ['new_service_request', 'existing_job_follow_up', 'unknown'].includes(facts.requestKind)
      && typeof facts.configuredAnalysisComplete === 'boolean' && typeof facts.sensitiveDataMinimized === 'boolean'
      && [facts.officeFollowUpRequired, facts.callbackNumberConfirmed, facts.bookableOpportunity]
        .every(value => value === null || typeof value === 'boolean'));
  }
  let category = classifyOfficeCall(facts, nonService);
  // A non-service tag cannot erase the office's pending work. An ambiguous
  // call needs a scoped review record with a backup and original deadline.
  if (flagged.has(category) && details !== null) category = 'uncertain';
  if (category === 'service_request' && details?.contactStatus === 'confirmed') {
    check(facts.callbackNumberConfirmed === true);
  }
  return { ...row, category };
}

function validateCalls(source, scope, callSource) {
  const { startAt, endAt, periodId, observedAt } = source;
  check(time(startAt) && time(endAt) && startAt < endAt && id(periodId) && id(source.lineRef)
    && id(source.scheduleRef) && source.complete === true);
  const screened = callSource === 'canonical';
  const distinct = unique(source.calls, 'callId');
  const calls = screened ? distinct.map(screenCall) : distinct;
  // The threshold connection itself may share the millisecond of the
  // automatic Stop. The final review checks the independently read reason.
  const atCountBoundary = scope.profile === 'free_test' && calls.length >= 25;
  for (const call of calls) {
    if (!screened) {
      fields(call, ['scope', 'periodId', 'callId', 'evidenceId', 'connectedAt', 'connectedMs', 'category', 'details']);
    }
    check(isDeepStrictEqual(call.scope, scope) && call.periodId === periodId && id(call.evidenceId)
      && time(call.connectedAt) && startAt <= call.connectedAt
      && (call.connectedAt < endAt || (atCountBoundary && call.connectedAt === endAt))
      && time(call.connectedMs) && call.connectedMs <= observedAt - call.connectedAt);
    intake(call.category, call.details, scope.profile);
  }
  return calls.sort((a, b) => a.connectedAt - b.connectedAt || a.callId.localeCompare(b.callId));
}

// Keep the original assignment behind the same opaque audit events as
// the office snapshot. Do not add staff details to report history or
// change the version of an already reviewed record.
const assignments = new WeakMap();
const backupClaims = new WeakSet();

function audit(row, action, at) {
  const event = { evidenceId: row.evidenceId, source: row.source ?? 'call', actorId: row.actorId ?? null, action, at,
    ...(row.reviewId ? { reviewId: row.reviewId } : {}),
    ...(row.appointmentRef ? { appointmentRef: row.appointmentRef } : {}) };
  const record = action === 'assign' ? row : row.details;
  if (record && row.scope.profile === 'free_test') {
    const { ownerId, backupOwnerId, dueAt } = record;
    assignments.set(event, { ownerId, backupOwnerId, dueAt });
  }
  return event;
}

function matchesPilotAssignment(request, pair, firstSavedAt, dueAt) {
  const { ownerId, backupOwnerId } = pair;
  let owner = ownerId, backup = backupOwnerId, deadline = dueAt, started = false;
  for (const event of request.history) {
    const step = assignments.get(event);
    if (event.action === 'assign') {
      if (!step || !started || event.at < firstSavedAt || step.dueAt < firstSavedAt || step.dueAt > deadline
        || !(step.ownerId === ownerId && step.backupOwnerId === backupOwnerId
          || step.ownerId === backupOwnerId && step.backupOwnerId === ownerId)) return false;
      owner = step.ownerId;
      backup = step.backupOwnerId;
      deadline = step.dueAt;
    } else if (event.action === 'claim') {
      if (!started || event.at < firstSavedAt || ![owner, backup].includes(event.actorId)) return false;
    } else if (step) {
      if (step.ownerId !== owner || step.backupOwnerId !== backup || step.dueAt !== deadline) return false;
      started = true;
    }
  }
  return started && request.ownerId === owner && request.backupOwnerId === backup && request.dueAt === deadline;
}

// Corrections are independently approved office records. They never rewrite
// the captured call or the counted duration. A stale branch cannot win.
function corrections(source, calls, entries) {
  const { scope, periodId, observedAt } = source;
  const evidence = new Set(calls.map(c => c.evidenceId));
  check(evidence.size === calls.length);
  check(isDeepStrictEqual(source.changeIds, entries.map(c => c.evidenceId)));
  const byCall = new Map(calls.map(c => [c.callId, c]));
  const office = [];
  for (const call of calls) {
    call.history = [audit(call, call.category, call.connectedAt)];
    call.order = -1;
  }
  for (const row of entries) {
    const common = ['scope', 'periodId', 'evidenceId', 'previous', 'actorId', 'source', 'at', 'action'];
    check(!evidence.has(row.evidenceId) && isDeepStrictEqual(row.scope, scope) && row.periodId === periodId
      && id(row.actorId) && id(row.previous) && time(row.at) && row.at <= observedAt
      && ['office', 'customer_crm', 'customer_fsm'].includes(row.source));
    evidence.add(row.evidenceId);
    check(typeof row.action === 'string');
    if (row.action !== 'reclassify') {
      const extras = { correct_contact: ['contactRef'], assign: ['ownerId', 'backupOwnerId', 'dueAt'],
        appointment_link: ['callId', 'operationKey', 'appointmentRef', 'sourceRevision'],
        office_booking: ['appointmentRef'], cancelled: ['appointmentRef'], missed: ['appointmentRef'],
        claim: [], close: [], unknown: [], reopen: [] };
      check(Object.hasOwn(extras, row.action));
      fields(row, [...common, 'requestId', ...extras[row.action]]);
      check(id(row.requestId));
      if (row.action === 'appointment_link') {
        // A historical CRM link is a locator for the original save, never
        // proof that the visit is still scheduled or permission to replace it.
        const call = byCall.get(row.callId);
        check(scope.profile === 'launch_v1' && row.source === 'customer_crm' && id(row.appointmentRef)
          && call?.details?.requestId === row.requestId && call.category === 'service_request'
          && id(row.operationKey) && row.operationKey === call.details.bookingOperationKey
          && row.sourceRevision === call.details.sourceRevision && row.at >= call.connectedAt);
      }
      office.push({ change: row, at: row.at, order: evidence.size });
      continue;
    }
    const reviewed = Object.hasOwn(row, 'reviewId');
    fields(row, [...common, 'callId', 'category', 'details', ...(reviewed ? ['reviewId'] : [])]);
    if (reviewed) check(row.source === 'office' && id(row.reviewId) && !flagged.has(row.category));
    const call = byCall.get(row.callId);
    check(call && row.previous === call.evidenceId && row.at >= call.connectedAt + call.connectedMs
      && row.at >= call.history.at(-1).at);
    intake(row.category, row.details, scope.profile);
    // A spam decision cannot erase a pending effect or a no-contact choice.
    // A separate confirmed-contact or ownership correction is required.
    check(flagged.has(call.category) !== flagged.has(row.category));
    const linked = call.details ?? row.details;
    check(linked.transferResult === 'none' && linked.saveStatus === 'none' && linked.contactStatus !== 'declined');
    if (call.original) check(isDeepStrictEqual(call.original, linked));
    Object.assign(call, { category: row.category, details: row.details, evidenceId: row.evidenceId,
      order: evidence.size, original: linked });
    call.history.push(audit(row, row.category, row.at));
  }
  return office;
}

function groupCalls(calls, office) {
  const requests = new Map(), issues = new Map(), attempts = new Set();
  const failedTransfers = new Map();
  // A repeat can arrive after a staff correction. Replay both histories in
  // order so that the new call cannot invalidate or silently undo the edit.
  const events = calls.map(call => ({ call, at: call.history.at(-1).at, order: call.order })).concat(office);
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  for (const { call, change } of events) {
    if (change) {
      applyChange(requests.get(change.requestId), change);
      continue;
    }
    const d = call.details;
    if (!d) continue;
    const { requestId, issueRef } = d;
    check(!issues.has(issueRef) || issues.get(issueRef) === requestId);
    issues.set(issueRef, requestId);
    if (!requests.has(requestId)) {
      // A repeat may arrive after the original deadline. Preserve that
      // overdue work instead of granting a fresh callback window.
      check(d.dueAt >= call.connectedAt);
      if (call.scope.profile === 'launch_v1') {
        check(d.backupAt >= call.connectedAt && d.backupAt - call.connectedAt <= 86400000);
      }
      requests.set(requestId, { ...d, transferResult: 'none', saveStatus: 'none', category: call.category, scope: call.scope,
        callIds: [], history: [], claimedBy: null, bookingStatus: 'unconfirmed', state: 'open', arrivalTime: null });
    }
    const request = requests.get(requestId);
    check(request.issueRef === issueRef && request.category === call.category && request.jobRef === d.jobRef
      && request.reason === d.reason && request.serviceArea === d.serviceArea && request.eligibility === d.eligibility
      && request.intent === d.intent && request.sourceRevision === d.sourceRevision
      && request.ownerId === d.ownerId && request.backupOwnerId === d.backupOwnerId);
    request.preferredTime = d.preferredTime;
    if (request.state === 'closed') Object.assign(request, { state: 'unknown', claimedBy: null });
    if (request.contactRef !== d.contactRef || request.contactStatus !== d.contactStatus) {
      check(request.state !== 'booked');
      request.contactStatus = [request.contactStatus, d.contactStatus].includes('declined') ? 'declined' : 'unknown';
      request.contactRef = null;
    }
    if (d.transferResult !== 'none') {
      // Different calls can have different definite failures. Keep the
      // latest result and each affected call without settling any pending leg.
      const failed = ['failed', 'blocked'].includes(d.transferResult);
      const attemptsForIssue = failedTransfers.get(requestId);
      check(request.transferResult === 'none' || (failed && attemptsForIssue));
      if (failed) {
        const history = attemptsForIssue ?? [];
        history.push({ callId: call.callId, result: d.transferResult });
        failedTransfers.set(requestId, history);
        // Preserve the shape and revision of previously valid snapshots.
        if (history.length > 1) request.failedTransferCalls = history;
      }
      request.transferResult = d.transferResult;
      if (d.transferResult === 'pending_readback') {
        check(!attempts.has(d.transferAttemptId));
        attempts.add(d.transferAttemptId);
        request.transferAttemptId = d.transferAttemptId;
        request.transferCallId = call.callId;
      }
    }
    if (d.saveStatus !== 'none') {
      check(request.saveStatus === 'none' || request.bookingOperationKey === d.bookingOperationKey);
      request.saveStatus = d.saveStatus;
      request.bookingOperationKey = d.bookingOperationKey;
    }
    request.callIds.push(call.callId);
    request.history.push(...call.history);
    request.dueAt = Math.min(request.dueAt, d.dueAt);
    // Keep the original escalation visible after a repeat or a new preset.
    if (call.scope.profile === 'launch_v1') {
      request.backupAt = Math.min(request.backupAt, d.backupAt, request.dueAt);
    }
  }
  return requests;
}

function applyChange(r, row) {
  const last = r?.history.at(-1);
  check(last && last.evidenceId === row.previous && last.at <= row.at);
  if (row.action === 'correct_contact') {
    check(id(row.contactRef) && row.contactRef !== r.contactRef && r.contactStatus !== 'declined' && r.state !== 'booked');
    // A corrected contact invalidates the prior booking approval, even if
    // the contact is later changed back to its original value.
    Object.assign(r, { contactStatus: 'confirmed', contactRef: row.contactRef, sourceRevision: row.evidenceId });
  } else if (row.action === 'claim') {
    // Assignment identifies responsibility. Only an explicit acknowledgment
    // by this request's current owner or backup establishes human receipt.
    check(row.source === 'office' && r.claimedBy === null && [r.ownerId, r.backupOwnerId].includes(row.actorId)
      && !['closed', 'booked'].includes(r.state));
    r.claimedBy = row.actorId;
  } else if (row.action === 'assign') {
    check(id(row.ownerId) && id(row.backupOwnerId) && row.ownerId !== row.backupOwnerId && time(row.dueAt));
    Object.assign(r, { ownerId: row.ownerId, backupOwnerId: row.backupOwnerId,
      dueAt: Math.min(r.dueAt, row.dueAt), claimedBy: null });
    if (r.scope.profile === 'launch_v1') r.backupAt = Math.min(r.backupAt, r.dueAt);
  } else if (row.action === 'appointment_link') {
    check(r.bookingStatus === 'unconfirmed' && r.saveStatus !== 'none'
      && r.bookingOperationKey === row.operationKey && r.callIds.includes(row.callId));
    Object.assign(r, { bookingStatus: 'prior_link', priorAppointmentRef: row.appointmentRef,
      priorAppointmentCallId: row.callId });
  } else if (row.action === 'office_booking') {
    check(row.source !== 'office' && r.category === 'service_request' && id(row.appointmentRef)
      && r.saveStatus === 'none' && r.bookingStatus === 'unconfirmed');
    Object.assign(r, { state: 'booked', bookingStatus: 'office', appointmentRef: row.appointmentRef,
      appointmentSource: row.source });
  } else if (inactiveBookings.has(row.action)) {
    if (r.bookingStatus === 'prior_link') {
      // The CRM event preserves the original operation and visit. Only
      // independent readback of the pair can settle this history below.
      check(r.scope.profile === 'launch_v1' && row.source === 'customer_crm'
        && row.appointmentRef === r.priorAppointmentRef);
    } else {
      // The original system owns the reversal. Keep its visit identity spent:
      // neither a cancellation nor a missed visit authorizes a replacement.
      check(r.bookingStatus === 'office' && row.appointmentRef === r.appointmentRef
        && row.source === r.appointmentSource);
      Object.assign(r, { state: row.action, bookingStatus: row.action });
    }
  } else {
    check(r.state !== 'booked' && (row.action !== 'reopen' || r.state !== 'open'));
    r.state = dispositions[row.action];
    if (row.action === 'reopen') r.claimedBy = null;
  }
  const event = audit(row, row.action, row.at);
  // A later assignment can change both roles. Preserve who claimed at the
  // time without changing any historical snapshot or exposing staff fields.
  if (row.action === 'claim' && r.scope.profile === 'launch_v1' && row.actorId === r.backupOwnerId) {
    backupClaims.add(event);
  }
  r.history.push(event);
}

function project(requests, at) {
  const callbacks = [], existingJobs = [], unresolved = [], issues = [], appointments = new Set();
  const operations = new Set();
  for (const r of requests.values()) {
    const { requestId, ownerId, backupOwnerId, dueAt } = r;
    const { evidenceId, source, at: updatedAt } = r.history.at(-1);
    Object.assign(r, { evidenceId, evidenceSource: source, updatedAt });
    // An incomplete save still belongs to a single logical request, even
    // while neither provider can supply a current appointment reference.
    if (r.bookingOperationKey !== null) {
      check(!operations.has(r.bookingOperationKey));
      operations.add(r.bookingOperationKey);
    }
    const visit = r.appointmentRef ?? r.priorAppointmentRef ?? r.calendarOnlyRef;
    if (visit) {
      check(!appointments.has(visit));
      appointments.add(visit);
    }
    const issue = kind => issues.push({ kind, requestId, ownerId, backupOwnerId, dueAt, evidenceId });
    const failed = !['none', 'accepted'].includes(r.transferResult);
    const uncertain = !['none', 'verified'].includes(r.saveStatus);
    if (failed) issue('failed_transfer');
    if (uncertain) issue('unverified_save');
    if (r.state === 'booked' || (r.state === 'closed' && !uncertain)) {
      r.nextStep = 'none';
      continue;
    }
    if (!ownerId) issue('unassigned');
    if (dueAt <= at) issue('overdue');
    if (failed || uncertain || !ownerId || r.state === 'unknown' || inactiveBookings.has(r.bookingStatus)
        || r.transferResult === 'accepted' || ['uncertain', 'unsuitable'].includes(r.category)) {
      r.nextStep = 'review';
      unresolved.push(r);
    } else if (r.category === 'existing_job') {
      r.nextStep = 'check_existing_job';
      existingJobs.push(r);
    } else if (r.contactStatus !== 'confirmed') {
      r.nextStep = 'verify_contact';
      unresolved.push(r);
    } else {
      r.nextStep = 'office_callback';
      callbacks.push(r);
    }
  }
  for (const queue of [callbacks, existingJobs, unresolved]) queue.sort((a, b) => a.dueAt - b.dueAt);
  return { requests: [...requests.values()], callbacks, existingJobs, unresolved, issues };
}

function attachBookings(requests, calls, scope, rows, since, observedAt, source) {
  const { isVerifiedBooking, isInstalledBooking, isInstalledCalendarOnly, isInstalledReversal } =
    require('./launch-appointment');
  const byCall = new Map(calls.map(call => [call.callId, call]));
  const seen = new Set();
  let expires = Infinity;
  for (const row of list(rows)) {
    const r = requests.get(row.logicalRequestId);
    const unlinked = isInstalledCalendarOnly(row, source);
    const reversed = isInstalledReversal(row, source);
    const call = byCall.get(row.callId);
    const events = r?.history.filter(entry => inactiveBookings.has(entry.action)) ?? [];
    // A later contact correction must survive a reversal of the original
    // visit. Never use the old contact to authorize a current booking.
    const settling = reversed || events.length > 0;
    const original = settling ? call?.details : r;
    const visit = reversed ? row.priorAppointmentRef : unlinked ? row.calendarOnlyRef : row.appointmentId;
    check((reversed || unlinked || (isVerifiedBooking(row) && isInstalledBooking(row, source)
        && row.crmVerified && row.appointmentVerified))
      && scopeKeys.every(key => scope[key] === row[key])
      && r && r.bookingOperationKey === row.operationKey && !seen.has(row.operationKey)
      && r.issueRef === row.issueRef && r.reason === row.serviceCode && r.intent === row.intent
      && original && original.ownerId === row.ownerId && original.backupOwnerId === row.backupOwnerId
      && original.sourceRevision === row.sourceRevision && original.contactStatus === 'confirmed'
      && original.contactRef === row.contactRef && id(visit)
      && (!r.priorAppointmentRef || ((!unlinked || settling) && r.priorAppointmentRef === visit
        && r.priorAppointmentCallId === row.callId))
      && (settling || r.state === 'open')
      && time(row.observedAt) && time(row.validUntil) && since <= row.observedAt && row.observedAt <= observedAt);
    expires = Math.min(expires, row.validUntil);
    seen.add(row.operationKey);
    // An independently saved visit still needs a choice on this exact call.
    // Keep the claim visible for the assigned office when the source ends
    // too early or a transfer also has a claim on this request.
    if (call?.details?.requestId !== r.requestId || call.details.bookingOperationKey !== row.operationKey
        || !time(row.selectedAtMs) || row.selectedAtMs < call.connectedAt
        || row.selectedAtMs >= call.connectedAt + call.connectedMs || r.transferResult !== 'none') continue;
    if (settling) {
      // Missing or contradictory evidence keeps the same visible exception.
      // A still-scheduled pair cannot resurrect a disputed visit.
      if (reversed && r.bookingStatus === 'prior_link' && events.length
          && events.every(event => event.action === row.reversal && isInstalledReversal(row, source, event.at))) {
        Object.assign(r, { saveStatus: 'verified', bookingStatus: row.reversal });
        // Preserve later staff decisions. Audit order also distinguishes
        // updates made within the same millisecond.
        const later = r.history.slice(r.history.indexOf(events[0]) + 1);
        if (!later.some(entry => Object.hasOwn(dispositions, entry.action))) r.state = row.reversal;
      }
      continue;
    }
    // An independently located calendar entry helps the dispatcher resolve
    // an orphan. It cannot supply a CRM link, a time or a booked outcome.
    if (unlinked) {
      r.calendarOnlyRef = row.calendarOnlyRef;
      continue;
    }
    Object.assign(r, { saveStatus: 'verified', bookingStatus: 'verified_ai', state: 'booked',
      appointmentRef: row.appointmentId });
  }
  return expires;
}

function attachTransfers(requests, calls, scope, rows, since, observedAt, source) {
  const { isVerifiedTransfer } = require('./launch-transfer');
  const byCall = new Map(calls.map(call => [call.callId, call]));
  let expires = Infinity;
  for (const row of list(rows)) {
    const r = requests.get(row.requestId), call = byCall.get(row.callId);
    check(r && call && isVerifiedTransfer(row, r, source) && scopeKeys.every(key => scope[key] === row[key])
      && r.transferResult === 'pending_readback' && row.transferResult === 'accepted'
      && row.transferAttemptId === r.transferAttemptId && r.transferCallId === row.callId
      && time(row.observedAt) && time(row.validUntil) && since <= row.observedAt && row.observedAt <= observedAt
      && [row.bridgedAt, row.acceptedAt].every(at => time(at) && call.connectedAt <= at
        && at <= Math.min(row.observedAt, call.connectedAt + call.connectedMs)));
    r.transferResult = 'accepted';
    expires = Math.min(expires, row.validUntil);
  }
  return expires;
}

/** Read-only Development projection. The trusted host authenticates the office
 * reader and pins the location. Only the independent office audit trail may
 * supply corrections. No button, model field or caller can approve a change.
 * A queue item is for human review, never authority for an outbound effect.
 */
function createOfficeFollowThrough({ scope, readOffice, readApprovedChanges, readBookings, readTransfers,
  callSource = 'reviewed', now = Date.now, timeoutMs = 5000 } = {}) {
  fields(scope, scopeKeys);
  check(['reviewed', 'canonical'].includes(callSource));
  check(scope.environment === 'development' && ['free_test', 'launch_v1'].includes(scope.profile)
    && id(scope.companyId) && id(scope.locationId) && typeof readOffice === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  const pin = Object.freeze({ ...scope });

  async function inspect(outerSignal, outerDeadline = Infinity) {
    const controller = new AbortController();
    // An office grant can expire before the projection's own read budget.
    // Carry its limit through every join, even when a reader returns late.
    const signal = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal;
    try {
      let last = now(), validUntil = outerDeadline;
      const end = last + timeoutMs;
      function clock() {
        const at = now();
        check(!signal.aborted && time(at) && time(last) && time(end) && at >= last && at < end && at < validUntil);
        return (last = at);
      }
      async function read(reader, keys) {
        const since = clock();
        const row = await bounded(() => {
          clock();
          return reader(pin, signal);
        }, Math.min(end, validUntil) - since);
        fields(row, [...outerKeys, ...keys]);
        check(row.access === 'approved' && isDeepStrictEqual(row.scope, pin) && time(row.observedAt)
          && row.observedAt >= since && row.observedAt <= clock() && time(row.validUntil));
        validUntil = Math.min(validUntil, row.validUntil);
        clock();
        return row;
      }
      async function readSource() {
        const row = await read(readOffice, ['complete', 'startAt', 'endAt', 'lineRef', 'scheduleRef', 'calls', 'changeIds']);
        return structuredClone({ ...row, calls: validateCalls(row, pin, callSource), changeIds: [...new Set(list(row.changeIds))] });
      }
      const source = await readSource();
      const { periodId, startAt, endAt, lineRef, scheduleRef } = source;
      const calls = structuredClone(source.calls);
      async function readChanges() {
        check(readApprovedChanges !== readOffice);
        const approved = await read(readApprovedChanges, ['changes']);
        check(approved.periodId === periodId);
        return structuredClone(unique(approved.changes, 'evidenceId'));
      }
      const changes = source.changeIds.length ? await readChanges() : [];
      const revision = createHash('sha256').update(JSON.stringify([calls, changes]));
      const requests = groupCalls(calls, corrections(source, calls, changes));
      const verifyBookings = readBookings && [...requests.values()].some(r => r.bookingOperationKey !== null);
      if (verifyBookings) {
        check(pin.profile === 'launch_v1' && readBookings !== readOffice && readBookings !== readApprovedChanges);
        const since = clock();
        const booked = await read(readBookings, ['bookings']);
        check(booked.periodId === periodId);
        validUntil = Math.min(validUntil,
          attachBookings(requests, calls, pin, booked.bookings, since, booked.observedAt, source));
      }
      const verifyTransfers = readTransfers && [...requests.values()].some(r => r.transferResult === 'pending_readback');
      if (verifyTransfers) {
        check(pin.profile === 'launch_v1' && ![readOffice, readApprovedChanges, readBookings].includes(readTransfers));
        const since = clock();
        const result = await read(readTransfers, ['transfers']);
        check(result.periodId === periodId);
        validUntil = Math.min(validUntil,
          attachTransfers(requests, calls, pin, result.transfers, since, result.observedAt, source));
      }
      // Re-read the live permission and source IDs after a slower evidence join.
      if (verifyBookings || verifyTransfers || changes.length) {
        if (changes.length && (verifyBookings || verifyTransfers)) check(isDeepStrictEqual(changes, await readChanges()));
        const latest = await readSource();
        check(isDeepStrictEqual({ ...source, observedAt: latest.observedAt, validUntil: latest.validUntil }, latest));
      }
      const asOf = clock();
      const queues = project(requests, asOf);
      const records = calls.map(({ callId, evidenceId, connectedAt, connectedMs, category, details, history }) =>
        ({ callId, evidenceId, connectedAt, connectedMs, category, history,
          reason: details?.reason ?? category, requestId: details?.requestId ?? null }));
      const data = { scope: pin, periodId, startAt, endAt, lineRef, scheduleRef, calls: records,
        flagged: records.filter(row => flagged.has(row.category)), ...queues };
      const version = revision.update(JSON.stringify(data)).digest('hex');
      const result = freeze({ ...data, asOf, observedAt: source.observedAt, validUntil, version });
      clock();
      receipts.set(result, isCurrent);
      return { view: result, source, changes };
    } catch { throw new Error('Office evidence requires review.'); }
    finally { controller.abort(); }
  }

  async function snapshot() {
    return (await inspect()).view;
  }

  // A managed deadline can pass without any source edit. Bound the fresh
  // read by that first pending transition as well as the original grant.
  async function isCurrent(prior, beforeMs = Infinity) {
    try {
      if (beforeMs !== Infinity && !time(beforeMs)) return false;
      const at = now();
      if (receipts.get(prior) !== isCurrent || !time(at) || at < prior.asOf
        || at >= prior.validUntil || at >= beforeMs) return false;
      const fresh = await snapshot();
      return fresh.asOf >= at && fresh.asOf < prior.validUntil && fresh.asOf < beforeMs
        && fresh.version === prior.version;
    } catch { return false; }
  }

  // Apply a proposed change to a private copy with the very same projection
  // used by the office. A correction cannot erase a pending effect or detach
  // a repeat from its issue. Only the approved audit reader can prove a save.
  function validate(source, changes, next) {
    const calls = structuredClone(source.calls);
    const after = { ...source, observedAt: next.at, changeIds: [...source.changeIds, next.evidenceId] };
    const proposed = corrections(after, calls, [...changes, next]);
    project(groupCalls(calls, proposed), next.at);
  }

  function actions(options) {
    const { authorize, append, readRestoration } = options;
    const callbacks = [readOffice, readApprovedChanges, authorize, append,
      ...[readBookings, readTransfers, readRestoration].filter(x => x !== undefined)];
    check(callbacks.every(f => typeof f === 'function') && new Set(callbacks).size === callbacks.length);
    const { bindOfficeActions } = require('./office-actions');
    const ownsView = view => receipts.get(view) === isCurrent;
    return bindOfficeActions({ scope: pin, inspect, validate, intake, ownsView, now, timeoutMs }, options);
  }
  return Object.freeze({ snapshot, isCurrent, actions });
}

module.exports = { classifyOfficeCall, createOfficeFollowThrough, matchesPilotAssignment,
  isBackupClaim: value => backupClaims.has(value),
  isOfficeSnapshot: value => receipts.has(value),
  isCurrentOfficeSnapshot: async (value, beforeMs = Infinity) =>
    receipts.has(value) && receipts.get(value)(value, beforeMs) };
