'use strict';

const { randomBytes } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { setTimeout: pause } = require('node:timers/promises');
const { check } = require('../sales-demo/ledger');
const { bounded } = require('../launch-catch-handoff');
const { hangup, refusal, progressTime, ringSeconds } = require('./twilio');
const { requiredMedia } = require('./openai-protocol');
const { HEX } = require('../sales-demo/visit-journal');

// This private application handles one reviewed assignment. Configuration
// selection happens outside the call, never from a SIP header or caller ID.
function createCarrier({ visit, guard, journal, effects, readCall, limitParent, readRunningSettlement, timeoutMs }) {
  const { plan: { route }, release } = visit;
  const { opensAt, expiresAt, receivingLine, testCaller, keypadWindowMs, noticeDurationMs, visitKey } = route;
  const { accountSid, maxCallSeconds, twilio } = visit;
  const { seal, read, batch, record, claim } = journal;
  const { permit } = guard;
  const keyOf = sid => 'call_' + seal('carrier', visit.review.account, sid);
  const { parentBudgetSeconds, applyParentLimit, keypadCueMs = 0 } = visit.review;
  // A first key interrupts the cue and starts the inter-digit wait.
  // Only the upper bound includes the full cue and both waiting windows.
  const latestChoiceMs = keypadCueMs + 2 * keypadWindowMs + timeoutMs;
  const collectMs = parentBudgetSeconds || keypadCueMs ? latestChoiceMs : keypadWindowMs;
  const greetingMs = noticeDurationMs + collectMs;
  function parentDeadline(call) {
    check(Number.isSafeInteger(call.createdAt) && Number.isSafeInteger(call.offeredAt)
      && call.createdAt >= opensAt && call.createdAt <= call.offeredAt);
    return call.createdAt + parentBudgetSeconds * 1000;
  }
  // Preserve the carrier ring buffer, screening deadline and response
  // allowance. Do not spend a greeting or admission if even the earliest
  // Dial would have no whole second left. Slow reads can change this result.
  const setupMs = ringSeconds * 1000 + 5000 + 3000 + timeoutMs;
  function dialSeconds(at, leadMs = 0, call) {
    // Reserve a separate post-Dial response for the parent. This tightens
    // the outbound limit only. It cannot enforce a carrier-side disconnect.
    let deadline = expiresAt;
    if (parentBudgetSeconds) {
      const end = call ? parentDeadline(call) : at + parentBudgetSeconds * 1000;
      deadline = Math.min(deadline, end - timeoutMs);
    }
    const seconds = Math.floor((deadline - at - leadMs - setupMs) / 1000);
    check(seconds > 0);
    return Math.min(maxCallSeconds, seconds);
  }

  // Only the private Development authority requires a dedicated Job. Link
  // must remain possible before it starts, and a failed Job must never
  // prevent refusal, withdrawal, Stop or terminal readback.
  async function requireSettlement(signal, beforePickup = false) {
    if (readRunningSettlement === undefined) return expiresAt;
    return verifyReservation(await read('settlement', permit), signal, beforePickup);
  }

  async function verifyReservation(attempt, signal, beforePickup = false) {
    check(attempt !== null);
    // A running scheduler entry cannot tell us when this invocation will end.
    // New phone reservations pin one last pickup instant. Never restart that
    // clock on inspection, a cold worker or a repeated scheduler read.
    let admitBefore = expiresAt;
    if (parentBudgetSeconds) {
      admitBefore = attempt.admitBefore;
      check(Number.isSafeInteger(admitBefore) && admitBefore > opensAt
        && admitBefore <= expiresAt - parentBudgetSeconds * 1000);
      if (beforePickup) check(guard.current(signal) < admitBefore);
    }
    const reserved = id => parentBudgetSeconds
      ? same(attempt, { owner: seal('settlement', release, id, admitBefore), admitBefore })
      : attempt === seal('settlement', release, id);
    const id = await readRunningSettlement(signal, reserved);
    const at = guard.current(signal);
    check(reserved(id) && (!beforePickup || at < admitBefore));
    return admitBefore;
  }

  async function recordedCall(optional) {
    const call = await read('visit', permit);
    if (optional && call === null) return null;
    check(call && call.callKey === keyOf(call.parentSid) && call.release === release);
    return call;
  }

  async function original(optional = false) {
    const call = await recordedCall(optional);
    if (call) check(await read('parent', call.callKey) === permit);
    return call;
  }

  function workerOwner(binding, priorOwner) {
    // Older assignments stored the worker separately. Never combine two
    // formats. A co-located session has neither kind of split worker.
    const embedded = binding && Object.hasOwn(binding, 'worker');
    check(!embedded || priorOwner === null);
    const owner = embedded ? binding.worker : priorOwner;
    check((!embedded && owner === null) || (typeof owner === 'string' && HEX.test(owner)));
    return owner;
  }

  // One bounded read of the immutable owners for this control request.
  // Resolve keys from the sealed visit, never from an incoming session ID.
  async function liveOwner(stages) {
    const { callKey } = await recordedCall(false);
    const keys = ['parent', 'accept', 'live_worker', ...stages].map(kind => [kind, callKey]);
    const [parent, binding, priorOwner, ...receipts] = await batch(keys);
    check(parent === permit);
    return { callKey, binding, owner: workerOwner(binding, priorOwner), receipts };
  }

  // A private tablet observation can corroborate a running Job only. It
  // must neither create a reservation nor grant a subsequent admission.
  async function inspectSettlement(signal) {
    check(typeof readRunningSettlement === 'function');
    dialSeconds(guard.current(signal), greetingMs);
    await guard.verify(signal);
    check(await original(true) === null);
    const admitBefore = await requireSettlement(signal, true);
    await guard.verify(signal);
    check(await original(true) === null);
    const at = guard.current(signal);
    check(at < admitBefore);
    dialSeconds(at, greetingMs);
  }

  const terminalEvents = ['ended', 'hangup', 'bridged', 'terminal'];
  async function status(callKey, signal, observe = [], command) {
    const keys = [['stop', callKey], ['control_stop', callKey]];
    keys.push(...observe.map(kind => [kind, callKey]));
    // A slow permission or scheduler read can outlive a command receipt.
    // Include the split worker in the final observation before each grant.
    if (command) keys.push(['session', command.binding.session], ['accept', callKey],
      ['live_worker', callKey], ['live_accept', callKey], ['live_attached', callKey]);
    const [stopped, controlStop, ...terminal] = await guard.observe(signal, keys);
    check(stopped === null && controlStop === null);
    if (command) {
      const [call, binding, prior, accepted, attached] = terminal.splice(observe.length);
      check(call === callKey && same(binding, command.binding) && workerOwner(binding, prior) === command.owner
        && accepted === command.owner && attached === (command.attached ? command.owner : null));
    }
    return { at: guard.current(signal), ended: terminal.some(value => value !== null) };
  }

  const open = async (callKey, signal) => (await status(callKey, signal)).at;
  const observation = (callKey, signal, command) => status(callKey, signal, terminalEvents, command);

  // Either side can close before screening. A stale active carrier read
  // cannot overrule a close already observed by the Live sideband.
  async function active(callKey, signal, command) {
    const { at, ended } = await observation(callKey, signal, command);
    check(!ended);
    return at;
  }

  // The signed initial TwiML form has no event timestamp. Reconcile it to
  // the still-live inbound Call resource before spending this visit.
  async function live(sid, parent, signal, beforeRetry, dial) {
    let data;
    for (const delay of [0, 100, 250]) {
      if (delay) {
        await pause(delay, undefined, { signal });
        await beforeRetry();
      }
      signal.throwIfAborted();
      data = await bounded(() => readCall(sid, signal), timeoutMs);
      if (data !== null) break;
    }
    if (data === null) return false;
    const at = guard.current(signal);
    const created = progressTime(data?.date_created);
    // The Call resource has whole-second precision. Do not round a new
    // visit down to authorize an unclaimed call from the previous one.
    check(data?.account_sid === accountSid && data.sid === sid
      && ['ringing', 'in-progress'].includes(data.status)
      && Number.isSafeInteger(created) && created <= at && created >= opensAt);
    // Only a still unanswered SIP leg can be offered for Live acceptance.
    // A stale Call read never overrides a signed answer already observed.
    if (parent) check(data.status === 'ringing' && data.direction === 'outbound-dial' && data.parent_call_sid === parent
      && created >= Math.floor(dial.at / 1000) * 1000 && twilio.matchesTarget(data.to, dial.link));
    else check(data.direction === 'inbound' && data.parent_call_sid === null
      && data.to === receivingLine && data.from === testCaller);
    return { created, status: data.status };
  }

  async function stop(callKey, signal) {
    await record('stop', callKey, true, signal);
  }

  async function inbound(input, signal, receivedAt) {
    check(!Object.hasOwn(input, 'Digits'));
    dialSeconds(guard.current(signal), greetingMs);
    const parentSid = input.CallSid;
    const callKey = keyOf(parentSid);
    const unclaimed = async () => {
      const [visit, parent] = await guard.observe(signal, [['visit', permit], ['parent', callKey]]);
      check(visit === null && parent === null);
    };
    await unclaimed();
    const admitBefore = await requireSettlement(signal, true);
    const parent = await live(parentSid, null, signal, unclaimed);
    check(parent);
    const call = { parentSid, callKey, release, offeredAt: receivedAt };
    if (parentBudgetSeconds) call.createdAt = parent.created;
    function checkPickup(at) {
      check(at < admitBefore);
      dialSeconds(at, greetingMs, call);
    }
    checkPickup(await open(callKey, signal));
    check(await claim('parent', callKey, permit, signal));
    // Admission can consume part of an answered call. Preserve trusted
    // ingress independently of the earlier carrier creation timestamp.
    check(await claim('visit', permit, call, signal));
    // Anchor the minimum playback interval after the admission reads.
    const at = await active(callKey, signal);
    checkPickup(at);
    await record('notice', callKey, { at, revision: route.noticeVersion }, signal);
    checkPickup(await active(callKey, signal));
    return twilio.play;
  }

  async function noticeComplete(call, input, signal, receivedAt) {
    const { callKey } = call;
    const notice = await read('notice', callKey);
    const at = await active(callKey, signal);
    const tooLate = time => (keypadCueMs > 0 && time + collectMs >= expiresAt)
      || (parentBudgetSeconds && time + collectMs >= parentDeadline(call));
    if (Object.hasOwn(input, 'Digits') || !notice || receivedAt < notice.at + noticeDurationMs
      || at + keypadWindowMs >= expiresAt || tooLate(at)
      || !await claim('keypad', callKey, { at }, signal)) {
      await stop(callKey, signal);
      return hangup;
    }
    const confirmed = await active(callKey, signal);
    if (tooLate(confirmed)) {
      await stop(callKey, signal);
      return hangup;
    }
    return twilio.collect;
  }

  async function choice(call, input, signal, receivedAt) {
    const { callKey, parentSid } = call;
    const keypad = await read('keypad', callKey);
    const { at, ended } = await observation(callKey, signal);
    const elapsed = receivedAt - keypad?.at;
    // With finishOnKey disabled and a two-digit ceiling, a single digit
    // cannot terminate the Gather early. Fail closed on truncated callbacks.
    const eligible = elapsed >= keypadWindowMs && elapsed <= latestChoiceMs
      && !Object.hasOwn(input, 'SpeechResult') && !Object.hasOwn(input, 'UnstableSpeechResult');
    const disposition = eligible && input.Digits === '1' ? 'accepted'
      : eligible && input.Digits === '0' ? 'declined' : 'invalid';
    const received = seal('choice', Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    const decision = { at, receivedAt, disposition, notice: route.noticeVersion, received };
    // A close prevents new consent, but a conflicting signed choice can
    // still withdraw permission before settlement or delivery.
    const won = !ended && await claim('consent', callKey, decision, signal);
    // A carrier redelivery is not a new keypad action. It owns neither a
    // second Dial nor a veto of a previously accepted identical form.
    if (!won && (await read('consent', callKey))?.received === received) return hangup;
    if (!won || disposition !== 'accepted') {
      await stop(callKey, signal);
      return won && disposition === 'declined' ? twilio.decline : hangup;
    }
    // Refusal and the approved alternative never depend on time for AI.
    dialSeconds(guard.current(signal), 0, call);
    const parent = await live(parentSid, null, signal, () => active(callKey, signal));
    check(parent);
    const carrierLegRef = seal('leg', accountSid, parentSid);
    const consentReceiptRef = seal('consent', callKey, decision);
    const admissionKey = seal('admission', release, callKey, carrierLegRef, consentReceiptRef);
    const admission = { provider: 'twilio', callKey, carrierLegRef, consentReceiptRef, admissionKey };
    await requireSettlement(signal);
    dialSeconds(await active(callKey, signal), 0, call);
    if (applyParentLimit) {
      // Only the winner of the durable affirmative choice may update this
      // active parent. A lost reply spends that choice. Never retry on replay.
      check(parent.status === 'in-progress' && parent.created === call.createdAt);
      check(await bounded(() => limitParent(parentSid, signal), timeoutMs) === 'acknowledged');
      // A carrier reply cannot prove the independent settlement Job is still running.
      await requireSettlement(signal);
      dialSeconds(await active(callKey, signal), 0, call);
    }
    check(await effects.commit('admission', visitKey, admissionKey, null, admission, false, signal));
    await effects.verify('admission', visitKey, admissionKey, null, admission);
    const link = randomBytes(32).toString('hex');
    // The read-only terminal Job receives no project or signing settings.
    // Bind all approved carrier representations to this one dial in advance.
    const destinations = twilio.targets(link).map(to => seal('sip-target', to));
    const dialAt = await active(callKey, signal);
    dialSeconds(dialAt, 0, call);
    check(await claim('dial', callKey, { admission, link, destinations, at: dialAt,
      ...(applyParentLimit && { acknowledgedLimit: parentBudgetSeconds }) }, signal));
    return twilio.dial(link, dialSeconds(await active(callKey, signal), 0, call));
  }

  async function offeredChild(callKey, signal) {
    // An incoming webhook can trail a signed close. Check the offered
    // child together with the vetoes before spending either carrier read.
    const keys = ['stop', 'control_stop', 'accept', 'answered', 'child', 'live_worker', ...terminalEvents];
    const [stopped, withdrawn, accepted, answered, child, prior, ...end] =
      await guard.observe(signal, keys.map(kind => [kind, callKey]));
    check(stopped === null && withdrawn === null && accepted === null && answered === null
      && prior === null && end.every(value => value === null));
    return child;
  }

  async function admitted(callKey, signal, offer = false) {
    const [parent, notice, keypad, decision, dial] = await batch(
      ['parent', 'notice', 'keypad', 'consent', 'dial'].map(kind => [kind, callKey]));
    check(parent === permit);
    check(notice?.revision === route.noticeVersion && notice.at >= opensAt
      && keypad?.at >= notice.at + noticeDurationMs
      && decision?.disposition === 'accepted' && decision.notice === notice.revision
      && decision.receivedAt >= keypad.at + keypadWindowMs
      && decision.receivedAt <= keypad.at + latestChoiceMs
      && decision.at >= decision.receivedAt && dial?.at >= decision.at
      && (applyParentLimit ? dial.acknowledgedLimit === parentBudgetSeconds : !Object.hasOwn(dial, 'acknowledgedLimit'))
      && dial.admission.callKey === callKey && dial.admission.consentReceiptRef === seal('consent', callKey, decision));
    await effects.verify('admission', visitKey, dial.admission.admissionKey, null, dial.admission);
    if (offer) return { dial, initiated: await offeredChild(callKey, signal) };
    await open(callKey, signal);
    return { dial, notice, keypad, decision };
  }

  async function progress(call, input, signal) {
    const { callKey } = call;
    const at = input.at;
    const status = input.CallStatus;
    const child = !!input.ParentCallSid;
    // Number-level completion does not promise child progress metadata.
    // Its authenticated terminal disposition is an immediate veto, even
    // before admission. Delivery time cannot substitute for hangup time.
    if (!child) {
      if (status !== 'completed' || !/^[1-9]\d{0,4}$/.test(input.CallDuration)) return stop(callKey, signal);
      return record('hangup', callKey, { sid: input.CallSid, seconds: Number(input.CallDuration) }, signal);
    }
    const start = (await read('dial', callKey)).at;
    check(at >= Math.floor(start / 1000) * 1000 && at <= guard.current(signal));
    if (status === 'initiated') {
      check(input.SequenceNumber === '0');
      await record('child', callKey, { sid: input.CallSid, at, sequence: 0 }, signal);
    } else if (status === 'in-progress') {
      check(input.SequenceNumber === '1');
      await record('answered', callKey, { sid: input.CallSid, at, sequence: 1 }, signal);
    } else if (status === 'completed') {
      check(input.SequenceNumber === '2');
      if (!/^[1-9]\d{0,4}$/.test(input.CallDuration)) return stop(callKey, signal);
      await record('ended', callKey,
        { sid: input.CallSid, at, sequence: Number(input.SequenceNumber), seconds: Number(input.CallDuration) }, signal);
    } else await stop(callKey, signal);
  }

  async function parentEnd(call, receipt, signal, verify) {
    const { callKey, parentSid, offeredAt } = call;
    check(receipt?.sid === parentSid);
    if (verify) {
      const data = await bounded(() => readCall(parentSid, signal), timeoutMs);
      const at = progressTime(data?.end_time);
      check(data.status === 'completed' && data.direction === 'inbound' && data.sid === parentSid
        && data.account_sid === accountSid && data.parent_call_sid === null
        && data.to === receivingLine && data.from === testCaller && data.duration === String(receipt.seconds)
        && at >= offeredAt && at <= guard.current(signal));
      if (parentBudgetSeconds) check(progressTime(data.date_created) === call.createdAt);
      await record('parent_end', callKey, { ...receipt, at }, signal);
    }
    const end = await read('parent_end', callKey);
    check(end?.sid === parentSid && end.seconds === receipt.seconds);
    // A whole-second end timestamp can hide an overrun within that second.
    // Retain the true closure even when it cannot qualify the test.
    if (parentBudgetSeconds) check(end.seconds <= parentBudgetSeconds && Number.isSafeInteger(end.at)
      && end.at + 1000 <= parentDeadline(call));
    return end;
  }

  // Progress Timestamp describes when an event fired. Keep it separate from
  // end_time on the matched SIP Call even when the Dial action was received.
  async function childEnd(call, ended, dial, signal, verify) {
    const { callKey, parentSid } = call;
    const { sid, seconds, at: reportedAt } = ended;
    if (verify) {
      const data = await bounded(() => readCall(sid, signal), timeoutMs);
      const at = progressTime(data?.end_time);
      check(data?.status === 'completed' && data.direction === 'outbound-dial'
        && data.sid === sid && data.account_sid === accountSid && data.parent_call_sid === parentSid
        && typeof data.to === 'string' && dial.destinations.includes(seal('sip-target', data.to))
        && data.duration === String(seconds)
        && at <= reportedAt && reportedAt - at <= 2000 && reportedAt <= guard.current(signal));
      await record('child_end', callKey, { sid, parentSid, seconds, at, reportedAt }, signal);
    }
    const end = await read('child_end', callKey);
    check(end?.sid === sid && end.parentSid === parentSid && end.seconds === seconds && end.reportedAt === reportedAt);
    return end;
  }

  async function parentClosed(signal) {
    const { parentSid, offeredAt } = await original();
    const data = await bounded(() => readCall(parentSid, signal), timeoutMs);
    check(data?.account_sid === accountSid && data.sid === parentSid && data.direction === 'inbound'
      && data.parent_call_sid === null && data.to === receivingLine && data.from === testCaller);
    if (data.status !== 'completed') return false;
    const at = progressTime(data.end_time);
    return at >= offeredAt && at <= guard.current(signal);
  }

  // Status callbacks may arrive after the SIP webhook. Wait only for
  // independent stored evidence, never re-dial or create a second session.
  async function observe(kind, key, signal) {
    const until = performance.now() + Math.min(timeoutMs * 0.65, 2600);
    let delay = 50;
    for (;;) {
      signal.throwIfAborted();
      const value = await read(kind, key);
      if (value) return value;
      const remaining = until - performance.now();
      if (remaining <= 0) return null;
      await pause(Math.min(remaining, delay), undefined, { signal });
      delay = Math.min(delay * 2, 400);
    }
  }

  async function authorizeAccept(callKey, signal, notAfter, command, confirmSession) {
    const keys = [['dial', callKey]];
    if (readRunningSettlement !== undefined) keys.push(['settlement', permit]);
    const [[dial, attempt]] = await Promise.all([batch(keys), confirmSession()]);
    if (readRunningSettlement !== undefined) await verifyReservation(attempt, signal);
    // Sample the answer in the final veto batch, after any slow approval.
    const { at, ended } = await status(callKey, signal, [...terminalEvents, 'answered'], command);
    check(!ended && Number.isSafeInteger(dial?.at) && dial.at <= at);
    const limit = Math.min(dial.at + ringSeconds * 1000, expiresAt);
    check(at < limit);
    // A remote worker must consume the answer within the remaining ring
    // window, even when delivery of the private approval is delayed.
    if (notAfter !== undefined) check(Number.isSafeInteger(notAfter) && at < notAfter && notAfter <= limit);
  }

  async function match(incoming, signal, instance) {
    check(incoming.mediaSecurity === requiredMedia);
    // admitted checks the parent together with the four consent receipts.
    const { parentSid, callKey } = await recordedCall(false);
    const { dial, initiated } = await admitted(callKey, signal, true);
    const hints = Object.fromEntries(incoming.sipHeaders.map(({ name, value }) => [name, value]));
    const ringing = () => guard.current(signal) - dial.at < ringSeconds * 1000;
    check(hints['x-sylvara-link'] === dial.link && hints['call-id']
      && incoming.createdAt >= Math.floor(dial.at / 1000) && ringing());
    const child = initiated ?? await observe('child', callKey, signal);
    const stillOffered = async () => {
      check(same(child, await offeredChild(callKey, signal)) && ringing());
    };
    if (!initiated && child) await stillOffered();
    const available = child && (await Promise.all([live(parentSid, null, signal, stillOffered),
      live(child.sid, parentSid, signal, stillOffered, dial)])).every(Boolean);
    await active(callKey, signal);
    check(ringing());
    // Only a signed, matched, unspent attempt can report a dependency
    // delay. No response after the first reservation invites another try.
    if (!available) {
      check(await read('accept', callKey) === null);
      return null;
    }
    const session = seal('session', incoming.sessionId);
    const sip = seal('sip', hints['call-id']);
    const webhook = seal('webhook', incoming.webhookId);
    const event = seal('event', incoming.eventId);
    const binding = { callKey, session, sip, child: child.sid, release, webhook, event,
      mediaSecurity: incoming.mediaSecurity };
    if (instance !== undefined) binding.worker = seal('live-worker', release, session, instance);
    // The reverse reservation prevents one project session or event from
    // authorizing another visit even after the worker process disappears.
    await journal.claimOffer(binding, signal);
    await active(callKey, signal);
    check(ringing());
    return binding;
  }

  async function screen(call, input, signal) {
    const { callKey, parentSid } = call;
    const binding = await read('accept', callKey);
    check(binding?.release === release && binding.mediaSecurity === requiredMedia
      && input.CallSid === binding.child && input.SipCallId
      && seal('sip', input.SipCallId) === binding.sip);
    const ready = await observe('ready', callKey, signal);
    check(ready?.session === binding.session);
    const unscreened = async () => {
      const keys = ['screen', 'stop', 'control_stop', ...terminalEvents];
      const [sessionOwner, ...vetoes] = await guard.observe(signal,
        [['session', binding.session], ...keys.map(kind => [kind, callKey])]);
      check(sessionOwner === callKey && vetoes.every(value => value === null));
    };
    await unscreened();
    check(await live(parentSid, null, signal, unscreened));
    await admitted(callKey, signal);
    await requireSettlement(signal);
    await active(callKey, signal);
    check(await claim('screen', callKey, { session: binding.session, at: guard.current(signal) }, signal));
    const at = await active(callKey, signal);
    if (parentBudgetSeconds && at + timeoutMs + 1000 > parentDeadline(call)) {
      await stop(callKey, signal);
      return hangup;
    }
    return twilio.bridge;
  }

  async function handle(step, request, signal, receivedAt) {
    const input = twilio.read(step, request);
    if (!input) return refusal(step);
    if (step === 'inbound') return inbound(input, signal, receivedAt);
    const call = await original();
    const { callKey, parentSid } = call;
    check((input.ParentCallSid || input.CallSid) === parentSid);
    if (step === 'notice') return noticeComplete(call, input, signal, receivedAt);
    if (step === 'choice') return choice(call, input, signal, receivedAt);
    if (step === 'leg' || step === 'closed') {
      // An exact replay is harmless. A conflicting scoped and signed
      // observation cannot silently leave the first result releasable.
      try { await progress(call, input, signal); }
      catch { await stop(callKey, signal); }
    } else if (step === 'screen') return screen(call, input, signal);
    else {
      const binding = await read('accept', callKey);
      if (input.DialCallStatus !== 'completed' || input.DialBridged !== 'true'
        || !input.DialSipCallId || seal('sip', input.DialSipCallId) !== binding?.sip
        || input.DialCallSid !== binding.child) await stop(callKey, signal);
      else {
        // Use only the original action ingress to bound any remaining
        // parent leg. A repeated action cannot move that deadline.
        const { session, child } = binding;
        const replyBy = receivedAt + timeoutMs;
        if (!await claim('bridged', callKey, { session, child, receivedAt, replyBy }, signal)) {
          const saved = await read('bridged', callKey);
          if (saved?.session !== session || saved.child !== child || saved.receivedAt > receivedAt
            || (saved.receivedAt === receivedAt && saved.replyBy > replyBy)) await stop(callKey, signal);
        }
      }
    }
    return hangup;
  }

  return Object.freeze({ handle, original, liveOwner, workerOwner, inspectSettlement, admitted, match, authorizeAccept,
    open, active, observation, stop, parentEnd, childEnd, parentClosed });
}

module.exports = { createCarrier };
