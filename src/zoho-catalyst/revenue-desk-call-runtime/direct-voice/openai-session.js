'use strict';

const { createHash } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { check } = require('../sales-demo/ledger');
const { verifyIncoming, consumeIncoming, configuration, matchesSession, matchesBackend,
  parseFrame, toolArguments, responseTokens, verifyBackendTokens, token,
  sidebandEventLimit } = require('./openai-protocol');

const { createCapture } = require('./conversation-capture');

const audio = new Set(['session.input_audio.append', 'session.output_audio.delta']);
const captions = new Set(['session.input_transcript.delta', 'session.output_transcript.delta']);
const closeReasons = new Set(['remote_hangup', 'close_requested', 'expired', 'content', 'connection_lost']);

// Count an accepted response once. Keep each optional total only when
// every response in the session supplied that category.
function addResponse(previous, usage) {
  const next = responseTokens(usage);
  if (previous) {
    for (const name of Object.keys(next)) {
      if (Object.hasOwn(previous, name)) next[name] += previous[name];
      else delete next[name];
    }
    verifyBackendTokens(next);
  }
  return Object.freeze(next);
}

function usageSeconds(usage, previous) {
  const seconds = usage?.seconds;
  if (!Number.isSafeInteger(seconds) || seconds < previous || seconds < 0
    || (Object.hasOwn(usage, 'active_seconds') && usage.active_seconds !== seconds)
    || (Object.hasOwn(usage, 'paused_seconds') && usage.paused_seconds !== 0)) return null;
  return seconds;
}

/**
 * One authenticated inbound SIP session. Before accepting, the host must
 * independently match, uniquely claim and read back the original consented
 * call and its private policy. It owns all durable deduplication across workers.
 * No listener, account, credentials, retries or default transport.
 */
function createOpenAISession({ incoming, policy, authorize, transport, onTool, onTerminal,
  onConversation, canCapture, onHandset, timeoutMs = 2500 }) {
  check([authorize, transport?.request, transport?.attach, onTool, onTerminal].every(fn => typeof fn === 'function')
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const sessionId = consumeIncoming(incoming);
  const approved = Object.freeze({ ...policy });
  const capture = approved.captureTranscript === true ? createCapture() : null;
  if (capture) check(typeof onConversation === 'function' && typeof canCapture === 'function');
  const committed = capture ? Promise.withResolvers() : null;
  const handset = approved.handsetCheck === true;
  if (handset) check(typeof onHandset === 'function');
  let awaitingKey = false;
  const path = '/v1/live/sessions/' + sessionId + '/';
  const lifetime = new AbortController();
  const intake = new AbortController();
  const events = new Map();
  const calls = new Set();
  const responses = new Map();
  const closingUsage = new Map();
  const delegations = new Set();
  const seenResponses = new Set();
  let backend;
  let responseCount = 0, peakOutputTokens = null, termsMatch = true;
  let session;
  let phase = 'new';
  let socket;
  let timer;
  let accepting = false;
  let ended = false;
  let finalQueued = false;
  let seconds = 0;
  let chain = Promise.resolve();

  // Stop invalidates outstanding permission reads as well as in-flight tools.
  // The original binding can still permit a single containment action.
  async function guarded(action, operation, extra = []) {
    const containment = action === 'hangup' || (phase === 'hold' && action === 'terminal');
    const signal = containment ? AbortSignal.timeout(timeoutMs)
      : AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs), ...extra]);
    const deadline = performance.now() + timeoutMs;
    return bounded(async () => {
      signal.throwIfAborted();
      const permission = await authorize({ sessionId, action, signal });
      check(!signal.aborted && performance.now() < deadline);
      if (action === 'reply' && (permission === 'ended' || (permission === true && finalQueued))) return 'ended';
      check(permission === true);
      const result = await operation(signal);
      check(!signal.aborted && performance.now() < deadline);
      return result;
    }, timeoutMs);
  }

  function post(action, body, extra) {
    return guarded(action, async signal => {
      if (action === 'accept') accepting = true;
      const result = await transport.request({ method: 'POST', path: path + action, body, signal });
      check(result?.status === 200 && (result.body == null || result.body === ''));
    }, extra);
  }

  function closeSocket() {
    clearTimeout(timer);
    closingUsage.clear();
    const previous = socket;
    socket = undefined;
    try { previous?.close(); } catch { /* Closing WSS alone never proves SIP hangup. */ }
  }

  async function halt(drain) {
    capture?.discard();
    if (phase === 'closed' || phase === 'rejected') return phase;
    if (phase === 'hold') {
      if (ended) closeSocket();
      return 'hold';
    }
    const waitForUsage = drain && phase === 'ready' && !ended;
    phase = 'hold';
    // A response already generating can finish after Stop. Drop every tool
    // and its arguments. Only the known delegation and response IDs survive.
    if (waitForUsage) {
      for (const [delegation, pending] of responses) {
        if (pending.started && !pending.accounted) closingUsage.set(delegation, { id: pending.id });
      }
    }
    responses.clear();
    lifetime.abort();
    if (waitForUsage) {
      // Never extend the original drain window to collect a missing subtotal.
      timer = setTimeout(closeSocket, timeoutMs);
      timer.unref();
    } else closeSocket();
    if (accepting && !ended) {
      try { await post('hangup'); } catch { /* Reconcile both legs without a second command. */ }
    }
    return 'hold';
  }

  function stop() {
    if (capture) intake.abort();
    return halt(true);
  }

  // The socket can close immediately after the terminal event, before its
  // asynchronous owner read finishes. Preserve receive order in that case.
  function disconnect() {
    if (finalQueued) return chain;
    if (phase === 'hold') closeSocket();
    return halt(false);
  }

  function enqueue(operation) {
    chain = chain.then(operation).catch(() => halt(false));
    return chain;
  }

  function decide(action, ingress) {
    if (phase !== 'new') return Promise.resolve('hold');
    phase = 'deciding';
    return enqueue(async () => {
      if (action === 'reject') {
        await post('reject', { status_code: 486 });
        phase = 'rejected';
        return phase;
      }
      check(incoming.sipHeaders.length === 2);
      session = configuration(approved);
      // Request cancellation only governs startup. A successful HTTP
      // response ends the request while the accepted socket stays live.
      const startup = ingress ? [ingress] : [];
      await post('accept', { session: structuredClone(session) }, startup);
      // The replay window is finite. A late sideband cannot infer setup
      // from a tool event, a successful HTTP status or the final snapshot.
      phase = 'attaching';
      timer = setTimeout(stop, 3000);
      timer.unref();
      await guarded('attach', async signal => {
        const connection = await transport.attach({ path: path + 'attach', receive, disconnect, signal });
        if (signal.aborted) connection?.close();
        check(!signal.aborted && typeof connection?.send === 'function' && typeof connection.close === 'function');
        socket = connection;
      }, startup);
      phase = 'attached';
      return phase;
    });
  }

  function reply(frame) {
    return guarded('reply', async () => check(await socket.send(JSON.stringify(frame)) !== false), [intake.signal]);
  }

  // Live announces delegated work before its nested response starts. Count
  // that gap as pending for the handset and close, but permit no tools yet.
  function announce(work) {
    const delegation = token(work.id);
    check(work.target === 'responses' && (work.type === undefined || work.type === 'delegation')
      && !delegations.has(delegation) && responses.size < 16);
    const id = work.response_id;
    if (id !== undefined) {
      check(!seenResponses.has(token(id)));
      seenResponses.add(id);
    }
    delegations.add(delegation);
    responses.set(delegation, { id, started: false });
    return 'pending';
  }

  // Only called after correlating a response with its pending delegation.
  // Aggregate usage cannot prove that every individual output fit the limit.
  function countResponse(result, pending) {
    check(!pending.accounted);
    pending.accounted = true;
    backend = addResponse(backend, result.usage);
    if (!approved.backendServiceTier) return;
    responseCount++;
    peakOutputTokens = Math.max(peakOutputTokens ?? 0, result.usage.output_tokens);
    termsMatch &&= matchesBackend(result, session.delegation.responses)
      && peakOutputTokens <= approved.backendMaxOutputTokens;
  }

  // This path has no tool, writer, reply or continuation. Even a matching
  // completion remains an observed subtotal on a held, unverified session.
  function closingCompletion(frame) {
    const id = closingUsage.get(frame.delegation_id)?.id;
    return !ended && id !== undefined && frame.type === 'response.event'
      && frame.event?.type === 'response.completed' && frame.event.response?.id === id
      && frame.event.response.status === 'completed';
  }

  async function respond(frame) {
    const { event, event_id: eventId } = frame;
    // An interrupted backend can report useful costs even with no usable
    // output. Keep only correlated subtotals and drain the final voice usage.
    if (['response.incomplete', 'response.failed', 'response.cancelled'].includes(event.type)) {
      const pending = responses.get(frame.delegation_id);
      const result = event.response;
      if (pending?.started && result?.id === pending.id && result.status === event.type.slice('response.'.length)) {
        try { countResponse(result, pending); } catch { /* Missing usage stays unknown. */ }
      }
      return stop();
    }
    if (event.type === 'error') return stop();
    const delegation = token(frame.delegation_id);
    const pending = responses.get(delegation);
    if (event.type === 'response.created') {
      const id = token(event.response.id);
      // A continuation can start another response on the same delegation.
      // Only the original reservation may consume a preannounced ID.
      check(!pending?.started && (pending || responses.size < 16));
      check(pending?.id === undefined ? !seenResponses.has(id) : pending.id === id);
      delegations.add(delegation);
      seenResponses.add(id);
      responses.set(delegation, { id, started: true });
      if (approved.backendServiceTier) {
        termsMatch &&= matchesBackend(event.response, session.delegation.responses, 'created');
      }
      return 'pending';
    }
    check(pending?.started);
    if (event.type === 'response.completed') {
      const result = event.response;
      if (result?.id !== pending.id || result.status !== 'completed') return stop();
      try { countResponse(result, pending); } catch { return stop(); }
      if (pending.partial || (pending.tool && finalQueued)) return stop();
      if (pending.tool && await commit(pending, pending.tool) !== 'received') return 'hold';
      // A continuation must finish independently of the original response.
      if (pending.continuation) responses.set(delegation, { started: false });
      else responses.delete(delegation);
      return 'completed';
    }
    if (event.type !== 'response.output_item.done') return 'ignored';
    const { item } = event;
    if (['message', 'reasoning'].includes(item.type)) return 'ignored';
    check(item.type === 'function_call');
    const withdraw = item.name === 'withdraw_consent';
    if (!withdraw && (pending.tool || pending.partial)) return stop();
    if (item.status === 'incomplete' && item.name === 'submit_intake') {
      pending.partial = true;
      return 'pending';
    }
    const callId = token(item.call_id);
    const args = toolArguments(item);
    check(!calls.has(callId));
    calls.add(callId);
    // Item completion only supplies the bounded arguments. Never wait on a
    // future frame inside the ordered queue. Withdrawal still acts immediately.
    const tool = { eventId, callId, name: item.name, args };
    if (withdraw) return commit(pending, tool);
    pending.tool = tool;
    return 'received';
  }

  async function commit(pending, { eventId, callId, name, args }) {
    const withdraw = name === 'withdraw_consent';
    try {
      check(await guarded('tool', signal => {
        // A terminal frame can arrive while the permission read is in flight.
        check(withdraw || !finalQueued);
        return onTool({ sessionId, eventId, callId, name, args, signal });
      }, withdraw ? [] : [intake.signal]) === true);
      if (withdraw) return stop();
      // Acknowledgment concerns only the input. It cannot promise delivery.
      const delivery = await reply({ type: 'response.item.create', item: {
        type: 'function_call_output', call_id: callId, output: '{"status":"received"}',
      } });
      if (delivery !== 'ended') {
        pending.continuation = await reply({ type: 'response.create' }) !== 'ended';
        if (pending.continuation && handset && args.revision === 2 && !args.terminal) awaitingKey = true;
      }
      return 'received';
    } catch {
      // Keep the queued withdrawal observable even when it canceled intake.
      if (!withdraw && intake.signal.aborted) return 'hold';
      return stop();
    }
  }

  async function terminal(frame) {
    check(frame.session?.id === sessionId);
    ended = true;
    closingUsage.clear();
    const reason = closeReasons.has(frame.reason) ? frame.reason : 'unknown';
    const final = usageSeconds(frame.usage, seconds);
    // Whole supplier seconds are not customer conversation duration or a
    // substitute for the independently observed carrier end.
    const verified = phase === 'ready' && reason === 'remote_hangup' && final > 0
      && matchesSession(frame.session, sessionId, session, 'close') && !responses.size;
    responses.clear();
    // Unverified closes, Stop and withdrawal never release text. Drop raw
    // fragments before the first remote write, even on a lost acknowledgment.
    const review = verified && capture && !intake.signal.aborted ? capture.finish(final) : null;
    capture?.discard();
    const saved = await guarded('terminal', signal => onTerminal({
      sessionId, eventId: frame.event_id, reason, usageSeconds: final, verified,
      ...(approved.backendServiceTier && { backendCost: Object.freeze({
        responseCount, peakOutputTokens,
        status: verified && responseCount > 0 && termsMatch
          && matchesBackend(frame.session.delegation.responses, session.delegation.responses) ? 'matched' : 'held',
      }) }),
      // On hold, retain any observed subtotal. No observation is unknown.
      backendTokens: backend ?? (verified ? Object.freeze({ inputTokens: 0, outputTokens: 0 }) : null), signal,
    }));
    check(saved === true && verified);
    phase = 'closed';
    closeSocket();
    committed?.resolve(phase);
    // Keep the optional QA copy separate from terminal and usage evidence.
    // Missing or ambiguous archival evidence requires review, never a retry.
    if (review && !intake.signal.aborted) {
      const signal = AbortSignal.any([intake.signal, AbortSignal.timeout(timeoutMs)]);
      try {
        await bounded(() => onConversation({ sessionId, eventId: frame.event_id, review, signal }), timeoutMs);
      } catch { /* A confirmed call close stands even if the private archive is unavailable. */ }
    }
    return phase;
  }

  async function apply(frame) {
    if (frame.type === 'session.closed') return terminal(frame);
    if (phase === 'hold') {
      // Recheck inside the ordered queue. Two different event IDs can
      // complete the same response and Stop can overtake queued frames.
      if (closingCompletion(frame)) {
        const pending = closingUsage.get(frame.delegation_id);
        closingUsage.delete(frame.delegation_id);
        try { countResponse(frame.event.response, pending); } catch { /* Unconfirmed usage stays unknown. */ }
      }
      return 'hold';
    }
    check(phase === 'attached' || phase === 'ready');
    if (frame.type === 'session.started') {
      check(phase === 'attached' && matchesSession(frame.session, sessionId, session));
      await guarded('start', () => {});
      phase = 'ready';
      clearTimeout(timer);
      return phase;
    }
    check(phase === 'ready');
    switch (frame.type) {
      case 'session.usage.updated':
        seconds = usageSeconds(frame.usage, seconds);
        check(seconds !== null);
        return 'usage';
      case 'transport.dtmf.received':
        // Only the ordered queue knows whether an earlier delegation has closed.
        check(handset && !finalQueued && !responses.size && await guarded('tool', signal => onHandset({
          sessionId, eventId: frame.event_id, signal,
        }), [intake.signal]) === true);
        return 'acknowledged';
      case 'response.event':
        return respond(frame);
      case 'session.delegation.created':
        return announce(frame.delegation);
      default:
        // Includes asynchronous Responses validation errors, unrequested
        // changes, safety failures and unsupported event versions.
        return stop();
    }
  }

  function receive(raw) {
    try {
      const draining = phase === 'hold' && socket;
      check(draining || ['attaching', 'attached', 'ready'].includes(phase));
      const frame = parseFrame(raw);
      check(frame.session_id === undefined || frame.session_id === sessionId);
      if (draining && frame.type !== 'session.closed' && (finalQueued || !closingCompletion(frame))) {
        return Promise.resolve('hold');
      }
      if (['error', 'transport.failed', 'session.updated'].includes(frame.type)) return halt(false);
      // Audio never enters the queue. Enable bounded text only for the
      // expressly approved test after start, never during attachment replay.
      if (audio.has(frame.type)) return Promise.resolve('ignored');
      if (captions.has(frame.type)) {
        if (capture) {
          if (phase === 'ready' && !finalQueued && !intake.signal.aborted && canCapture() === true) {
            capture.append(frame, events);
          } else capture.discard();
        }
        return Promise.resolve('ignored');
      }
      const id = token(frame.event_id);
      if (capture?.has(id)) {
        if (frame.type === 'transport.dtmf.received') return halt(false);
        capture.discard();
      }
      const digest = createHash('sha256').update(raw).digest('hex');
      if (events.has(id)) {
        check(events.get(id) === digest);
        return Promise.resolve('replay');
      }
      check(!finalQueued && events.size < sidebandEventLimit);
      events.set(id, digest);
      if (frame.type === 'transport.dtmf.received') {
        // Check at ingress. A key buffered during attachment or a slow draft
        // must never become eligible by waiting behind another operation.
        check(handset && phase === 'ready' && awaitingKey && !intake.signal.aborted
          && frame.event === '2' && Object.keys(frame).length === 3);
        awaitingKey = false;
      }
      if (frame.type === 'response.event' && frame.event?.type === 'response.output_item.done'
        && frame.event.item?.name === 'withdraw_consent') {
        capture?.discard();
        intake.abort();
      }
      if (frame.type === 'session.closed') finalQueued = true;
      return enqueue(() => apply(frame));
    } catch { return halt(false); }
  }

  // A final frame can be queued before its asynchronous write even starts.
  // Shutdown drains through the verified terminal commit. A stalled review
  // must never turn an already closed session into an operator Stop.
  function pendingClose() {
    if (!finalQueued) return undefined;
    return committed ? Promise.race([committed.promise, chain]) : chain;
  }
  return Object.freeze({ accept: ingress => decide('accept', ingress), reject: () => decide('reject'),
    receive, disconnect, pendingClose, stop,
    awaitingSpeech: () => handset && phase === 'ready' && !finalQueued && !intake.signal.aborted
      && capture?.awaitingCaller() === true });
}

module.exports = { createOpenAISession, verifyIncoming };
