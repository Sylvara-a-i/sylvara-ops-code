'use strict';

const { isPilotSchedule } = require('./pilot-plan');
const { sameHandling } = require('./coverage-rules');
const { pilotCallbackDue, missedShift } = require('./pilot-callback-clock');
const { exact, records, reference } = require('./carrier-evidence');

const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const envelope = ['routeRef', 'source', 'observedAt', 'validUntil'];
const office = ['ownerId', 'backupOwnerId', 'deadline'];

function current(row, plan, nowMs) {
  return row.routeRef === plan.routeRef && row.source === 'independent_readback'
    && time(row.observedAt) && time(row.validUntil) && row.observedAt <= nowMs && nowMs < row.validUntil;
}

/** The trusted reader supplies the signed plan and an independent observation.
 * The references correlate evidence. They cannot authenticate a source or activate a route. */
function verifiedPilotFollowUp(plan, proof, nowMs) {
  if (!isPilotSchedule(plan) || !time(nowMs)) return false;
  const rule = plan.followUp;
  if (!exact(proof, [...envelope, ...office, 'staffedThrough', 'channel', 'inboxRef', 'emailPolicy', 'paths'])
    || !current(proof, plan, nowMs) || !office.every(key => proof[key] === rule[key])
    || !time(proof.staffedThrough) || proof.staffedThrough <= nowMs
    || proof.inboxRef !== rule.inboxRef || proof.channel !== (rule.inboxRef ? 'office_and_email' : 'office')
    || proof.emailPolicy !== (rule.inboxRef ? 'confirmed_save_only' : 'disabled')) return false;
  const kinds = rule.fallback === 'human_then_voicemail' ? ['human', 'voicemail'] : [rule.fallback];
  try {
    // Two independent direct exits, never a forward from the human line to another line.
    const paths = records(proof.paths, kinds.length, kinds.length);
    return kinds.every((kind, index) => {
      const step = paths[index];
      if (!exact(step, ['kind', 'when', 'path', 'testedAt', 'terminal', 'forwarding'])) return false;
      const [from, to] = records(step.path, 2, 2);
      return step.kind === kind && step.when === (index ? 'human_unavailable' : 'fallback')
        && from === plan.numberRef && to === (kind === 'human' ? rule.humanRef : rule.voicemailRef)
        && time(step.testedAt) && step.testedAt > 0 && step.testedAt <= proof.observedAt && step.forwarding === 'none'
        && step.terminal === (kind === 'human' ? 'answered' : 'voicemail');
    });
  } catch { return false; }
}

// Only use this list after checking the shape of the rehearsal. None of
// these references can stand in for an admitted call or a later switchback.
function rehearsalOfficeRefs(proof) {
  return [proof.requestRef, proof.assignmentRef, proof.connection.evidenceRef,
    proof.owner.evidenceRef, proof.backup.evidenceRef, ...(proof.inbox ? [proof.inbox.receiptRef] : [])];
}

// Use one fictional request from a verified, in-scope staging call. A
// destination name or a successful submission alone cannot prove delivery.
// The two observers must see the same assignment through their own access.
function verifiedOfficeRehearsal(plan, setup, proof, reserved) {
  if (!exact(proof, ['source', 'routeRef', 'signedRef', 'callRef', 'requestRef', 'assignmentRef',
    'connection', 'firstSavedAt', 'saveVerifiedAt', 'staffedThrough', 'dueAt', 'owner', 'backup', 'inbox'])
    || proof.source !== 'independent_assignment_readback' || proof.routeRef !== plan.routeRef
    || proof.signedRef !== setup.signedRef) return false;
  // The route reference binds the company, location, line, journey and setup revision.
  const { connection, firstSavedAt, saveVerifiedAt, staffedThrough, dueAt, owner, backup, inbox } = proof;
  const sample = setup.probes.find(row => (row.trace ?? row).callRef === proof.callRef);
  const call = sample?.trace ?? sample;
  const identity = ['routeRef', 'signedRef', 'callRef'];
  const assignment = [...identity, 'requestRef', 'assignmentRef'];
  const matches = (row, fields) => fields.every(key => row[key] === proof[key]);
  if (!call || call.path.length !== 2 || call.path[1] !== plan.numberRef
    || !exact(connection, [...identity, 'source', 'evidenceRef', 'connectedAt', 'endedAt', 'observedAt'])
    || connection.source !== 'independent_connection_readback' || !matches(connection, identity)) return false;
  const { connectedAt, endedAt, observedAt } = connection;
  // A staging clock only changes which coverage rule is being tested. The
  // actual call, save, queue visibility and shift all use the physical clock.
  const windowAt = sample.clock?.effectiveAt ?? call.receivedAt;
  if (![connectedAt, endedAt, observedAt, firstSavedAt, saveVerifiedAt, dueAt].every(time)
    || connectedAt < call.observedAt || connectedAt >= call.validUntil || endedAt <= connectedAt
    || (sample.clock && connectedAt >= sample.clock.resetAt)
    || !sameHandling(plan, windowAt, windowAt + (connectedAt - call.receivedAt))
    || observedAt < endedAt || observedAt >= setup.restoredAt
    || firstSavedAt < connectedAt || saveVerifiedAt < firstSavedAt || saveVerifiedAt > endedAt
    || pilotCallbackDue(plan, firstSavedAt, staffedThrough) !== dueAt) return false;

  function visible(read, person) {
    if (!exact(read, [...assignment, 'source', 'observerId', 'evidenceRef', 'visibleAt', 'observedAt'])
      || read.source !== 'independent_queue_readback' || read.observerId !== person
      || !matches(read, assignment)
      || !time(read.visibleAt) || !time(read.observedAt) || read.visibleAt < firstSavedAt
      || read.visibleAt > dueAt || missedShift(plan.businessHours, call.receivedAt, read.visibleAt)
      || read.observedAt < Math.max(saveVerifiedAt, read.visibleAt) || read.observedAt >= setup.restoredAt) return false;
    return true;
  }
  const { ownerId, backupOwnerId, inboxRef } = plan.followUp;
  if (!visible(owner, ownerId) || !visible(backup, backupOwnerId)) return false;
  if (inboxRef) {
    if (!exact(inbox, [...assignment, 'source', 'inboxRef', 'receiptRef', 'outcome', 'submittedAt', 'at'])
      || inbox.source !== 'independent_inbox_readback' || !matches(inbox, assignment)
      || inbox.inboxRef !== inboxRef || inbox.outcome !== 'delivered'
      || !time(inbox.submittedAt) || !time(inbox.at) || inbox.submittedAt <= saveVerifiedAt
      || inbox.at < inbox.submittedAt || inbox.at >= setup.restoredAt) return false;
  } else if (inbox !== null) return false;
  const ids = rehearsalOfficeRefs(proof);
  if (new Set(ids).size !== ids.length || ids.some(id => !reference(id) || reserved.has(id))) return false;
  for (const id of ids) reserved.add(id);
  return true;
}

const event = ['callRef', 'eventRef'];
const request = ['requestRef', 'contactRef', 'sourceRevision'];

// The host reads the complete history under the admission owner. An
// empty list can offer the first exit. No result authorizes a dial, and
// an ambiguous outcome cannot be treated as a missed human attempt.
function nextAlternative(plan, proof, call, admittedAt, nowMs) {
  const history = call.exits;
  if (!exact(history, [...envelope, ...event, 'complete', 'attempts']) || !current(history, plan, nowMs)
    || !event.every(key => history[key] === call[key]) || history.complete !== true
    || history.observedAt < Math.max(proof.observedAt, admittedAt) || history.observedAt > call.observedAt) return 'hold';
  const { fallback, humanRef } = plan.followUp;
  let attempts;
  try { attempts = records(history.attempts, 1, 0); }
  catch { return 'hold'; }
  if (!attempts.length) return humanRef ? 'offer_human' : 'offer_voicemail';
  const [first] = attempts;
  return fallback === 'human_then_voicemail' && exact(first, ['attemptRef', 'targetRef', 'outcome', 'endedAt'])
    && reference(first.attemptRef) && first.targetRef === humanRef && first.outcome === 'no_answer'
    && time(first.endedAt) && first.endedAt >= admittedAt && first.endedAt <= history.observedAt
    ? 'offer_voicemail' : 'hold';
}

/** Review only. The final permission observation follows any request readback.
 * A linked repeat uses the original request. Neither result is a booking or a send. */
function pilotFollowUpDisposition(plan, proof, admission, call, nowMs) {
  if (!verifiedPilotFollowUp(plan, proof, nowMs) || !exact(admission, ['routeRef', ...event, 'admittedAt'])
    || admission.routeRef !== plan.routeRef || !time(admission.admittedAt) || admission.admittedAt <= 0
    || !exact(call, [...envelope, ...event, 'permission', 'consent', 'state', 'category', 'capture', 'request', 'readback', 'exits'])
    || !current(call, plan, nowMs) || call.observedAt < Math.max(proof.observedAt, admission.admittedAt)
    || !event.every(key => reference(call[key]) && call[key] === admission[key])
    || call.permission !== 'current' || call.state !== 'active') return 'hold';
  if (call.consent === 'declined') {
    // A refusal can receive the alternative without ever entering intake.
    if (call.category !== null || call.capture !== 'declined') return 'hold';
  } else if (call.consent !== 'granted' || ![null, 'service_request'].includes(call.category)) return 'hold';
  if (['declined', 'failed', 'person_requested'].includes(call.capture)) {
    return call.request === null && call.readback === null ? nextAlternative(plan, proof, call, admission.admittedAt, nowMs) : 'hold';
  }
  if (call.exits !== null || call.category !== 'service_request') return 'hold';
  const saved = call.readback;
  if (!['confirmed', 'repeat'].includes(call.capture) || !exact(call.request, [...request, 'confirmedAt', 'original'])
    || !exact(saved, [...envelope, ...event, ...request, ...office, 'result', 'callbackRequested', 'contactStatus',
      'confirmedAt', 'firstSavedAt', 'dueAt'])
    || !current(saved, plan, nowMs) || saved.observedAt > call.observedAt
    || !event.every(key => saved[key] === call[key]) || !office.every(key => saved[key] === plan.followUp[key])
    || !request.every(key => reference(call.request[key]) && saved[key] === call.request[key])
    || !time(saved.confirmedAt) || saved.confirmedAt !== call.request.confirmedAt
    || saved.confirmedAt < admission.admittedAt || saved.confirmedAt > saved.observedAt
    || !time(saved.firstSavedAt) || saved.firstSavedAt > saved.observedAt || !time(saved.dueAt)
    || saved.dueAt !== pilotCallbackDue(plan, saved.firstSavedAt, proof.staffedThrough)
    || saved.contactStatus !== 'confirmed' || saved.callbackRequested !== true
    || saved.result !== (call.capture === 'repeat' ? 'linked' : 'saved')) return 'hold';
  const original = call.request.original;
  if (call.capture === 'confirmed') {
    return original === null && saved.firstSavedAt >= saved.confirmedAt ? 'office_callback' : 'hold';
  }
  // Require the earlier request supplied by the authenticated reader.
  // A repeat cannot restart the clock, even if the original is overdue.
  return exact(original, ['requestRef', 'firstSavedAt', 'dueAt']) && original.firstSavedAt < admission.admittedAt
    && original.requestRef === saved.requestRef && original.firstSavedAt === saved.firstSavedAt
    && original.dueAt === saved.dueAt ? 'linked_request' : 'hold';
}

module.exports = { verifiedPilotFollowUp, verifiedOfficeRehearsal, rehearsalOfficeRefs, pilotFollowUpDisposition };
