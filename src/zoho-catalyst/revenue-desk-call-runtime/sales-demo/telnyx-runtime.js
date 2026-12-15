'use strict';

const { randomUUID } = require('node:crypto');
const { check } = require('./ledger');
const { lineKey, variables, evidenceDigest, exact } = require('./evidence');
const { authenticateTool, intake } = require('./telnyx-intake');
const { createTelnyxWire } = require('./telnyx-wire');
const { receptionistTemplate } = require('./telnyx-template');
const { projectTelnyxUsage } = require('./telnyx-usage');
const { bounded, launchOperationKey } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { notifyOnce, submissionEvidence } = require('./notifications');
const { EffectPending } = require('./catalyst-effects');

class PendingRead extends Error {}

// No default gateway, paid or customer profile. The host must supply independent
// readers. A provider webhook or a model assertion cannot certify its own route,
// immutable release, complete keypad history, or final callback confirmation.
function createTelnyxRuntime({ config, ledger, restore }) {
  const { keySecret, eventSecret, now, timeoutMs, telnyx: t } = config;
  const { assistantId, assistantVersionId, noticeMediaName, publicKey, request, connectionId,
    noticeVersion, templateRevision, toolSecret, effects } = t;
  check(config.mode === 'offline_synthetic_v04' && typeof toolSecret === 'string'
    && /^[A-Za-z0-9_.-]{32,256}$/.test(toolSecret) && ![keySecret, eventSecret].includes(toolSecret)
    && ['readRoute', 'readConsent', 'readConversation'].every(name => typeof t[name] === 'function')
    && typeof effects?.commit === 'function' && typeof effects.verify === 'function');
  const template = receptionistTemplate(t.model);
  identifier(connectionId, 'connection');
  identifier(noticeVersion, 'notice');
  const wire = createTelnyxWire({ publicKey, now, request, assistantId, assistantVersionId, noticeMediaName });
  const { voice } = ledger;
  const watchdog = t.watchdog && Object.freeze({ ...t.watchdog });
  const seal = (...parts) => keyedDigest(keySecret, 'telnyx-demo-v1', parts);
  const identity = event => seal('identity', connectionId, event.sessionId, event.legId, event.controlId);
  const callKey = event => 'call_' + keyedDigest(eventSecret, 'telnyx-session/1', [event.sessionId]);
  const release = seal('release', connectionId, assistantId, assistantVersionId, templateRevision,
    noticeVersion, noticeMediaName, template.digest);
  const read = async (reader, ref) => {
    let rows;
    try { rows = await bounded(() => reader(Object.freeze(ref)), timeoutMs); }
    catch { throw new PendingRead(); }
    if (Array.isArray(rows) && rows.length === 0) throw new PendingRead();
    check(Array.isArray(rows) && rows.length === 1);
    return rows[0];
  };

  function step(key, stage) {
    const row = voice.step(key, stage);
    if (!row) return null;
    check(row.seal === seal(key, stage, row.observation));
    return JSON.parse(row.observation);
  }

  function put(key, stage, value) {
    const observation = JSON.stringify(value);
    const won = voice.append(key, stage, observation, seal(key, stage, observation));
    check(JSON.stringify(step(key, stage)) === observation);
    return won;
  }

  function usable(key, plan) {
    ledger.active(plan);
    check(!step(key, 'blocked') && !step(key, 'call.hangup') && !step(key, 'hangup'));
    const init = step(key, 'call.initiated');
    if (init && watchdog) check(now() < init.at + watchdog.maxCallMs);
  }

  function restoreCall(key) {
    const row = voice.find(key);
    const snapshot = restore(row, true);
    const plan = ledger.isClosed(snapshot) ? snapshot : restore(row);
    const opened = step(key, 'call.initiated');
    check(opened?.identity === row.identity && opened.visit === plan.route.visitKey && opened.release === release);
    return plan;
  }

  async function verifyRoute(plan) {
    const r = plan.route;
    check(r.binding.agentId === assistantId && r.agentVersion === templateRevision && r.noticeVersion === noticeVersion);
    const current = await read(t.readRoute, { routeId: r.routeId, visitKey: r.visitKey });
    check(current.status === 'verified_active' && current.visitKey === r.visitKey
      && current.connectionId === connectionId && current.receivingLine === r.receivingLine
      && current.testCaller === r.testCaller && current.webhookUrl === r.inboundWebhookUrl
      && current.modifiedAt === r.routeModifiedAt && current.noticeMediaName === noticeMediaName
      && current.noticeVersion === r.noticeVersion && current.assistantId === assistantId
      && current.assistantVersionId === assistantVersionId && current.immutableRelease === true
      && current.templateDigest === template.digest && current.model === template.model
      && current.autoAnswerAgent === false && current.fallback === false && current.recording === false
      && current.retention === false && current.crossCallMemory === false && current.preConsentMediaIsolated === true);
  }

  async function disconnect(event, key) {
    if (step(key, 'call.hangup') || step(key, 'hangup')) return;
    if (put(key, 'hangup', true)) {
      try { await command(event, 'hangup'); }
      catch {
        // The caller may already have hung up. Only the independent signed
        // terminal event can resolve the leg. Never take a second claim.
        put(key, 'hangup_pending', true);
      }
    }
  }

  async function command(event, action, params = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    return bounded(() => wire.command(event, action, randomUUID(), { ...params, signal }), timeoutMs);
  }

  async function grant(event, key, plan) {
    const { payload, at } = event;
    const r = plan.route;
    const start = step(key, 'call.playback.started');
    const end = step(key, 'call.playback.ended');
    check(start && end && payload.gather_id === end.gatherId && payload.status === 'valid'
      && payload.digits === '1' && at > end.at && at - end.at <= r.keypadWindowMs);
    const consent = await read(t.readConsent, { callKey: key, visitKey: r.visitKey, sessionId: event.sessionId,
      legId: event.legId, gatherId: end.gatherId });
    const press = consent.digits?.[0];
    const dtmf = step(key, 'call.dtmf.received');
    check(consent.status === 'verified_active' && consent.visitKey === r.visitKey
      && consent.sessionId === event.sessionId && consent.legId === event.legId
      && consent.gatherId === end.gatherId && consent.noticeVersion === r.noticeVersion
      && consent.playbackStartedAt === start.at && consent.playbackCompletedAt === end.at
      && consent.preConsentAudio === 'discarded' && consent.fullHistory === true
      && Array.isArray(consent.digits) && consent.digits.length === 1
      && press.digit === '1' && press.buffered === false && press.held === false
      && unixMillis(consent.gatherOpenedAt, 'keypad start') >= end.sentAt
      && unixMillis(press.at, 'press') > consent.gatherOpenedAt && unixMillis(press.releasedAt, 'release') > press.at
      && press.releasedAt <= at && (!dtmf || (dtmf.at >= press.at && dtmf.at <= press.releasedAt)));
    const receipt = identifier(consent.receiptRef, 'consent receipt');
    const admissionKey = seal('admission', key, r.visitKey, release, start.id, end.id, event.id, receipt,
      start.at, end.at, press.at, press.releasedAt, at);
    const mapping = { callKey: key, admissionKey, provider: 'telnyx', journeyId: r.journeyId,
      authorizationId: r.authorizationId, operationKey: launchOperationKey(keySecret, r.binding, r.journeyId),
      carrierCallRef: seal('session', event.sessionId), carrierLegRef: seal('leg', event.legId),
      consentReceiptRef: seal('receipt', receipt) };
    await verifyRoute(plan);
    usable(key, plan);
    check(ledger.admissions(plan).claim(mapping));
    check(ledger.admissions(plan).find(key)?.mapping.admissionKey === admissionKey);
    check(await effects.commit('admission', r.visitKey, admissionKey, null, mapping));
    voice.transition(() => {
      usable(key, plan);
      const latest = step(key, 'call.dtmf.received');
      check(!latest || (latest.at >= press.at && latest.at <= press.releasedAt));
      check(now() - end.at <= r.keypadWindowMs);
      check(put(key, 'starting', { at: now(), admissionKey, pressedAt: press.at, releasedAt: press.releasedAt }));
    });
    const response = await command(event, 'ai_assistant_start', { assistant_id: assistantId,
      assistant_version_id: assistantVersionId, dynamic_variables: { ...variables(plan),
        trade: plan.trade ?? 'plumbing', visit_ref: key.slice(5) } });
    const conversation = seal('conversation', identifier(response.conversation_id, 'conversation'));
    put(key, 'started', { conversation, admissionKey });
    const created = step(key, 'call.conversation.created');
    check(!step(key, 'blocked') && (!created || created.conversation === conversation));
    return 'started';
  }

  async function verifyConversation(key, conversation, terminal) {
    // Read by the host's authenticated call index. A post-start version
    // observation supplements the independent pre-start release lock.
    const info = await read(t.readConversation, { callKey: key, terminal });
    check(info?.callKey === key && info.assistantId === assistantId && info.assistantVersionId === assistantVersionId
      && seal('conversation', info.conversationId) === conversation && info.consentStatus === 'verified_active'
      && (!terminal || info.status === 'ended'));
    return info;
  }

  async function settle(key, plan) {
    check(!step(key, 'blocked'));
    const started = step(key, 'started');
    const created = step(key, 'call.conversation.created');
    const ended = step(key, 'call.conversation.ended');
    const hangup = step(key, 'call.hangup');
    const fields = step(key, 'intake');
    if (!started || !created || !ended || !hangup || !fields) return 'waiting';
    check(hangup.normal && started.conversation === created.conversation && created.conversation === ended.conversation
      && created.at >= step(key, 'call.gather.ended').at && created.at < ended.at && created.at < hangup.at);
    const { mapping } = ledger.admissions(plan).find(key);
    check(mapping.provider === 'telnyx' && mapping.admissionKey === started.admissionKey);
    const info = await verifyConversation(key, created.conversation, true);
    const confirmed = await read(config.readConfirmation, key);
    exact(confirmed, ['admissionKey', 'callbackNumber', 'confirmedAt', 'status']);
    const { callbackRef, ...details } = fields;
    check(confirmed.admissionKey === mapping.admissionKey && confirmed.status === 'final_confirmed'
      && typeof confirmed.callbackNumber === 'string' && seal('callback', key, confirmed.callbackNumber) === callbackRef
      && unixMillis(confirmed.confirmedAt, 'confirmation') >= created.at
      && confirmed.confirmedAt <= Math.min(ended.at, hangup.at));
    const duration = info.aiDurationMs;
    const usage = projectTelnyxUsage({ callKey: key, visitKey: plan.route.visitKey, conversationRef: created.conversation,
      configurationVersion: plan.route.binding.configurationVersion, aiDurationMs: duration,
      connectedWindowMs: Math.min(ended.at, hangup.at) - created.at });
    const common = seal('terminal', started.admissionKey, created.conversation, created.id, ended.id,
      hangup.id, created.at, ended.at, hangup.at, duration);
    const report = JSON.stringify({ ...details, callbackNumber: confirmed.callbackNumber,
      callbackConfirmed: true, confirmedAt: confirmed.confirmedAt });
    // These are the existing ledger's canonical observation kinds. No Retell
    // event or separate SIP bridge is constructed for a same-leg conversation.
    const record = (kind, facts) => ledger.observe(plan, mapping,
      { kind, common, facts, digest: evidenceDigest(keySecret, { kind, common, facts }) });
    check(!step(key, 'blocked'));
    put(key, 'usage', usage);
    const first = record('call_ended', null);
    if (first === 'conflict') return first;
    const state = record('call_analyzed', report);
    if (!['created', 'replay'].includes(state)) return state;
    const row = ledger.current(plan);
    if (put(key, 'request_claimed', row.payloadDigest)) {
      await effects.commit('request', mapping.operationKey, row.payloadDigest, row.report);
    } else await effects.verify('request', mapping.operationKey, row.payloadDigest, row.report);
    if (ledger.isClosed(plan)) return 'private_settlement';
    if (row.status === null && fields.action === 'internal_review') {
      await verifyRoute(plan);
      check(!step(key, 'blocked'));
      await notifyOnce(plan, row, ledger, config);
    }
    return state;
  }

  async function tool(request) {
    let stagedKey;
    try {
      const payload = authenticateTool(request, toolSecret);
      const key = 'call_' + payload.visit_ref;
      const plan = restoreCall(key);
      const created = step(key, 'call.conversation.created');
      check(created && !step(key, 'blocked') && step(key, 'started')?.conversation === created.conversation);
      // Only the independent final confirmation can supply a durable phone
      // number. An earlier correction stays out of both the journal and mail.
      const { callbackNumber, ...details } = intake(plan, payload);
      const fields = { ...details, callbackRef: seal('callback', key, callbackNumber) };
      const previous = step(key, 'intake');
      if (previous && JSON.stringify(previous) !== JSON.stringify(fields)) {
        voice.block(key);
        put(key, 'blocked', true);
        return 'conflict';
      }
      put(key, 'intake', fields);
      stagedKey = key;
      return await settle(key, plan);
    } catch (error) {
      // An authenticated tool can be the final input. A contradictory final
      // read must stop this call just as it would on a terminal webhook.
      if (stagedKey && !(error instanceof PendingRead || error instanceof EffectPending)) {
        put(stagedKey, 'blocked', true);
        voice.block(stagedKey);
      }
      return 'hold';
    }
  }

  async function receive(request) {
    let event, key, plan;
    try {
      event = wire.verify(request);
      const { payload, type, at, id } = event;
      check(payload.connection_id === connectionId && at <= now());
      key = callKey(event);
      const saved = voice.find(key);
      if (!saved) {
        check(type === 'call.initiated' && payload.direction === 'incoming');
        const candidate = restore(ledger.lineVisit(lineKey(keySecret, payload.to)));
        check(candidate.route.testCaller === payload.from && candidate.route.receivingLine === payload.to
          && at >= ledger.active(candidate));
        await verifyRoute(candidate);
        if (watchdog) check(now() < at + watchdog.maxStepMs);
        voice.bind(candidate, key, identity(event));
        plan = candidate;
      } else {
        check(saved.identity === identity(event));
        plan = restoreCall(key);
      }
      check((!Object.hasOwn(payload, 'from') || payload.from === plan.route.testCaller)
        && (!Object.hasOwn(payload, 'to') || payload.to === plan.route.receivingLine));
      const prior = step(key, type);
      const stamp = { id, at, digest: seal('event', JSON.stringify(payload)) };
      if (prior) {
        check(prior.id === id && prior.at === at && prior.digest === stamp.digest);
        if (type === 'call.conversation.ended') await disconnect(event, key);
        if (['call.hangup', 'call.conversation.ended', 'call.conversation.created'].includes(type)
          && !step(key, 'blocked')) {
          const row = ledger.current(plan);
          if (!row?.status) return await settle(key, plan);
          if (row.status !== 'pending') await submissionEvidence(row, config, true);
        }
        return 'replay';
      }
      check(!step(key, 'blocked') || type === 'call.hangup');
      if (type === 'call.dtmf.received') {
        voice.transition(() => {
          check(payload.digit === '1');
          const starting = step(key, 'starting');
          if (starting) check(at >= starting.pressedAt && at <= starting.releasedAt);
          else {
            usable(key, plan);
            const end = step(key, 'call.playback.ended');
            check(end && at > end.at && at - end.at <= plan.route.keypadWindowMs);
          }
          put(key, type, stamp);
        });
        return 'observed';
      }
      if (type === 'call.hangup') {
        check(at >= step(key, 'call.initiated').at);
        put(key, type, { ...stamp, normal: payload.hangup_cause === 'normal_clearing' });
        if (step(key, 'blocked') || !step(key, 'call.gather.ended')) return 'stopped';
        return await settle(key, plan);
      }
      if (type === 'call.conversation.ended' || type === 'call.conversation.created') {
        check(at >= step(key, 'starting').at && (!payload.assistant_id || payload.assistant_id === assistantId));
        const conversation = seal('conversation', identifier(payload.conversation_id, 'conversation'));
        const start = step(key, 'started');
        check(!start || start.conversation === conversation);
        if (type === 'call.conversation.ended') {
          put(key, type, { ...stamp, conversation });
          await disconnect(event, key);
        } else {
          await verifyConversation(key, conversation, false);
          put(key, type, { ...stamp, conversation });
        }
        return await settle(key, plan);
      }
      usable(key, plan);
      if (type === 'call.initiated') {
        if (put(key, type, { ...stamp, identity: identity(event), release, visit: plan.route.visitKey })) {
          await command(event, 'answer');
        }
      } else if (type === 'call.answered') {
        check(at >= step(key, 'call.initiated').at);
        if (put(key, type, stamp)) await command(event, 'playback_start');
      } else if (type === 'call.playback.started') {
        check(at >= step(key, 'call.answered').at && (!payload.media_name || payload.media_name === noticeMediaName));
        put(key, type, stamp);
      } else if (type === 'call.playback.ended') {
        check(payload.status === 'completed' && payload.media_name === noticeMediaName && payload.overlay === false
          && at - step(key, 'call.playback.started').at >= plan.route.noticeDurationMs);
        const gatherId = randomUUID();
        if (put(key, type, { ...stamp, gatherId, sentAt: now() })) await command(event, 'gather', { gather_id: gatherId });
      } else if (type === 'call.gather.ended') {
        if (put(key, type, stamp)) return await grant(event, key, plan);
      } else throw new Error('Unexpected call transition.');
      return 'observed';
    } catch (error) {
      // A short-lived lookup outage after disconnect is recoverable by exact
      // authenticated redelivery. It must never restart or resend a command.
      if ((error instanceof PendingRead || error instanceof EffectPending) && plan && step(key, 'call.hangup')) return 'hold';
      if (plan) {
        try {
          put(key, 'blocked', true);
          voice.block(key);
          await disconnect(event, key);
        } catch { /* Retain the one-shot claim for independent reconciliation. */ }
      }
      return 'hold';
    }
  }

  // This host-only reader requires the identity of the original signed leg,
  // even when a worker restarts or a newer visit has taken the line.
  function owned(leg) {
    const key = callKey(leg);
    const row = voice.find(key);
    check(row?.identity === identity(leg));
    // The saved, signed identity authorizes containment of the original leg
    // after a catalog change. Current approval is still required to continue.
    const plan = restore(row, true);
    const init = step(key, 'call.initiated');
    check(init?.identity === row.identity && init.visit === plan.route.visitKey);
    return { key, plan, row, init };
  }

  function deadline(key, plan, { maxCallMs, maxStepMs }) {
    if (step(key, 'call.hangup')) return null;
    if (ledger.isClosed(plan) || step(key, 'blocked') || step(key, 'hangup')) return 0;
    const init = step(key, 'call.initiated');
    const end = Math.min(plan.route.expiresAt, init.at + maxCallMs);
    if (step(key, 'call.conversation.created')) return end;
    const starting = step(key, 'starting');
    if (starting) return Math.min(end, starting.at + maxStepMs);
    const played = step(key, 'call.playback.ended');
    if (played) return Math.min(end, played.at + plan.route.keypadWindowMs);
    const playing = step(key, 'call.playback.started');
    if (playing) return Math.min(end, playing.at + plan.route.noticeDurationMs + maxStepMs);
    const answered = step(key, 'call.answered');
    return Math.min(end, (answered || init).at + maxStepMs);
  }

  function evaluate(leg) {
    const { key, plan, row, init } = owned(leg);
    return async bounds => {
      const until = deadline(key, plan, bounds);
      if (until === null || now() >= until) return until;
      try {
        check(init.release === release);
        restore(row);
        await verifyRoute(plan);
        const created = step(key, 'call.conversation.created');
        if (created) await verifyConversation(key, created.conversation, false);
      } catch { return 0; }
      return deadline(key, plan, bounds);
    };
  }

  async function stop(leg, hangup) {
    const { key } = owned(leg);
    const won = voice.transition(() => {
      if (step(key, 'call.hangup') || step(key, 'hangup')) return false;
      put(key, 'blocked', true);
      voice.block(key);
      return put(key, 'hangup', true);
    });
    if (!won) return;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      await bounded(() => hangup(leg, randomUUID(), signal), timeoutMs);
    } catch { put(key, 'hangup_pending', true); }
  }

  const inspect = t.watchdog === undefined ? undefined : wire.watchdog({
    settings: watchdog, connectionId, timeoutMs, now, evaluate, stop, unresolved: voice.unresolved,
  });
  return Object.freeze({ receive, tool, ...(inspect ? { inspect } : {}) });
}

module.exports = { createTelnyxRuntime };
