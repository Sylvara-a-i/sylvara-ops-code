'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { fields } = require('../sales-demo/telnyx-intake');
const { HEX } = require('../sales-demo/visit-journal');

function reference(keySecret, revision, number) {
  check(typeof revision === 'string' && HEX.test(revision)
    && typeof number === 'string' && /^\+1[2-9][0-9]{2}55501[0-9]{2}$/.test(number));
  return keyedDigest(keySecret, 'direct-voice/fictional-callback/1', [revision, number]);
}

// Prepare privately, before the line is linked. Only the commitments travel
// with the Catalyst review. Neither proposed answer belongs in the AI policy.
function prepareHandsetCheck(keySecret, revision, initial, corrected, timing = 'independent') {
  check(timing === 'independent' || timing === 'hold');
  const first = reference(keySecret, revision, initial);
  const last = reference(keySecret, revision, corrected);
  check(initial.slice(0, -2) === corrected.slice(0, -2)
    && [...initial].filter((digit, i) => digit !== corrected[i]).length === 1);
  return Object.freeze({ first, last, timing });
}

function handsetReview(input, mode) {
  if (!Object.hasOwn(input, 'handset')) return {};
  exact(input.handset, ['first', 'last', 'timing']);
  const { first, last, timing } = input.handset;
  check(mode === 'qualification' && first !== last && (timing === 'independent' || timing === 'hold')
    && [first, last].every(value => typeof value === 'string' && HEX.test(value)));
  return { handset: Object.freeze({ first, last, timing }) };
}

// Require a separate corrected draft before accepting the participant's
// acknowledgment. The keypress cannot prove playback or supply media time.
function createHandsetWitness({ visit, journal, keySecret, carrier, readObservation }) {
  const { selection, review, mode } = visit;
  const { handset } = handsetReview(review, mode);
  const { batch, claim, seal } = journal;
  check(handset && typeof readObservation === 'function');
  const holdUsage = handset.timing === 'hold';
  const matches = (number, expected) => reference(keySecret, selection.revision, number) === expected;

  function submission(args, previous, session) {
    const { revision, terminal, callback_number: number, callback_confirmed: confirmed } = args;
    check([1, 2, 3].includes(revision) && terminal === (revision === 3) && confirmed === terminal
      && matches(number, revision === 1 ? handset.first : handset.last));
    if (revision === 1) return {};
    checkDraft(previous, session);
    // A receipt covers the entire corrected intake in fixed field order.
    // Only the explicit confirmation may change before the terminal tool.
    const basis = seal('handset-draft', session,
      ...fields.filter(key => key !== 'callback_confirmed').map(key => args[key]));
    if (terminal) {
      check(basis === previous.basis);
      return { basis };
    }
    return { basis, original: previous.event };
  }

  function checkDraft(draft, session) {
    check(draft?.terminal === false && draft.session === session
      && typeof draft.event === 'string' && HEX.test(draft.event));
  }

  async function acknowledge({ binding, owner }, eventId, signal) {
    const { callKey, session } = binding;
    const command = { binding, owner, attached: true };
    const [draft, next, final, dial, screen] = await batch(
      ['revision/2', 'revision/3', 'final', 'dial', 'screen'].map(kind => [kind, callKey]));
    checkDraft(draft, session);
    check(next === null && final === null && screen?.session === session && dial?.admission?.callKey === callKey);
    const confirmedAt = await carrier.active(callKey, signal, command);
    check(screen.at < confirmedAt);
    const mark = { session, admissionKey: dial.admission.admissionKey, draft: draft.event,
      event: seal('handset', session, eventId), confirmedAt };
    check(await claim('handset', callKey, mark, signal));
    await carrier.active(callKey, signal, command);
  }

  function marked(mark, session, draft) {
    checkDraft(draft, session);
    exact(mark, ['session', 'admissionKey', 'draft', 'event', 'confirmedAt']);
    check(mark.session === session && mark.draft === draft.event && Number.isSafeInteger(mark.confirmedAt)
      && typeof mark.event === 'string' && HEX.test(mark.event));
    return seal('handset-receipt', mark.admissionKey, mark.draft, draft.basis, mark.event, mark.confirmedAt);
  }

  // The independent reader has the preselected answer before the call.
  // Timing is fixed in the grant. An unavailable measurement cannot downgrade
  // the visit to a nonbillable test or become a supplier-derived estimate.
  async function read(target, signal) {
    // A pre-call answer cannot attest to a future carrier or session ID.
    // Resolve it only by the reviewed visit. Bind the dynamic keys below.
    const query = holdUsage ? Object.freeze({ release: visit.release, revision: selection.revision }) : target;
    const observations = await readObservation(query, signal);
    signal.throwIfAborted();
    check(Array.isArray(observations) && observations.length <= 1);
    if (!observations.length) return [];
    const [row] = observations;
    exact(row, [...Object.keys(query), 'status', 'callbackNumber',
      ...(holdUsage ? [] : ['connectedAtMs', 'closedAtMs'])]);
    const { callbackNumber, status, connectedAtMs, closedAtMs, ...identity } = row;
    check(same(identity, query) && status === (holdUsage ? 'callback_preselected' : 'media_observed')
      && matches(callbackNumber, handset.last));
    const { callKey, sessionKey, admissionKey } = target;
    const [first, draft, last, mark] = await batch(
      ['revision/1', 'revision/2', 'revision/3', 'handset'].map(kind => [kind, callKey]));
    checkDraft(first, sessionKey);
    checkDraft(draft, sessionKey);
    check(last?.terminal === true && last.session === sessionKey && draft.original === first.event
      && typeof draft.basis === 'string' && HEX.test(draft.basis) && draft.basis === last.basis
      && last.handset === marked(mark, sessionKey, draft) && mark.admissionKey === admissionKey);
    const owners = await batch([['tool', first.event], ['tool', draft.event]]);
    signal.throwIfAborted();
    check(same(owners, [callKey, callKey]));
    return [{ callKey, sessionKey, admissionKey, revision: 3, callbackNumber, confirmedAt: mark.confirmedAt,
      ...(holdUsage ? { status: 'handset_acknowledged' } : { status: 'final_confirmed', connectedAtMs, closedAtMs }) }];
  }

  return Object.freeze({ submission, acknowledge, marked, read, holdUsage });
}

module.exports = { prepareHandsetCheck, handsetReview, createHandsetWitness };
