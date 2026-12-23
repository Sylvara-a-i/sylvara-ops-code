'use strict';

const { isPilotSchedule } = require('./pilot-plan');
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
  if (!exact(proof, [...envelope, ...office, 'channel', 'inboxRef', 'emailPolicy', 'paths'])
    || !current(proof, plan, nowMs) || !office.every(key => proof[key] === rule[key])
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

const event = ['callRef', 'eventRef'];
const request = ['requestRef', 'contactRef', 'sourceRevision'];

// The host reads the complete history under the admission owner. An
// empty list can offer the first exit. No result authorizes a dial, and
// an ambiguous outcome cannot be treated as a missed human attempt.
function nextAlternative(plan, proof, call, nowMs) {
  const history = call.exits;
  if (!exact(history, [...envelope, ...event, 'complete', 'attempts']) || !current(history, plan, nowMs)
    || !event.every(key => history[key] === call[key]) || history.complete !== true
    || history.observedAt < proof.observedAt || history.observedAt > call.observedAt) return 'hold';
  const { fallback, humanRef } = plan.followUp;
  let attempts;
  try { attempts = records(history.attempts, 1, 0); }
  catch { return 'hold'; }
  if (!attempts.length) return humanRef ? 'offer_human' : 'offer_voicemail';
  const [first] = attempts;
  return fallback === 'human_then_voicemail' && exact(first, ['attemptRef', 'targetRef', 'outcome', 'endedAt'])
    && reference(first.attemptRef) && first.targetRef === humanRef && first.outcome === 'no_answer'
    && time(first.endedAt) && first.endedAt > 0 && first.endedAt <= history.observedAt
    ? 'offer_voicemail' : 'hold';
}

/** Review only. The final permission observation follows any request readback.
 * A linked repeat uses the original request. Neither result is a booking or a send. */
function pilotFollowUpDisposition(plan, proof, admission, call, nowMs) {
  if (!verifiedPilotFollowUp(plan, proof, nowMs) || !exact(admission, ['routeRef', ...event])
    || admission.routeRef !== plan.routeRef
    || !exact(call, [...envelope, ...event, 'permission', 'consent', 'state', 'category', 'capture', 'request', 'readback', 'exits'])
    || !current(call, plan, nowMs) || call.observedAt < proof.observedAt || !event.every(key => reference(call[key]) && call[key] === admission[key])
    || call.permission !== 'current' || call.state !== 'active') return 'hold';
  if (call.consent === 'declined') {
    // A refusal can receive the alternative without ever entering intake.
    if (call.category !== null || call.capture !== 'declined') return 'hold';
  } else if (call.consent !== 'granted' || ![null, 'service_request'].includes(call.category)) return 'hold';
  if (['declined', 'failed', 'person_requested'].includes(call.capture)) {
    return call.request === null && call.readback === null ? nextAlternative(plan, proof, call, nowMs) : 'hold';
  }
  if (call.exits !== null || call.category !== 'service_request') return 'hold';
  const saved = call.readback;
  if (!['confirmed', 'repeat'].includes(call.capture) || !exact(call.request, request)
    || !exact(saved, [...envelope, ...event, ...request, ...office, 'result', 'callbackRequested', 'contactStatus'])
    || !current(saved, plan, nowMs) || saved.observedAt > call.observedAt
    || !event.every(key => saved[key] === call[key]) || !office.every(key => saved[key] === plan.followUp[key])
    || !request.every(key => reference(call.request[key]) && saved[key] === call.request[key])
    || saved.contactStatus !== 'confirmed' || saved.callbackRequested !== true
    || saved.result !== (call.capture === 'repeat' ? 'linked' : 'saved')) return 'hold';
  return call.capture === 'repeat' ? 'linked_request' : 'office_callback';
}

module.exports = { verifiedPilotFollowUp, pilotFollowUpDisposition };
