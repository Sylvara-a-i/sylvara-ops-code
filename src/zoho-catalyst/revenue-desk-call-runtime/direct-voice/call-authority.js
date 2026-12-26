'use strict';

const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/evidence');
const { HEX } = require('../sales-demo/visit-journal');
const { createHostReceiver } = require('./host-link');
const { observationStages } = require('./supervision');
const { requireArchive, authorizeReview, saveReview } = require('./conversation-archive');
const { policyDigest, verifyIncoming, token, toolArguments, verifyBackendTokens,
  sidebandEventLimit } = require('./openai-protocol');

function signedPacket(payload, webhookSecret, nowMs) {
  const { body, headers } = payload;
  exact(headers, ['content-type', 'webhook-id', 'webhook-signature', 'webhook-timestamp']);
  check(Object.values(headers).every(v => typeof v === 'string') && typeof body === 'string');
  const rawBody = Buffer.from(body, 'base64');
  check(rawBody.toString('base64') === body);
  return verifyIncoming({ rawBody, headers: new Headers(headers), webhookSecret, nowMs });
}

function checkBackendCost({ backendCost, backendTokens, verified }, policy) {
  exact(backendCost, ['status', 'responseCount', 'peakOutputTokens']);
  const { status, responseCount, peakOutputTokens: peak } = backendCost;
  // Every measured response has a creation and a result. Independently
  // reject impossible summaries before they reach the terminal journal.
  check(Number.isSafeInteger(responseCount) && responseCount >= 0 && 2 * responseCount + 2 <= sidebandEventLimit);
  if (!responseCount) {
    check(peak === null && (backendTokens === null || (!backendTokens.inputTokens && !backendTokens.outputTokens)));
  } else {
    check(Number.isSafeInteger(peak) && peak >= 0 && peak <= backendTokens?.outputTokens
      && backendTokens.outputTokens <= responseCount * peak);
  }
  check(status === 'held' || (status === 'matched' && verified && responseCount > 0
    && peak <= policy.backendMaxOutputTokens));
  return Object.freeze({ status, responseCount, peakOutputTokens: peak });
}

function terminalEvidence(data, policy) {
  const { reason, usageSeconds, verified, backendTokens } = data;
  if (backendTokens === null) check(verified === false);
  else verifyBackendTokens(backendTokens);
  check(['remote_hangup', 'close_requested', 'expired', 'content', 'connection_lost', 'unknown'].includes(reason)
    && typeof verified === 'boolean'
    && (usageSeconds === null || (Number.isSafeInteger(usageSeconds) && usageSeconds >= 0))
    && (!verified || (reason === 'remote_hangup' && usageSeconds > 0)));
  return { eventId: token(data.eventId), reason, usageSeconds, verified, backendTokens,
    ...(policy.backendServiceTier && { backendCost: checkBackendCost(data, policy) }) };
}

// Stateless Catalyst side. Each request can reach a fresh process. A new
// carrier/Live pairing must win the existing admission before any session
// command. Later operations can only use that exact signed call and owner.
function createCallAuthority(scope, control, { webhookSecret, keySecret, carrier: settings, archive }, link) {
  const { visit, now, timeoutMs, guard, carrier, intake, journal } = scope;
  const { release, policy, maxCallSeconds, plan: { route } } = visit;
  const { conversation } = visit.review;
  exact(link, ['url', 'credential']);
  check(![webhookSecret, keySecret, settings.webhookKey?.secret ?? settings.authToken].includes(link.credential));
  const configured = policyDigest({ policy, project: settings.project, expiresAt: route.expiresAt,
    maxCallSeconds, release, link });
  const channel = journal.seal('line-channel', link.credential);
  const liveChannel = journal.seal('line-live', link.url, channel);

  async function admit(payload, signal) {
    exact(payload, ['instance', 'policyDigest', 'body', 'headers']);
    check(payload.policyDigest === configured && !control.stopped());
    const incoming = signedPacket(payload, webhookSecret, guard.current(signal));
    check(incoming);
    // Bind the authenticated worker in the winning call receipt itself.
    // match rechecks the live veto after independent insert readback.
    const binding = await carrier.match(incoming, signal, payload.instance);
    if (!binding) return 'pending';
    check(binding.worker === journal.seal('live-worker', release, binding.session, payload.instance)
      && !control.stopped());
    return 'ok';
  }

  async function dispatch(action, payload, signal) {
    // Archive failure must block a new attempt, never containment or usage.
    if (conversation && ['handoff', 'admission', 'accept', 'reviewReady', 'review'].includes(action)) {
      requireArchive(archive, conversation);
    }
    // Attest an existing Link only. A standalone listener must also prove
    // its exact channel and that the visit has not started a carrier call.
    if (action === 'handoff') {
      const startup = payload.startup === true;
      exact(payload, startup ? ['previous', 'policyDigest', 'startup'] : ['previous', 'policyDigest']);
      const { previous } = payload;
      check(((startup && previous === null) || (typeof previous === 'string' && HEX.test(previous)
        && previous !== release)) && payload.policyDigest === configured && !control.stopped());
      const proof = previous === null ? await journal.read('line_initial', release)
        : await journal.read('line_successor', previous);
      check(proof?.release === release && proof.credential === channel);
      if (startup || Object.hasOwn(proof, 'liveChannel') || Object.hasOwn(proof, 'operatorChannel')) {
        exact(proof, ['release', 'credential', 'liveChannel', 'operatorChannel']);
        check(proof.liveChannel === liveChannel
          && typeof proof.operatorChannel === 'string' && HEX.test(proof.operatorChannel));
      }
      if (startup) check(await journal.read('visit', guard.permit) === null);
      await guard.verify(signal);
      check(!control.stopped());
      return 'ok';
    }
    const { instance, sessionId } = payload;
    check(typeof instance === 'string' && HEX.test(instance));
    if (action === 'admission') return admit(payload, signal);
    const session = journal.seal('session', token(sessionId));
    const phase = action === 'attach' ? 'live_accept'
      : ['ready', 'reply', 'tool', 'handset', 'terminal', 'reviewReady', 'review'].includes(action) ? 'live_attached' : null;
    // Read the monitor's closure evidence with the original worker. The
    // approval and Stop checks below still follow this single observation.
    const stages = action === 'observe'
      ? (conversation ? [...observationStages, 'screen'] : observationStages) : phase ? [phase] : [];
    const { callKey, binding, owner, receipts } = await carrier.liveOwner(stages);
    check(binding?.callKey === callKey && binding.session === session && binding.release === release
      && owner === journal.seal('live-worker', release, session, instance));
    const names = ['instance', 'sessionId'];
    const command = { binding, owner };
    const handlers = intake.sessionHandlers(binding, control.stop, command);
    const allow = step => handlers.authorize({ action: step, sessionId, signal });
    if (action === 'stop' || action === 'retire') {
      exact(payload, names);
      if (action === 'retire') {
        // Decide at the owner of the durable evidence. No client needs
        // to translate an ambiguous observation into an irreversible veto.
        const [terminal, hangup] = await journal.batch([['terminal', callKey], ['hangup', callKey]]);
        if (terminal?.session === session && terminal.verified === true && hangup) return 'done';
      }
      // End the original call even if the ordinary approval just expired.
      return await control.stop() === 'restoration_pending' ? 'stop' : 'held';
    }
    if (action === 'observe') {
      const echo = payload.screenSeen === true;
      exact(payload, [...names, 'overdue', ...(echo ? ['screenSeen'] : [])]);
      if (echo) check(conversation && visit.review.handset && !payload.overdue);
      check(typeof payload.overdue === 'boolean');
      const status = await control.observe(binding, payload.overdue, signal, receipts);
      const screened = conversation && receipts.at(-1)?.session === session;
      if (echo && status === 'active') {
        check(screened && !control.stopped());
        const at = await carrier.active(callKey, signal, { ...command, attached: true });
        check(at >= receipts.at(-1).at);
        check(await journal.claim('speech_ready', callKey, { session, owner, at }, signal));
      }
      if (screened && status === 'active') return 'screened';
      return status;
    }
    const [proof] = receipts;
    if (action === 'accept') {
      exact(payload, [...names, 'notAfter']);
      const { notAfter } = payload;
      check(Number.isSafeInteger(notAfter) && guard.current(signal) < notAfter
        && await journal.claim('live_accept', callKey, owner, signal));
      // Admission binds identity. Separately re-read the veto, original
      // dial deadline and worker before permitting one accept command.
      check(await handlers.authorize({ action, sessionId, notAfter, signal }) && !control.stopped());
      return 'ok';
    }
    if (action === 'attach') {
      exact(payload, names);
      check(proof === owner
        && await allow('attach') && await journal.claim('live_attached', callKey, owner, signal));
      await carrier.active(callKey, signal, { ...command, attached: true });
      return 'ok';
    }
    check(phase === 'live_attached' && proof === owner);
    if (action === 'ready' || action === 'reply') {
      exact(payload, names);
      const status = await allow(action === 'ready' ? 'start' : 'reply');
      if (status === 'ended') return 'ended';
      check(status === true);
    } else if (action === 'tool') {
      exact(payload, [...names, 'eventId', 'callId', 'name', 'args']);
      const { eventId, callId, name } = payload;
      const args = toolArguments({ name, status: 'completed', arguments: JSON.stringify(payload.args) });
      check(await allow('tool') && await handlers.onTool({
        eventId: token(eventId), callId: token(callId), name, args, signal }));
    } else if (action === 'handset') {
      exact(payload, [...names, 'eventId']);
      check(visit.review.handset && !control.stopped() && await allow('tool')
        && await handlers.onHandset({ eventId: token(payload.eventId), signal }));
      check(!control.stopped());
    } else if (action === 'reviewReady') {
      exact(payload, [...names, 'eventId']);
      check(conversation && !control.stopped());
      await authorizeReview(scope, command, token(payload.eventId), signal);
      check(!control.stopped());
    } else if (action === 'review') {
      exact(payload, [...names, 'eventId', 'review']);
      check(conversation && !control.stopped());
      await saveReview(scope, command, token(payload.eventId), payload.review, archive, signal);
    } else {
      check(action === 'terminal');
      exact(payload, [...names, 'eventId', 'reason', 'usageSeconds', 'verified', 'backendTokens',
        ...(policy.backendServiceTier ? ['backendCost'] : [])]);
      const evidence = terminalEvidence(payload, policy);
      check(await allow('terminal') && await handlers.onTerminal({ ...evidence, signal }));
    }
    return 'ok';
  }
  return createHostReceiver({ ...link, release, now, timeoutMs }, dispatch);
}

module.exports = { createCallAuthority };
