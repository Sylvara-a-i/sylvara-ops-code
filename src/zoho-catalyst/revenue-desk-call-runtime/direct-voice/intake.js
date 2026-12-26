'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { setTimeout: pause } = require('node:timers/promises');
const { bounded, launchOperationKey, intakeDigest } = require('../launch-catch-handoff');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { intake } = require('../sales-demo/telnyx-intake');
const { requiredMedia } = require('./openai-protocol');
const { createHandsetWitness } = require('./handset');

// A single in-process Job can hand the *expected* observations to its
// private sender. Neither the scheduler ID nor a serialized row can do so.
// The sender still rereads the original evidence before any notification.
const jobRequests = new WeakMap();

// Admit only the reviewed observation before taking even an in-memory
// copy. Neither provider diagnostics nor a transcript belong to this Job.
function confirmation(row, final, holdUsage) {
  const fields = ['callKey', 'sessionKey', 'admissionKey', 'status', 'revision', 'callbackNumber', 'confirmedAt'];
  if (holdUsage) {
    exact(row, fields);
    check(row.status === 'handset_acknowledged');
    return row;
  }
  fields.push('connectedAtMs', 'closedAtMs');
  if (Object.hasOwn(row, 'finalIntake')) {
    check(same(row.finalIntake, final.facts));
    fields.push('finalIntake');
  }
  exact(row, fields);
  check(row.status === 'final_confirmed');
  return row;
}

// Carrier delivery, Live closure and independent callback confirmation can
// arrive in any order. Reconstruct from the original append-only observations
// so another worker never needs a transcript or an in-memory "latest call".
function createIntake({ visit, journal, guard, carrier, effects, keySecret, readConfirmation: reader, timeoutMs }) {
  const { plan, release, maxCallSeconds } = visit;
  const { read, batch, record, claim, seal } = journal;
  const inspections = new WeakMap();
  const { route } = plan;
  const operationKey = launchOperationKey(keySecret, route.binding, route.journeyId);
  check(typeof reader === 'function');
  const handset = visit.review.handset
    ? createHandsetWitness({ visit, journal, keySecret, carrier, readObservation: reader }) : null;
  const readConfirmation = handset ? handset.read : reader;
  const holdUsage = handset?.holdUsage === true;

  async function owner(binding, requireScreen = false) {
    const { session, callKey, webhook, event } = binding;
    const keys = [
      ['session', session], ['accept', callKey], ['webhook', webhook], ['event', event],
    ];
    if (requireScreen) keys.push(['screen', callKey]);
    const [key, accepted, delivered, created, screen] = await batch(keys);
    check(binding.release === release && binding.mediaSecurity === requiredMedia
      && key === callKey && same(accepted, binding)
      && delivered === session && created === session
      && (!requireScreen || screen?.session === session));
  }

  function sessionHandlers(binding, contain, command) {
    const { callKey, session } = binding;
    let acceptedHere = false;
    async function authorize({ action, sessionId, signal, notAfter }) {
      check(seal('session', sessionId) === session);
      if (action === 'hangup') {
        // Only the worker that won and re-read the durable accept reservation
        // can hold this live capability. Do not strand SIP during an outage.
        check(acceptedHere);
        acceptedHere = false;
        void contain();
        return true;
      }
      const requireScreen = action === 'tool' || action === 'reply';
      if (action === 'accept') {
        await carrier.authorizeAccept(callKey, signal, notAfter, command, () => owner(binding));
        acceptedHere = true;
        return true;
      }
      await owner(binding, requireScreen);
      if (action === 'terminal') return true;
      if (action === 'start') {
        await carrier.active(callKey, signal);
        check(await claim('ready', callKey, { session, at: guard.current(signal) }, signal));
      } else if (requireScreen) {
        // A normal hangup can overtake the final sideband frame. Only
        // its evidence can still be observed. Never reply to an ended call.
        const { ended } = await carrier.observation(callKey, signal);
        return ended && action === 'reply' ? 'ended' : true;
      } else check(action === 'attach');
      await carrier.active(callKey, signal, action === 'attach' ? command : undefined);
      return true;
    }

    async function onTool({ eventId, callId, name, args, signal }) {
      if (name === 'withdraw_consent') {
        await carrier.stop(callKey, signal);
        return true;
      }
      const { revision, terminal } = args;
      check(name === 'submit_intake' && revision <= 32);
      const keys = [['final', callKey]];
      if (revision > 1) keys.push(['revision/' + (revision - 1), callKey]);
      if (handset && terminal) keys.push(['handset', callKey]);
      const [final, previous, mark] = await batch(keys);
      check(final === null);
      if (revision > 1) check(previous?.session === session && previous.terminal === false);
      // Never persist an unconfirmed or superseded callback in a draft.
      // The final tool must submit all fields again and is checked separately.
      const event = seal('tool', session, eventId, callId);
      const facts = terminal ? intake(plan, args) : null;
      const { at, ended } = await carrier.observation(callKey, signal);
      check(terminal || !ended);
      // A private handset run cannot release an unacknowledged draft or
      // treat a late tool as evidence of what the participant confirmed.
      const confirmation = handset ? handset.submission(args, previous, session) : {};
      if (handset && terminal) {
        confirmation.handset = handset.marked(mark, session, previous);
        check(!ended && mark.confirmedAt < at);
      }
      check(await claim('tool', event, callKey, signal));
      check(await claim('revision/' + revision, callKey, { session, terminal, event, ...confirmation }, signal));
      if (terminal) {
        // Both reservations remain spent if a Stop or loss of permission
        // occurred during their writes. Recheck before storing contact data.
        const current = visit.mode === 'qualification'
          ? await carrier.observation(callKey, signal, command && { ...command, attached: true })
          : { at, ended };
        check(current.at >= at && current.at - at < timeoutMs && (!handset || !current.ended));
        // A handset receipt must precede both observations. Use the later
        // one for its end window. Other calls still need independent proof
        // of confirmation by the original tool observation.
        check(await claim('final', callKey, { session, revision, event,
          at: handset ? current.at : at, ended: ended || current.ended, facts }, signal));
      }
      await carrier.open(callKey, signal);
      return true;
    }

    async function onTerminal({ eventId, reason, usageSeconds, verified, backendTokens, backendCost, signal }) {
      // Keep diagnostic terms out of the request identity and the office view.
      await record('terminal', callKey, { session, event: seal('terminal', session, eventId),
        reason, supplierSeconds: usageSeconds, verified, backendTokens, ...(backendCost && { backendCost }) }, signal);
      return true;
    }

    async function onHandset({ eventId, signal }) {
      check(handset && command);
      await handset.acknowledge(command, eventId, signal);
      return true;
    }

    return Object.freeze({ authorize, onTool, onTerminal, ...(handset && { onHandset }) });
  }

  function requestRecord(target, final, terminal, ended, hangup, usage, confirmedAt) {
    const report = JSON.stringify({ ...final.facts, callbackConfirmed: true, confirmedAt });
    const evidenceKey = seal('request', release, target, final.event, terminal.event,
      final.revision, ended, hangup, usage, report);
    const { issue, serviceAddress, callbackNumber } = final.facts;
    const payloadDigest = intakeDigest(keySecret, { issue, serviceAddress, callbackNumber }, evidenceKey);
    return Object.freeze({ operationKey, callKey: target.callKey, evidenceKey, payloadDigest, report,
      hangupAt: holdUsage ? hangup.at : Math.max(hangup.at, usage.closedAtMs) });
  }

  async function verifyRequest(row) {
    check(row.operationKey === operationKey);
    journal.requireRecords();
    await effects.verify('request', operationKey, row.payloadDigest, row.report);
    journal.requireRecords();
  }

  // Private retirement only. Reconstruct the original sealed request from
  // existing observations without re-opening a stopped visit or exposing
  // any of its contents. A reservation alone cannot prove persistence.
  async function confirmClosed(opensAt, signal, requireCurrent) {
    requireCurrent();
    const call = await carrier.original();
    const { callKey } = call;
    // A caller veto is distinct from an operator retiring a finished call.
    // Do not load either copy of the intake to discover it was withdrawn.
    check(await read('stop', callKey) === null);
    requireCurrent();
    const [binding, screen, end, receipt, bridged, terminal, final, dial, intent] = await batch([
      ...['accept', 'screen', 'ended', 'hangup', 'bridged', 'terminal', 'final', 'dial'].map(key => [key, callKey]),
      ['request', operationKey],
    ]);
    await owner(binding);
    const { session, child } = binding;
    const hangup = await carrier.parentEnd(call, receipt, signal, false);
    check(binding.callKey === callKey && screen?.session === session && end?.sid === child
      && terminal?.session === session && terminal.verified === true && terminal.reason === 'remote_hangup'
      && final?.session === session && dial?.admission.callKey === callKey && Number.isSafeInteger(intent?.confirmedAt));
    const childEnd = await carrier.childEnd(call, end, dial, signal, false);
    if (holdUsage) check(intent.usage.status === 'held' && intent.usage.billable === false);
    const retiredAt = holdUsage ? Math.max(hangup.at, childEnd.at)
      : Math.max(hangup.at, childEnd.at, intent.usage.closedAtMs);
    check(retiredAt + 1000 <= opensAt);
    if (bridged === null) check(hangup.at <= childEnd.at);
    else check(bridged.session === session && bridged.child === child);
    const target = { callKey, sessionKey: session, admissionKey: dial.admission.admissionKey };
    const row = requestRecord(target, final, terminal, childEnd, hangup, intent.usage, intent.confirmedAt);
    check(row.evidenceKey === intent.evidenceKey);
    check(await read('stop', callKey) === null);
    requireCurrent();
    await verifyRequest(row);
    // A signed contradiction may arrive while the request is being
    // verified, even after administrative Stop. Older ambiguous stops hold.
    check(await read('stop', callKey) === null);
    requireCurrent();
  }

  async function evidence(signal, verify, expectedConfirmation) {
    guard.current(signal);
    const call = await carrier.original();
    const { callKey, parentSid, offeredAt } = call;
    const keys = ['accept', 'ready', 'screen', 'answered', 'ended', 'hangup', 'bridged', 'final', 'terminal',
      'child', 'parent', 'notice', 'keypad', 'consent', 'dial'];
    // The admission check includes fresh approval and both Stop receipts.
    // Starting the final intake read in parallel could expose it after revocation.
    const { dial, notice, keypad, decision } = await carrier.admitted(callKey, signal);
    const events = await batch(keys.map(kind => [kind, callKey]));
    const { admission, at: dialAt } = dial;
    const [binding, ready, screen, answered, ended, receipt, bridged, final, terminal, initiated] = events;
    check(binding && binding.callKey === callKey && same(events.slice(10), [guard.permit, notice, keypad, decision, dial])
      && offeredAt <= notice.at && admission.provider === 'twilio'
      && admission.admissionKey === seal('admission', release, callKey, admission.carrierLegRef, admission.consentReceiptRef));
    await owner(binding);
    const { session, child } = binding;
    const hangup = await carrier.parentEnd(call, receipt, signal, verify);
    check([ready, screen, final, terminal].every(row => row?.session === session)
      && initiated?.sid === child && initiated.sequence === 0 && initiated.at <= answered?.at
      && initiated.at >= Math.floor(dialAt / 1000) * 1000
      && answered?.sid === child && answered.sequence === 1 && ended?.sid === child && hangup?.sid === parentSid
      && (bridged === null || (bridged.session === session && bridged.child === child))
      && terminal.verified === true && terminal.reason === 'remote_hangup'
      && dialAt <= ready.at && ready.at <= screen.at && screen.at <= final.at
      && answered.at >= Math.floor(dialAt / 1000) * 1000 && answered.at <= screen.at
      && ended.seconds <= hangup.seconds + 1 && terminal.supplierSeconds > 0
      && terminal.supplierSeconds <= maxCallSeconds + 1
      && Math.abs(terminal.supplierSeconds - ended.seconds) <= 2
      && hangup.seconds * 1000 <= hangup.at - offeredAt + 2000);
    const childEnd = await carrier.childEnd(call, ended, dial, signal, verify);
    const sipEnd = childEnd.at;
    check(answered.at < sipEnd && Math.abs(sipEnd - answered.at - ended.seconds * 1000) <= 2000
      && sipEnd - hangup.at <= 2000 && (bridged !== null || hangup.at <= sipEnd));
    await carrier.open(callKey, signal);
    // Both remote commands must still belong to the exact worker. For a
    // co-located call, all three split-only records must remain absent.
    const [revision, tool, priorOwner, acceptedBy, attachedBy] = await batch([
      ['revision/' + final.revision, callKey], ['tool', final.event],
      ['live_worker', callKey], ['live_accept', callKey], ['live_attached', callKey],
    ]);
    const worker = carrier.workerOwner(binding, priorOwner);
    check(revision?.terminal === true && revision.session === session && revision.event === final.event
      && tool === callKey && acceptedBy === worker && attachedBy === worker);

    // A model's boolean cannot certify the final spoken digits. The private
    // reader must independently bind the correction. Only the preapproved
    // fictional handset check can hold usage apart from the test request.
    const target = Object.freeze({ callKey, sessionKey: session, admissionKey: admission.admissionKey });
    const confirmations = await bounded(() => readConfirmation(target, signal), timeoutMs);
    const now = await carrier.open(callKey, signal);
    check(Array.isArray(confirmations) && confirmations.length === 1);
    const observed = confirmation(confirmations[0], final, holdUsage);
    if (expectedConfirmation !== undefined) check(same(observed, expectedConfirmation));
    const { connectedAtMs, closedAtMs, confirmedAt, callbackNumber } = observed;
    check(observed.callKey === callKey
      && observed.sessionKey === session && observed.admissionKey === target.admissionKey
      && observed.revision === final.revision && callbackNumber === final.facts.callbackNumber
      && Number.isSafeInteger(confirmedAt) && confirmedAt <= final.at);
    let timing;
    if (holdUsage) {
      // Keep the whole ambiguous carrier end second out of the acceptance
      // window. Without a media witness a late final can never be released.
      const earliestEnd = Math.min(sipEnd, hangup.at);
      check(!final.ended && screen.at < confirmedAt && confirmedAt < final.at && final.at < earliestEnd
        && Math.max(sipEnd, hangup.at) <= now && earliestEnd + 1000 - screen.at <= maxCallSeconds * 1000);
      timing = { status: 'held', billable: false };
    } else {
      // Either carrier leg can end first. Its whole-second timestamp allows
      // confirmation within that second, never in the next one.
      const disconnectedBy = Math.min(closedAtMs, sipEnd + 1000, hangup.at + 1000);
      check([connectedAtMs, closedAtMs].every(Number.isSafeInteger)
        && connectedAtMs >= screen.at && connectedAtMs <= confirmedAt
        && confirmedAt < disconnectedBy && closedAtMs <= now
        && final.at <= disconnectedBy + timeoutMs && closedAtMs - connectedAtMs <= maxCallSeconds * 1000
        && Math.abs(sipEnd - closedAtMs) < 2000 && closedAtMs - hangup.at < 2000
        && closedAtMs - connectedAtMs <= terminal.supplierSeconds * 1000 + 1000);
      // A late tool needs an independently timed witness of every final fact.
      if (final.ended || final.at >= disconnectedBy) check(Object.hasOwn(observed, 'finalIntake'));
      timing = { connectedAtMs, closedAtMs, durationMs: closedAtMs - connectedAtMs };
    }
    // After a successful Dial the parent can wait for our Hangup response.
    // Account for that bounded tail only with a timely, signed action. It
    // can extend neither the spoken confirmation window nor media usage.
    // A later worker's request timeout has no bearing on that first action.
    if (hangup.at - sipEnd > 2000 || (!holdUsage && hangup.at - closedAtMs >= 2000)) {
      check(Number.isSafeInteger(bridged?.receivedAt) && Number.isSafeInteger(bridged.replyBy)
        && bridged.receivedAt >= sipEnd && bridged.receivedAt - sipEnd < 2000
        && hangup.at <= bridged.replyBy);
    }
    const usage = Object.freeze({ ...timing, supplierSeconds: terminal.supplierSeconds,
      carrierSeconds: hangup.seconds, sipSeconds: ended.seconds, backendTokens: terminal.backendTokens });
    const row = requestRecord(target, final, terminal, childEnd, hangup, usage, confirmedAt);
    const intent = { evidenceKey: row.evidenceKey, usage, confirmedAt };
    const owners = [
      ['visit', guard.permit, call], ['session', session, callKey], ['webhook', binding.webhook, session],
      ['event', binding.event, session], ['revision/' + final.revision, callKey, revision],
      ['tool', final.event, callKey], ['parent_end', callKey, hangup],
      ['child_end', callKey, childEnd],
      ['live_worker', callKey, priorOwner], ['live_accept', callKey, acceptedBy],
      ['live_attached', callKey, attachedBy],
      ['request', operationKey, intent],
    ];
    inspections.set(row, { target, admission, confirmation: structuredClone(observed), keys, events, owners });
    return { row, usage, intent };
  }

  // Both directions of each reservation matter. A surviving forward row
  // cannot authorize an effect after the original owner's evidence is lost.
  async function checkSource(row, signal) {
    const inspection = inspections.get(row);
    const { target, confirmation, keys, owners, admission } = inspection;
    const [observed, current, reservations] = await Promise.all([
      bounded(() => readConfirmation(target, signal), timeoutMs),
      batch(keys.map(kind => [kind, row.callKey])),
      batch(owners.map(([kind, key]) => [kind, key])),
      effects.verify('admission', route.visitKey, admission.admissionKey, null, admission),
    ]);
    // The two independent end times have already passed the caller-first
    // rule without a Dial action. A signed, matching success may arrive
    // during those reads. Pin it for subsequent checks and require every
    // other observation to remain identical. A denial still records Stop.
    const { events } = inspection;
    const index = keys.indexOf('bridged');
    let expected = events;
    if (events[index] === null && current[index] !== null) {
      const { session, child } = events[keys.indexOf('accept')];
      const bridge = current[index];
      exact(bridge, ['session', 'child', 'receivedAt', 'replyBy']);
      check(bridge.session === session && bridge.child === child
        && Number.isSafeInteger(bridge.receivedAt) && Number.isSafeInteger(bridge.replyBy)
        && bridge.replyBy > bridge.receivedAt);
      expected = events.with(index, bridge);
    }
    check(same(observed, [confirmation]) && same(current, expected)
      && same(reservations, owners.map(([, , value]) => value)));
    inspection.events = expected;
  }

  async function stored(signal, insert = false, expectedConfirmation, job) {
    const { row, usage, intent } = await evidence(signal, insert, expectedConfirmation);
    const { callKey, payloadDigest, report } = row;
    let created = false;
    if (insert && await claim('request', operationKey, intent, signal)) {
      // The reservation may finish after the owner withdraws permission.
      if (visit.mode === 'qualification') await carrier.open(callKey, signal);
      await checkSource(row, signal);
      // Independent reads can outlive the running Job that requested them.
      // Loss of that Job leaves its reservation spent for reconciliation.
      if (job) await job.running();
      await carrier.open(row.callKey, signal);
      job?.verify();
      journal.requireRecords();
      created = await effects.commit('request', operationKey, payloadDigest, report, null, false, signal);
    }
    // A crash between reservation and insertion is a hold for reconciliation.
    // No recovering worker is entitled to repeat the original insert.
    check(same(await read('request', operationKey), intent));
    if (visit.mode === 'qualification') await carrier.open(callKey, signal);
    await verifyRequest(row);
    await carrier.open(callKey, signal);
    if (insert && job && visit.mode !== 'qualification') {
      check(!jobRequests.has(job));
      jobRequests.set(job, { effects, release, row, inspection: inspections.get(row) });
    }
    return { row, created, usage };
  }

  function takeJobRequest(job) {
    const saved = jobRequests.get(job);
    jobRequests.delete(job);
    check(saved && saved.effects === effects && saved.release === release
      && saved.row.operationKey === operationKey);
    inspections.set(saved.row, saved.inspection);
    return saved.row;
  }

  async function confirmCurrent(original, row, signal) {
    // Recheck the independent proof and live grant on every boundary.
    // Batch the immutable observations from this invocation. Reconstructing
    // the whole call serially per Mail step can consume the send deadline.
    check(inspections.has(row) && original === plan);
    // The tablet can ask for this comparison again after the first view.
    // A previously inspected request carries no continuing read permission.
    if (visit.mode === 'qualification') await carrier.open(row.callKey, signal);
    await Promise.all([checkSource(row, signal), verifyRequest(row)]);
    // A slow request verification can outlive Stop on another instance.
    await carrier.open(row.callKey, signal);
    return true;
  }

  async function waiting(signal) {
    // A saved intent always requires full reconstruction, even after a
    // partial restore lost the visit's call. Never suggest a fresh attempt.
    const [intent] = await guard.observe(signal, [['request', operationKey]]);
    if (intent !== null) return null;
    const call = await carrier.original(true);
    if (!call) return { request: null };
    // Settlement can start while the parent lookup is in flight.
    const [request, end, stopped, consent, hangup, ended, bridged, terminal, binding, child] = await batch([
      ['request', operationKey], ...['parent_end', 'stop', 'consent', 'hangup', 'ended', 'bridged', 'terminal',
        'accept', 'child'].map(key => [key, call.callKey])]);
    // A declined or invalid decision ends this attempt. An operator can
    // distinguish it from a missing request only on the original active
    // visit, with positive refusal evidence and no later engagement.
    if (stopped === true && ['declined', 'invalid'].includes(consent?.disposition)) {
      check(!request && consent.notice === route.noticeVersion && consent.at >= call.offeredAt
        && consent.at <= guard.current(signal));
      const subsequent = await batch(['dial', 'accept', 'screen', 'final', 'control_stop'].map(key => [key, call.callKey]));
      check(subsequent.every(row => row === null));
      await guard.verify(signal);
      return { request: null, callDisposition: consent.disposition };
    }
    const now = await carrier.open(call.callKey, signal);
    if (request) return null;
    // Any signed end marker is reason to review this visit. Only the
    // independently matched parent end supplies a clock. Do not consult
    // the final intake or confirmation reader while waiting for a request.
    if (hangup) check(hangup.sid === call.parentSid);
    if (end) check(hangup && end.sid === call.parentSid && end.seconds === hangup.seconds
      && Number.isSafeInteger(end.at) && end.at >= call.offeredAt && end.at <= now);
    if (binding) check(binding.callKey === call.callKey && binding.release === release);
    if (ended) check((!binding || ended.sid === binding.child) && (!child || ended.sid === child.sid));
    if (bridged) check(binding && bridged.session === binding.session && bridged.child === binding.child);
    if (terminal) check(binding && terminal.session === binding.session);
    const signals = [hangup, ended || bridged, terminal].filter(Boolean).length;
    // A signed parent has reached this visit. It proves neither an active
    // conversation nor a verified route. Suppress any suggestion to redial.
    if (!signals && !end) {
      const started = { request: null, callStarted: true };
      if (!handset || !visit.review.conversation) return started;
      // The signed screen alone can precede the host's observation. Only
      // this original worker may invite the test participant to speak.
      const [echo, screen, attached, first] = await batch(
        ['speech_ready', 'screen', 'live_attached', 'revision/1'].map(kind => [kind, call.callKey]));
      if (first) return started;
      if (!echo) return { ...started, phonePrompt: 'wait' };
      check(binding && binding.worker && attached === binding.worker && echo.owner === attached
        && screen?.session === binding.session && echo.session === binding.session
        && Number.isSafeInteger(echo.at) && echo.at >= screen.at && echo.at <= guard.current(signal));
      return { ...started, phonePrompt: 'ready' };
    }
    let pendingEnd;
    if (signals > 1 || (terminal && !terminal.verified)) pendingEnd = 'outcome_review';
    else if (signals && !end) pendingEnd = 'end_reported';
    return { request: null, ...(end && { pendingHangupAt: end.at }), ...(pendingEnd && { pendingEnd }) };
  }

  // A trusted worker may start one reconciliation when either side closes.
  // Poll only missing evidence on that exact call. Contradictions, Stop, read
  // errors and timeouts end the attempt. No writes or Mail calls in the loop.
  async function awaitClosure(signal) {
    const { callKey, parentSid } = await carrier.original();
    const [binding, dial] = await batch([['accept', callKey], ['dial', callKey]]);
    await owner(binding);
    const target = Object.freeze({ callKey, sessionKey: binding.session, admissionKey: dial.admission.admissionKey });
    const waits = [0, 150, 350, 750, 1500];
    for (let attempt = 0; attempt < waits.length + 10; ++attempt) {
      const delay = waits[attempt] ?? 500;
      if (delay) await pause(delay, undefined, { signal });
      const at = await carrier.open(callKey, signal);
      const [ended, parent, bridged, terminal, final, answered] = await batch(
        ['ended', 'hangup', 'bridged', 'terminal', 'final', 'answered'].map(key => [key, callKey]));
      check(ended || parent || bridged || terminal);
      if (terminal) check(terminal.session === binding.session && terminal.verified === true);
      if (answered) check(answered.sid === binding.child && answered.sequence === 1);
      if (!ended || !parent || !terminal || !final || !answered) {
        if (attempt + 1 < waits.length) continue;
        if (!terminal || final?.session !== binding.session || !answered
          || bridged?.session !== binding.session || bridged.child !== binding.child) break;
        // A completed parent can outrun the signed child callback. Only
        // a budgeted phone check may use the existing read-only tail for
        // this one missing event. No new waiting period or inferred end.
        if (parent && !ended && parent.sid === parentSid && visit.mode === 'qualification'
          && visit.review.parentBudgetSeconds) continue;
        // A still-open parent remains limited to the original Dial reply.
        if (parent || ended?.sid !== binding.child || !(at < bridged.replyBy)) break;
        continue;
      }
      const rows = await bounded(() => readConfirmation(target, signal), timeoutMs);
      check(Array.isArray(rows) && rows.length <= 1);
      if (rows.length === 1) {
        const expected = structuredClone(confirmation(rows[0], final, holdUsage));
        await carrier.open(callKey, signal);
        return expected;
      }
      if (attempt + 1 >= waits.length) break;
    }
    return null;
  }

  return Object.freeze({ sessionHandlers, stored, waiting, confirmCurrent, awaitClosure, confirmClosed, takeJobRequest });
}

module.exports = { createIntake };
