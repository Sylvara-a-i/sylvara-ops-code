'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { check } = require('./ledger');
const { lineKey, variables, evidenceDigest, exact } = require('./evidence');
const { authenticateTool, prepareIntake, IncompleteIntake } = require('./telnyx-intake');
const { createTelnyxWire } = require('./telnyx-wire');
const { createTelnyxCallIndex } = require('./telnyx-call-index');
const { projectTelnyxUsage } = require('./telnyx-usage');
const { bounded, launchOperationKey } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { notifyOnce, submissionEvidence } = require('./notifications');
const { EffectPending } = require('./catalyst-effects');
const { EffectMissing } = require('./catalyst-effect-records');
const { tabletReader, assignmentRelease } = require('./telnyx-tablet');
const { createLegReader } = require('./telnyx-watchdog');
const { createProgress } = require('./telnyx-progress');
const { createMailProgress } = require('./telnyx-mail-progress');

class PendingRead extends Error {}
class ConfirmationPending extends PendingRead {}
class AssignmentPending extends PendingRead {}
class CommandTaken extends Error {}

// No default gateway, paid or customer profile. The host must supply independent
// readers. A provider webhook or a model assertion cannot certify its own route,
// immutable release, complete keypad history, or final callback confirmation.
function createTelnyxRuntime({ config, ledger, plans, restore, refreshReceipt }) {
  const { keySecret, eventSecret, now, timeoutMs, telnyx: t } = config;
  const { assistantId, assistantVersionId, noticeMediaName, publicKey, request, connectionId,
    toolSecret, effects } = t;
  const receiptOnly = config.mailReaderOnly === true;
  const aliasReplay = receiptOnly && config.mailAliasOnly === true;
  if (receiptOnly) {
    check(t.tablet && t.callIndex && !t.watchdog && request === undefined && toolSecret === undefined
      && effects?.projectId === t.tablet.projectId && typeof config.submit === 'undefined');
  } else {
    check(typeof toolSecret === 'string' && /^[A-Za-z0-9_.-]{32,256}$/.test(toolSecret)
      && ![keySecret, eventSecret].includes(toolSecret)
      && typeof effects?.claimCommand === 'function' && typeof effects.claimNotification === 'function');
  }
  const development = config.mode === 'development_voice_v04';
  if (development) {
    check(!receiptOnly && config.mailAliasOnly === true && typeof config.submit === 'function'
      && t.catalyst?.env?.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && t.tablet && !t.tablet.writer && t.callIndex && typeof t.watchdog?.requireCurrent === 'function'
      && t.tablet.projectId === config.mailProjectId && typeof t.requirePermit === 'function'
      && typeof t.current === 'function' && typeof t.requireAnswerWindow === 'function');
  }
  check((development || config.mode === 'offline_synthetic_v04' || (receiptOnly && config.mode === 'development_receipt_v04'))
    && ['readRoute', 'readConsent'].every(name => typeof t[name] === 'function')
    && (Object.hasOwn(t, 'callIndex') ? !Object.hasOwn(t, 'readConversation') : typeof t.readConversation === 'function')
    && (aliasReplay || typeof effects?.commit === 'function') && typeof effects.verify === 'function'
    && typeof effects.verifyNotification === 'function');
  if (config.mailAliasOnly === true) {
    if (aliasReplay) exact(effects, ['projectId', 'readAnsweredCall', 'readProgress', 'readProgressBatch',
      'verify', 'verifyNotification', 'readAliasArrival', 'requireUnclaimedRequest']);
    check(t.tablet && typeof effects.readAliasArrival === 'function' && config.readInbox === undefined
      && config.readOffice === undefined && t.tablet.readOffice === undefined);
  } else if (t.tablet) {
    check(typeof effects.reserveInboxCheck === 'function' && typeof effects.readInboxClosed === 'function');
  }
  const wire = !receiptOnly && createTelnyxWire({ publicKey, now, request, assistantId, assistantVersionId, noticeMediaName });
  const { voice } = ledger;
  const watchdog = t.watchdog && Object.freeze({ ...t.watchdog });
  const handoff = t.tablet && watchdog && createLegReader({ get: watchdog.get, connectionId, timeoutMs });
  // The tablet reader captures its owner when this worker opens. Never
  // let later edits to the host options select another operator's visit.
  const recovery = handoff && t.catalyst && Object.freeze({
    env: t.catalyst.env, operator: t.tablet.operator, auditor: t.tablet.auditor, pin: t.tablet.auditor?.config,
  });
  if (handoff || receiptOnly) check(effects.projectId === t.tablet.projectId
    && (aliasReplay || typeof effects.recordProgress === 'function')
    && ['readAnsweredCall', 'readProgress', 'readProgressBatch', 'requireUnclaimedRequest']
      .every(name => typeof effects[name] === 'function'));
  if (handoff) check(['recordAnswer', 'readAnswer', 'stopCall', 'stopReservedLeg', 'requireOpen', 'requireMonitor',
    'requireStartReservation', 'requirePlaybackReservation', 'requireGatherReservation']
      .every(name => typeof effects[name] === 'function'));
  const { seal, release, verifyCarrier } = assignmentRelease(config, read);
  const identity = event => seal('identity', connectionId, event.sessionId, event.legId, event.controlId);
  const stopKey = event => 'call_' + identity(event);
  const callKey = event => 'call_' + keyedDigest(eventSecret, 'telnyx-session/1', [event.sessionId]);
  let index;
  if (Object.hasOwn(t, 'callIndex')) {
    check(Buffer.isBuffer(t.callIndex?.key)
      && [keySecret, eventSecret, ...(receiptOnly ? [] : [toolSecret])].every(secret => !t.callIndex.key.equals(Buffer.from(secret))));
    index = createTelnyxCallIndex({ settings: t.callIndex, voice, seal, step, callKey, identity,
      authorize: verifyAdmission, timeoutMs });
  }
  const progress = (handoff || receiptOnly) && createProgress({ effects, seal, release, step, put, voice, ledger,
    index, now, startParameters });
  const mail = progress && createMailProgress({ config, ledger, progress, step, put });
  const terminal = t.terminal;
  if (terminal) check(development && recovery && progress);
  const { watchTarget } = t;
  if (t.supervisor || watchTarget) check(development && recovery && progress && !terminal && !receiptOnly);
  async function read(reader, ref, Empty = PendingRead) {
    let rows;
    try { rows = await bounded(() => reader(Object.freeze(ref)), timeoutMs); }
    catch { throw new PendingRead(); }
    if (Array.isArray(rows) && rows.length === 0) throw new Empty();
    check(Array.isArray(rows) && rows.length === 1);
    return rows[0];
  }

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
    await verifyCarrier(plan);
    if (tablet) return tablet.requireAssignment(plan);
  }

  async function disconnect(event, key, exclusiveAnswer = false) {
    if (step(key, 'call.hangup') || step(key, 'hangup')) return;
    // Historical settlement has no voice command authority. The independent
    // monitor retains its own containment path for a still-live original leg.
    if (step(key, 'private_settlement')) return;
    const id = randomUUID();
    if (put(key, 'hangup', { id })) {
      try {
        if (progress) {
          try {
            if (!await progress.save(key, 'disconnect', id)) return;
          } catch (error) {
            // Only the answer winner before any assignment write can
            // still prove sole custody during a progress-store outage.
            // Never repeat a dispatch on an uncertain provider response.
            if (!exclusiveAnswer || !(error instanceof EffectPending)) throw error;
            const leg = await handoff.active();
            check(leg && identity(leg) === identity(event) && await handoff.alive(leg));
          }
        }
        await dispatch(event, 'hangup', id);
      }
      catch {
        // The caller may already have hung up. Only the independent signed
        // terminal event can resolve the leg. Never take a second claim.
        put(key, 'hangup_pending', true);
      }
    }
  }

  async function dispatch(event, action, id, params = {}, beforePost) {
    const signal = AbortSignal.timeout(timeoutMs);
    return bounded(() => wire.command(event, action, id, { ...params, signal }, beforePost), timeoutMs);
  }

  // A claim records intent only. Recovery also needs the original provider
  // acceptance and the paired leg reservation, even on a warm worker.
  async function originalAnswer(event, key) {
    if (watchTarget) check(key === watchTarget.key);
    const { answer, legRef } = await effects.readAnsweredCall(key);
    if (watchTarget) check(answer.visit === watchTarget.visitKey && answer.revision === watchTarget.revision);
    if (event) check(answer.identity === identity(event) && legRef === seal('leg', event.legId)
      && (event.at === undefined || answer.commandAt <= event.at));
    check(answer.release === release && answer.acknowledgedAt <= now());
    check(answer.binding === seal('command', 'answer', key, answer.identity, answer.visit,
      release, answer.eventId, answer.initiatedAt, '{}'));
    const address = progress.address(answer.visit, answer.revision);
    const { assigned, prepared } = await progress.loadVisit(address);
    if (assigned === null && event?.type === 'call.answered'
      && now() < answer.initiatedAt + watchdog.maxStepMs) throw new AssignmentPending();
    check(assigned === key && prepared === answer.prepared);
    return { answer, legRef };
  }

  async function resumeAnswer(event, key) {
    const { answer } = await originalAnswer(event, key);
    check(now() < answer.initiatedAt + watchdog.maxStepMs);
    const plan = await tablet.recoverAssignment(answer);
    requireEndpoints(event.payload, plan);
    await checkLeg(event);
    check(now() < answer.initiatedAt + watchdog.maxStepMs);
    voice.restoreAnswer(plan, key, answer, () => {
      put(key, 'call.initiated', { id: answer.eventId, at: answer.initiatedAt, digest: answer.eventDigest,
        identity: answer.identity, release, visit: answer.visit });
      put(key, 'command.answer', { id: answer.owner, binding: answer.binding, at: answer.commandAt });
      usable(key, plan);
    });
    return plan;
  }

  async function pendingAnswer(event, key) {
    const { from, to, state } = event.payload;
    const deadline = event.at + watchdog.maxStepMs;
    check(state === 'answered' && from && to && now() < deadline);
    const visit = await tablet.pendingAnswerVisit(from, to, event.at, key);
    await effects.requireAnswerReservation({ visitKey: visit, callKey: key, legRef: seal('leg', event.legId) });
    await checkLeg(event);
    check(now() < deadline);
  }

  async function recover(key, event, terminal = false, target) {
    const { answer, legRef } = await originalAnswer(event, key);
    if (target) check(answer.visit === target.visitKey && answer.revision === target.revision);
    const { plan, closedAt } = terminal ? await tablet.terminalAssignment(answer, key)
      : { plan: await tablet.recoverAssignment(answer) };
    if (closedAt !== undefined && event) {
      check(event.at <= closedAt && (event.type !== 'call.conversation.created' || event.at < closedAt));
    }
    const state = await progress.hydrate(key, plan, answer, legRef, closedAt);
    if (closedAt !== undefined) put(key, 'private_settlement', closedAt);
    return { plan, state };
  }

  function requireEndpoints(payload, plan) {
    check((!Object.hasOwn(payload, 'from') || payload.from === plan.route.testCaller)
      && (!Object.hasOwn(payload, 'to') || payload.to === plan.route.receivingLine));
  }

  // A callback may beat its command receipt or the signed playback start.
  // Wait only on the original immutable pair and recover the whole call.
  // A reservation or completed notice alone never advances the call.
  async function awaitAcceptance(key, event, { plan, state }, received) {
    const { payload } = event;
    requireEndpoints(payload, plan);
    let stage, requireReservation;
    if (event.type === 'call.playback.started' || event.type === 'call.playback.ended') {
      check(payload.media_name === noticeMediaName && payload.overlay === false);
      stage = event.type === 'call.playback.ended' ? 'playing' : 'playback';
      if (stage === 'playing') {
        check(state.playback && payload.status === 'completed'
          && event.at - state.playback.command.at >= plan.route.noticeDurationMs);
      }
      requireReservation = effects.requirePlaybackReservation;
    } else if (event.type === 'call.dtmf.received' || event.type === 'call.gather.ended') {
      check(state.playing && event.at > state.playing.at + plan.route.noticeDurationMs);
      if (event.type === 'call.dtmf.received') check(payload.digit === '1');
      else check(payload.status === 'valid' && payload.digits === '1'
        && typeof payload.gather_id === 'string' && /^[0-9a-f]{40}$/.test(payload.gather_id));
      stage = 'gather';
      requireReservation = effects.requireGatherReservation;
    } else {
      check(state.gather && (!payload.assistant_id || payload.assistant_id === assistantId));
      identifier(payload.conversation_id, 'conversation');
      stage = 'started';
      requireReservation = effects.requireStartReservation;
    }
    let until = deadline(key, plan, watchdog);
    if (stage === 'playing') until = Math.min(until, event.at + plan.route.keypadWindowMs);
    const end = Math.min(received + timeoutMs, performance.now() + (until - now()));
    function remaining() {
      const ms = Math.floor(Math.min(until - now(), end - performance.now()));
      check(ms > 0);
      return ms;
    }
    async function stillLive() {
      await bounded(() => checkLeg(event), remaining());
      if (development) {
        const budget = remaining();
        await bounded(() => t.requirePermit(AbortSignal.timeout(budget), true), budget);
      }
      remaining();
    }
    const ref = { visitKey: plan.route.visitKey, callKey: key, legRef: seal('leg', event.legId) };
    const claim = await bounded(() => requireReservation(ref), remaining());
    await stillLive();
    for (const pause of [0, 60, 140]) {
      if (pause) {
        check(remaining() > pause);
        await delay(pause);
      }
      const receipt = await bounded(() => progress.load(key, stage), remaining());
      if (receipt === null) continue;
      // The start stamp is a separate observation, never a second command.
      // Require the same acknowledged playback and the full elapsed notice.
      const command = stage === 'playing' ? state.playback.command : receipt.command;
      check(command.id === claim.owner && command.binding === claim.binding && command.at <= event.at);
      if (stage === 'playing') {
        check(receipt.at >= command.at && event.at - receipt.at >= plan.route.noticeDurationMs);
      }
      if (stage === 'gather') {
        check(event.at > receipt.command.at && event.at - receipt.event.at <= plan.route.keypadWindowMs);
        if (event.type === 'call.gather.ended') check(payload.gather_id === receipt.event.gatherId);
        until = Math.min(until, receipt.event.at + plan.route.keypadWindowMs);
      }
      const fresh = await bounded(() => recover(key, event), remaining());
      check(isDeepStrictEqual(fresh.plan, plan)
        && isDeepStrictEqual(receipt, fresh.state[stage === 'started' ? 'start' : stage]));
      if (stage === 'playing') check(isDeepStrictEqual(state.playback, fresh.state.playback));
      await stillLive();
      return fresh;
    }
    throw new PendingRead();
  }

  async function verifySettlement(key, plan, expected) {
    if (!progress) return;
    // Confirmation and storage reads can outlive the active assignment.
    // Never change authority mid-join. Require fresh evidence on redelivery.
    let observed;
    const reread = expected && (async () => { observed = await finalConfirmation(key); });
    try {
      const cutoff = step(key, 'private_settlement');
      if (cutoff === null) {
        await tablet.requireAssignment(plan, reread);
        ledger.active(plan);
      } else {
        const { answer } = await originalAnswer(null, key);
        const fresh = await tablet.terminalAssignment(answer, key);
        check(fresh.closedAt === cutoff && ledger.isClosed(plan) && isDeepStrictEqual(fresh.plan, plan));
        if (reread) await reread();
      }
    } catch { throw new PendingRead(); }
    // A different confirmation is a contradiction, not a missing approval.
    if (expected) check(isDeepStrictEqual(expected, observed));
  }

  // A GET may rebuild the local projection and verify a prior claim. It
  // cannot create the durable request, submit mail or arm a send attempt.
  async function recoverResult(scope, link, plan, signal) {
    const address = progress.address(link.visitKey, scope.revision);
    const key = await progress.load(address, 'assigned');
    signal?.throwIfAborted();
    if (key === null) {
      // A link can survive a failed preparation write. Only the matching
      // sealed marker lets the tablet offer a refresh before a call arrives.
      const prepared = await progress.load(address, 'prepared');
      signal?.throwIfAborted();
      check(Number.isSafeInteger(prepared) && prepared >= plan.route.opensAt && prepared <= now());
      return { ready: false };
    }
    // readResult just verified this exact active assignment and route.
    // Bind its original answer here instead of reloading the carrier's full
    // configuration twice. Settlement and display still recheck authority.
    const { answer, legRef } = await originalAnswer(null, key);
    signal?.throwIfAborted();
    check(answer.visit === link.visitKey && answer.revision === scope.revision && plan.route.visitKey === answer.visit);
    const state = await progress.hydrate(key, plan, answer, legRef, undefined, signal);
    if (!state.hangup) return { ready: false };
    // A verified disconnect can precede late intake or conversation evidence.
    // It never proves that a request exists or permits a notification.
    const { at, normal } = state.hangup;
    check(normal === true && state.start && Number.isSafeInteger(at)
      && at > state.start.command.at && at <= now() && at < plan.route.expiresAt
      && (!state.created || (at > state.created.stamp.at
        && (!state.ended || state.ended.at > state.created.stamp.at))));
    if (state.created && state.ended && state.intake) {
      try {
        await settle(key, plan, { readOnly: true, signal });
        return { ready: true, hangupAt: at };
      } catch (error) {
        // Only an empty first confirmation can still be in flight. A
        // failed request readback or conflicting confirmation stays held.
        if (!(error instanceof ConfirmationPending)) throw error;
      }
    } else if (state.created) {
      // Only signed creation supplies a conversation to look up. Recheck
      // consent and ownership while intake is late, using terminal proof
      // only once the corresponding end event has arrived.
      await verifyConversation(key, state.created.stamp.conversation, Boolean(state.ended));
    }
    signal?.throwIfAborted();
    const fresh = await tablet.recoverAssignment({ visit: link.visitKey, revision: scope.revision });
    check(isDeepStrictEqual(fresh, plan));
    signal?.throwIfAborted();
    await effects.requireUnclaimedRequest(state.start.mapping.operationKey, key);
    await progress.requireClear(key);
    ledger.active(plan);
    check(!step(key, 'blocked') && !step(key, 'request_claimed'));
    return { ready: false, pendingHangupAt: at };
  }

  // Host-only continuation for late independent confirmation. The operator,
  // callbacks and caller cannot provide a call ID, intake, or send decision.
  // Both the assignment and the answer must point back to this exact visit.
  async function reconcileTerminal(selector) {
    let settling, requireTarget;
    try {
      exact(selector, ['projectId', 'operator', 'revision', 'visitKey']);
      const { projectId, operator, revision, visitKey } = selector;
      const { env, auditor, pin } = recovery;
      requireTarget = () => check(t.catalyst.env === env && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
        && env.ZC_SECURE?.toLowerCase() !== 'override' && t.tablet.auditor === auditor && auditor.config === pin
        && Object.isFrozen(pin) && pin.environment?.toLowerCase() === 'development'
        && pin.projectId === projectId && projectId === effects.projectId && t.tablet.projectId === projectId
        && operator === recovery.operator && operator === t.tablet.operator);
      requireTarget();
      check([revision, visitKey].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
      const key = await progress.load(progress.address(visitKey, revision), 'assigned');
      check(typeof key === 'string' && /^call_[a-f0-9]{64}$/.test(key));
      const { plan, state } = await recover(key, null, true, { visitKey, revision });
      requireTarget();
      if (!state.created || !state.ended || !state.hangup || !state.intake) return 'waiting';
      if (terminal) await terminal.requirePickup(progress, key, state);
      settling = key;
      return await settle(key, plan, { requireTarget, terminalState: state });
    } catch (error) {
      // Incomplete reads can be checked again. Once joined, conflicting
      // evidence must stop later callbacks just as it does on redelivery.
      if (settling && !(error instanceof PendingRead || error instanceof EffectPending)) {
        try { requireTarget(); }
        catch { return 'hold'; } // Never write a veto to a different project.
        await block(settling);
      }
      return 'hold';
    }
  }

  async function checkLeg(event) {
    const leg = await handoff.active();
    check(leg && identity(leg) === identity(event) && await handoff.alive(leg));
    await effects.requireOpen(stopKey(event));
  }

  async function inhibit(key) {
    if (!handoff) return;
    try {
      if (put(key, 'stop_claimed', true)) await effects.stopCall('call_' + step(key, 'call.initiated').identity, key);
    }
    catch { /* A storage outage must not suppress physical disconnect. */ }
  }

  function blockLocal(key) {
    put(key, 'blocked', true);
    voice.block(key);
  }

  async function block(key) {
    blockLocal(key);
    if (progress) {
      try { await progress.save(key, 'blocked', true); }
      catch { /* The local block still takes effect if storage failed. */ }
    }
  }

  async function stopFinalIntake(key, onlyIfStaged = false) {
    // The first invalid answer can still be corrected. A later invalid
    // answer must revoke the earlier one, even during a route read outage.
    if (onlyIfStaged && !(progress ? await progress.load(key, 'intake') : step(key, 'intake'))) return;
    if (!progress) {
      const plan = restoreCall(key);
      const mapping = ledger.admissions(plan).find(key)?.mapping;
      check(mapping?.provider === 'telnyx' && mapping.admissionKey === step(key, 'starting')?.admissionKey
        && step(key, 'command.ai_assistant_start'));
      await effects.verify('admission', plan.route.visitKey, mapping.admissionKey, null, mapping);
      blockLocal(key);
      return;
    }
    // A signed warning must survive delayed creation and a missing or
    // withdrawn tablet approval. No fresh permission to settle is needed.
    const { answer, legRef } = await originalAnswer(null, key);
    await progress.requireWarningTarget(key, answer, legRef);
    await vetoIntake(key, answer.identity);
  }

  async function vetoIntake(key, identity) {
    if (!progress) return blockLocal(key);
    // A cold worker has no SQLite call row. Neither a missing cache nor a
    // failed stop of the physical leg may suppress the shared veto. Never
    // retry an uncertain block insert. Close the session separately.
    await Promise.allSettled([
      progress.save(key, 'blocked', true).catch(() => effects.stopCall(key)),
      effects.stopCall('call_' + identity, key),
      Promise.resolve().then(() => { if (voice.find(key)) blockLocal(key); }),
    ]);
  }

  async function command(event, action, params = {}) {
    const key = callKey(event);
    const plan = restoreCall(key);
    const eventId = handoff && action === 'answer' ? step(key, 'call.initiated').id : event.id;
    const binding = seal('command', action, key, identity(event), plan.route.visitKey, release,
      eventId, event.at, JSON.stringify(params));
    const needsWorker = terminal && (action === 'answer' || action === 'ai_assistant_start');
    const commandEnd = needsWorker ? performance.now() + watchdog.maxStepMs : null;
    const id = await effects.claimCommand({ action, visitKey: plan.route.visitKey, callKey: key, progress: !!progress,
      legRef: seal('leg', event.legId), binding });
    if (id === null) throw new CommandTaken();
    check(typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id));
    // Admission or route ownership can be withdrawn while a claim is pending.
    // Consuming that claim without dispatch is safer than reopening it.
    if (handoff && action !== 'answer') await checkLeg(event);
    if (development) await t.requirePermit();
    const revision = await verifyRoute(plan);
    if (action === 'ai_assistant_start') {
      const { mapping } = await currentConsent(event, key, plan);
      check(isDeepStrictEqual(mapping, ledger.admissions(plan).find(key)?.mapping));
      // Stop can arrive while the independent keypad history is being read.
      if (tablet) check(await tablet.requireAssignment(plan) === revision);
    }
    if (handoff) await effects.requireOpen(stopKey(event));
    function withinDeadline() {
      usable(key, plan);
      if (development && action === 'answer') t.requireAnswerWindow(event.at);
      if (needsWorker) check(performance.now() < commandEnd);
      if (watchdog) check(now() < event.at + watchdog.maxStepMs);
      if (handoff && action === 'playback_start') check(now() < step(key, 'call.initiated').at + watchdog.maxStepMs);
      if (action === 'gather' || action === 'ai_assistant_start') {
        check(now() - step(key, 'call.playback.ended').at <= plan.route.keypadWindowMs);
      }
    }
    // Resolving a managed sender may outlast the original authorization.
    // Repeat the reads against the same claim, without creating a new one.
    const beforePost = development ? async signal => {
      signal.throwIfAborted();
      withinDeadline();
      const proof = needsWorker
        ? await terminal.confirmCommand(progress, action, id, binding, signal, withinDeadline) : null;
      if (action !== 'answer') await checkLeg(event);
      check(await tablet.requireAssignment(plan, async () => {
        if (action === 'ai_assistant_start') {
          const { mapping } = await currentConsent(event, key, plan, signal);
          check(isDeepStrictEqual(mapping, ledger.admissions(plan).find(key)?.mapping));
        }
        await effects.requireOpen(stopKey(event));
      }) === revision);
      // A withdrawal can land during the final consent and assignment reads.
      // Include the tablet Stop in the same snapshot as the dispatch permit.
      let ready;
      if (needsWorker) {
        // A worker reply cannot replace the original command reservation.
        // Preserve its process-local owner for the actual provider reply.
        const [fresh, paired] = await Promise.all([terminal.requireReady(progress, proof),
          effects.requirePendingCommand({ action, visitKey: plan.route.visitKey, callKey: key,
            legRef: seal('leg', event.legId), binding, owner: id })]);
        check(paired === true);
        ready = fresh;
      }
      await t.requirePermit(signal, true);
      ready?.();
      signal.throwIfAborted();
      t.current();
      withinDeadline();
    } : undefined;
    voice.transition(() => {
      withinDeadline();
      check(put(key, 'command.' + action, { id, binding, at: now() }));
    });
    if (handoff && action === 'answer') {
      const init = step(key, 'call.initiated');
      try {
        // A process may disappear after the carrier answers but before
        // storing its receipt. The independent observer needs the original
        // sealed identity before it can acknowledge this command.
        if (terminal?.bindAnswer) await terminal.bindAnswer(progress, { key, identity: init.identity,
          eventId: init.id, initiatedAt: init.at, owner: id, binding });
        await dispatch(event, action, id, params, beforePost);
        await effects.requireOpen(stopKey(event));
        await effects.recordAnswer({ callKey: key, legRef: seal('leg', event.legId), answer: {
          visit: init.visit, identity: init.identity, release, revision,
          eventId: init.id, eventDigest: init.digest, binding, owner: id,
          prepared: ledger.visit(plan).prepared, initiatedAt: init.at,
          commandAt: step(key, 'command.answer').at, acknowledgedAt: now(),
        } });
      } catch (error) {
        await disconnect(event, key, !terminal?.bindAnswer);
        throw error;
      }
      try {
        await progress.save(progress.address(init.visit, revision), 'assigned', key);
      } catch (error) {
        if (terminal?.bindAnswer) await disconnect(event, key);
        throw error;
      }
      return;
    }
    const result = await dispatch(event, action, id, params, beforePost);
    if (progress && action !== 'ai_assistant_start') {
      await progress.accepted(key, action === 'playback_start' ? 'playback' : 'gather', seal('leg', event.legId));
    }
    return result;
  }

  async function currentConsent(event, key, plan, signal = AbortSignal.timeout(timeoutMs)) {
    const { at, id } = step(key, 'call.gather.ended');
    const r = plan.route;
    const start = step(key, 'call.playback.started');
    const end = step(key, 'call.playback.ended');
    const requestedAt = now();
    const consent = await read(ref => t.readConsent(ref, signal), { callKey: key, visitKey: r.visitKey, sessionId: event.sessionId,
      legId: event.legId, gatherId: end.gatherId });
    if (index) check(!signal.aborted && consent.callKey === key
      && unixMillis(consent.observedAt, 'observation') >= requestedAt && consent.observedAt <= now());
    const press = consent.digits?.[0];
    const dtmf = step(key, 'call.dtmf.received');
    const openedAt = unixMillis(consent.gatherOpenedAt, 'keypad start');
    check(consent.status === 'verified_active' && consent.visitKey === r.visitKey
      && consent.sessionId === event.sessionId && consent.legId === event.legId
      && consent.gatherId === end.gatherId && consent.noticeVersion === r.noticeVersion
      && consent.playbackStartedAt === start.at && consent.playbackCompletedAt === end.at
      && consent.preConsentAudio === 'discarded' && consent.fullHistory === true
      && Array.isArray(consent.digits) && consent.digits.length === 1
      && press.digit === '1' && press.buffered === false && press.held === false
      && openedAt >= step(key, 'command.gather').at
      && unixMillis(press.at, 'press') > openedAt && unixMillis(press.releasedAt, 'release') > press.at
      && press.releasedAt <= at && (!dtmf || (dtmf.at >= press.at && dtmf.at <= press.releasedAt)));
    const receipt = identifier(consent.receiptRef, 'consent receipt');
    // A fresh read may advance observedAt, never the keypad window on the
    // same receipt. Earlier admissions without that binding stay on hold.
    const admissionKey = seal('admission/2', key, r.visitKey, release, start.id, end.id, end.gatherId, id, receipt,
      start.at, end.at, openedAt, press.at, press.releasedAt, at);
    const mapping = { callKey: key, admissionKey, provider: 'telnyx', journeyId: r.journeyId,
      authorizationId: r.authorizationId, operationKey: launchOperationKey(keySecret, r.binding, r.journeyId),
      carrierCallRef: seal('session', event.sessionId), carrierLegRef: seal('leg', event.legId),
      consentReceiptRef: seal('receipt', receipt) };
    return { mapping, press, status: consent.status };
  }

  // A saved conversation establishes identity only. Re-read the sole hosted
  // admission and the complete revocable consent history on every lookup.
  async function verifyAdmission(key, refs, signal) {
    try {
      const plan = restoreCall(key);
      const saved = () => ledger.admissions(plan).find(key)?.mapping;
      const mapping = saved();
      check(mapping?.provider === 'telnyx' && mapping.admissionKey === step(key, 'starting').admissionKey
        && mapping.carrierCallRef === seal('session', refs.sessionId) && mapping.carrierLegRef === seal('leg', refs.legId));
      await effects.verify('admission', plan.route.visitKey, mapping.admissionKey, null, mapping);
      check(!signal.aborted);
      const current = await currentConsent(refs, key, plan, signal);
      check(isDeepStrictEqual(mapping, current.mapping) && isDeepStrictEqual(saved(), mapping));
      return current.status;
    } catch (error) {
      if (error instanceof PendingRead || error instanceof EffectPending) throw error;
      return null;
    }
  }

  function startParameters(plan, key) {
    return { assistant_id: assistantId, assistant_version_id: assistantVersionId,
      dynamic_variables: { ...variables(plan), trade: plan.trade ?? 'plumbing', visit_ref: key.slice(5) } };
  }

  async function grant(event, key, plan) {
    const { payload, at } = event;
    const r = plan.route;
    const end = step(key, 'call.playback.ended');
    check(step(key, 'call.playback.started') && end && payload.gather_id === end.gatherId && payload.status === 'valid'
      && payload.digits === '1' && at > end.at && at - end.at <= r.keypadWindowMs);
    const { mapping, press } = await currentConsent(event, key, plan);
    const { admissionKey } = mapping;
    await verifyRoute(plan);
    usable(key, plan);
    check(ledger.admissions(plan).claim(mapping));
    check(ledger.admissions(plan).find(key)?.mapping.admissionKey === admissionKey);
    if (!await effects.commit('admission', r.visitKey, admissionKey, null, mapping)) throw new CommandTaken();
    voice.transition(() => {
      usable(key, plan);
      const latest = step(key, 'call.dtmf.received');
      check(!latest || (latest.at >= press.at && latest.at <= press.releasedAt));
      check(now() - end.at <= r.keypadWindowMs);
      check(put(key, 'starting', { at: now(), admissionKey, pressedAt: press.at, releasedAt: press.releasedAt }));
    });
    const response = await command(event, 'ai_assistant_start', startParameters(plan, key));
    const conversation = seal('conversation', identifier(response.conversation_id, 'conversation'));
    put(key, 'started', { conversation, admissionKey });
    const created = step(key, 'call.conversation.created');
    check(!step(key, 'blocked') && (!created || created.conversation === conversation));
    if (progress) await progress.accepted(key, 'started', mapping.carrierLegRef, mapping);
    return 'started';
  }

  async function verifyConversation(key, conversation, terminal, creation) {
    // Read by the host's authenticated call index. A post-start version
    // observation supplements the independent pre-start release lock.
    const info = await read(index ? ref => index.read(ref, creation) : t.readConversation, { callKey: key, terminal });
    check(info?.callKey === key && info.assistantId === assistantId && info.assistantVersionId === assistantVersionId
      && seal('conversation', info.conversationId) === conversation && info.consentStatus === 'verified_active'
      && (!terminal || info.status === 'ended'));
    return info;
  }

  async function confirmAssignment(plan) {
    try {
      await tablet.requireAssignment(plan);
      return true;
    } catch {
      if (!ledger.isClosed(plan)) ledger.closeVisit(plan);
      return false;
    }
  }

  async function finalConfirmation(key, signal, Empty, reader = config.readConfirmation) {
    signal?.throwIfAborted();
    const observed = await read(reader, key, Empty);
    signal?.throwIfAborted();
    exact(observed, ['admissionKey', 'callbackNumber', 'confirmedAt', 'status']);
    // A reader may reuse a mutable result. Snapshot all four scalar fields.
    return Object.freeze({ ...observed });
  }

  async function verifyRequestCallback(row, signal) {
    const { callbackNumber, confirmedAt } = JSON.parse(row.report);
    const { admissionKey } = step(row.callKey, 'started');
    check(isDeepStrictEqual(await finalConfirmation(row.callKey, signal),
      { admissionKey, callbackNumber, confirmedAt, status: 'final_confirmed' }));
  }

  // The signed visit check and the call veto use independent stores. A
  // correction can finish on another worker while the permit read waits.
  // Check both the sealed block and its session-stop fallback afterward.
  async function requireSettlementPermit(key, dispatch) {
    await t.requirePermit(undefined, dispatch, () => progress.requireClear(key));
    check(!step(key, 'blocked'));
  }

  async function settle(key, plan, { readOnly = false, signal, requireTarget, terminalState } = {}) {
    signal?.throwIfAborted();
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
    signal?.throwIfAborted();
    // Only the Job that just took pickup can wait for the first receipt.
    // Rechecks after a positive match and private replays stay single-read.
    const initialReader = terminal?.readConfirmation && terminalState && !step(key, 'private_settlement')
      ? ref => terminal.readConfirmation(progress, ref, terminalState, config.readConfirmation,
        () => verifySettlement(key, plan))
      : config.readConfirmation;
    const confirmed = await finalConfirmation(key, signal, ConfirmationPending, initialReader);
    const { callbackRef, ...details } = fields;
    check(confirmed.admissionKey === mapping.admissionKey && confirmed.status === 'final_confirmed'
      && typeof confirmed.callbackNumber === 'string' && seal('callback', key, confirmed.callbackNumber) === callbackRef
      && unixMillis(confirmed.confirmedAt, 'confirmation') >= created.at
      && confirmed.confirmedAt <= Math.min(ended.at, hangup.at));
    async function reconfirm() {
      check(isDeepStrictEqual(confirmed, await finalConfirmation(key, signal)));
    }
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
    await verifySettlement(key, plan, !readOnly && confirmed);
    if (progress && !readOnly) await progress.requireClear(key);
    signal?.throwIfAborted();
    check(!step(key, 'blocked'));
    put(key, 'usage', usage);
    const first = record('call_ended', null);
    if (first === 'conflict') return first;
    const state = record('call_analyzed', report);
    if (!['created', 'replay'].includes(state)) return state;
    const row = ledger.current(plan);
    if (!readOnly) {
      if (progress) await verifySettlement(key, plan, confirmed);
      else await reconfirm();
    }
    if (progress) await progress.requireClear(key);
    check(!step(key, 'blocked'));
    requireTarget?.();
    // A fresh Development worker has no local request stamp. Redelivery
    // should verify an existing immutable result without a second insert.
    // Only a definitive absence can proceed to the unique storage claim.
    if (development && !readOnly) {
      try {
        await effects.verify('request', mapping.operationKey, row.payloadDigest, row.report);
        put(key, 'request_claimed', row.payloadDigest);
      } catch (error) {
        if (!(error instanceof EffectMissing)) throw error;
        await t.requirePermit();
        check(isDeepStrictEqual(await verifyConversation(key, created.conversation, true), info));
        await verifySettlement(key, plan, confirmed);
        await progress.requireClear(key);
        if (terminal) await terminal.requirePickup(progress, key, terminalState, true);
        await requireSettlementPermit(key, false);
        requireTarget?.();
        await effects.commit('request', mapping.operationKey, row.payloadDigest, row.report);
        put(key, 'request_claimed', row.payloadDigest);
      }
    } else if (!readOnly && put(key, 'request_claimed', row.payloadDigest)) {
      await effects.commit('request', mapping.operationKey, row.payloadDigest, row.report);
    } else {
      await effects.verify('request', mapping.operationKey, row.payloadDigest, row.report);
      signal?.throwIfAborted();
      // A GET can cache an already verified request, never take the
      // original worker's still-unspent right before it commits.
      if (readOnly) put(key, 'request_claimed', row.payloadDigest);
    }
    if (step(key, 'private_settlement')) return 'private_settlement';
    if (mail && fields.action === 'internal_review') {
      await mail.restore(plan, row, signal);
      if (ledger.current(plan).status) return 'replay';
    }
    if (readOnly) return 'replay';
    if (ledger.isClosed(plan)) return 'private_settlement';
    const needsMail = row.status === null && fields.action === 'internal_review';
    // A local closure cannot stop a second worker. For shared delivery the
    // assignment check belongs inside the exclusive notification claim.
    if (tablet && !(mail && needsMail) && !await confirmAssignment(plan)) return 'private_settlement';
    if (needsMail) {
      await reconfirm();
      await verifyCarrier(plan);
      if (progress) await progress.requireClear(key);
      check(!step(key, 'blocked'));
      requireTarget?.();
      // Repeat only these reads after a managed Mail connection lookup.
      // Never write the winning claim or its progress checkpoint twice.
      let dispatchOwner;
      let checkedAtDispatch = false;
      async function checkDelivery() {
        if (development) await t.requirePermit();
        await tablet.requireAssignment(plan, async () => {
          if (development) check(isDeepStrictEqual(await verifyConversation(key, created.conversation, true), info));
          await reconfirm();
          if (mail) check(await effects.verifyNotification(ledger.current(plan)) === dispatchOwner);
          await verifyCarrier(plan);
          if (terminal) await terminal.requirePickup(progress, key, terminalState, true);
          if (progress) await progress.requireClear(key);
        });
        if (development) await requireSettlementPermit(key, true);
        else check(!step(key, 'blocked'));
        requireTarget?.();
      }
      const outcome = await notifyOnce(plan, row, ledger, config, {
        confirmAssignment: mail && (() => confirmAssignment(plan)),
        confirmDispatch: mail && (async () => {
          await checkDelivery();
          checkedAtDispatch = true;
          return true;
        }),
        beforeSend: tablet ? async winner => {
          if (mail) await mail.beforeSend(plan, ledger.current(plan), winner);
          dispatchOwner = winner;
          await checkDelivery();
        } : reconfirm,
        afterSend: mail && (winner => mail.afterSend(plan, ledger.current(plan), winner)),
        recordAcceptance: accepted => put(key, 'mail_accepted', accepted),
      });
      if (outcome === 'private_settlement') return outcome;
      // The transport preserves a spent claim after every uncertain result.
      // A veto during its final check must still fail the settlement Job.
      if (development && dispatchOwner && !checkedAtDispatch) return 'hold';
    }
    return state;
  }

  async function tool(request) {
    let stagedKey;
    try {
      let payload;
      try { payload = authenticateTool(wire.verifyTool(request), toolSecret); }
      catch (error) {
        if (!(error instanceof IncompleteIntake)) throw error;
        await stopFinalIntake('call_' + error.visitRef, true);
        return 'hold';
      }
      const key = 'call_' + payload.visit_ref;
      // The tool is for the final readback only. A signed negative answer
      // must also invalidate an earlier positive result on another worker.
      if (payload.stop === true) {
        await stopFinalIntake(key);
        return 'hold';
      }
      let submitted;
      try { submitted = prepareIntake(payload); }
      catch {
        await stopFinalIntake(key, true);
        return 'hold';
      }
      const sealCallback = number => seal('callback', key, number);
      let plan;
      try { plan = progress ? (await recover(key, null, true)).plan : restoreCall(key); }
      catch {
        // A route outage must not erase a signed correction. Compare the
        // authenticated original without allowing either version to settle.
        if (progress) {
          const original = await progress.load(key, 'intake');
          if (original && !submitted.matches(original, sealCallback)) await stopFinalIntake(key);
        }
        return 'hold';
      }
      const created = step(key, 'call.conversation.created');
      check(created && !step(key, 'blocked') && step(key, 'started')?.conversation === created.conversation);
      // Only the independent final confirmation can supply a durable phone
      // number. An earlier correction stays out of both the journal and mail.
      const previous = step(key, 'intake');
      const { callbackNumber, ...details } = submitted.qualify(plan);
      const fields = { ...details, callbackRef: sealCallback(callbackNumber) };
      if (previous && JSON.stringify(previous) !== JSON.stringify(fields)) {
        await vetoIntake(key, step(key, 'call.initiated').identity);
        return 'conflict';
      }
      stagedKey = key;
      if (progress) await progress.save(key, 'intake', fields);
      put(key, 'intake', fields);
      if (terminal) return await terminal.observe(progress, key, true);
      if (progress) await recover(key, null, true);
      return await settle(key, plan);
    } catch (error) {
      // An authenticated tool can be the final input. A contradictory final
      // read must stop this call just as it would on a terminal webhook.
      if (stagedKey && !(error instanceof PendingRead || error instanceof EffectPending)) {
        await vetoIntake(stagedKey, step(stagedKey, 'call.initiated').identity);
      }
      return 'hold';
    }
  }

  async function receive(request, delivery = false) {
    let event, key, plan;
    const received = performance.now();
    try {
      event = wire.verify(request);
      const { payload, type, at, id } = event;
      check(payload.connection_id === connectionId && at <= now());
      key = callKey(event);
      const saved = voice.find(key);
      if (handoff && type === 'call.answered') {
        if (Object.hasOwn(payload, 'state')) check(payload.state === 'answered');
        try {
          plan = await resumeAnswer(event, key);
        } catch (error) {
          if (!delivery || !(error instanceof EffectMissing || error instanceof AssignmentPending)) throw error;
          await pendingAnswer(event, key);
          return 'retry_delivery';
        }
      } else if (progress && type !== 'call.initiated') {
        // A terminal may beat the answer acknowledgment. Inhibit the exact
        // leg even when the original worker cannot complete its journal.
        if (type === 'call.hangup') await effects.stopReservedLeg(stopKey(event), seal('leg', event.legId));
        let restored;
        try {
          const terminal = ['call.hangup', 'call.conversation.created', 'call.conversation.ended'].includes(type);
          restored = await recover(key, event, terminal);
          if (delivery && ((type === 'call.playback.started' && !restored.state.playback)
            || (type === 'call.playback.ended' && restored.state.playback && !restored.state.playing)
            || (type === 'call.conversation.created' && !restored.state.start))) {
            restored = await awaitAcceptance(key, event, restored, received);
          }
        }
        catch (error) {
          // The normal path must reject a blocked or incomplete assignment.
          // Keep a signed hangup usable only for physical containment.
          if (type === 'call.hangup' && terminal?.recordContainment) {
            const containmentOnly = await terminal.recordContainment(progress, key, identity(event), {
              id, at, digest: seal('event', JSON.stringify(payload)),
            });
            if (!containmentOnly) return 'hold';
            // Only this persisted, exact-leg hangup can close an interrupted
            // Answer without an active route. It cannot settle an intake.
            return delivery ? 'contained' : 'stopped';
          }
          // A signed digit may beat the answer receipt. Inhibit only the
          // reserved leg so a delayed acknowledgment cannot permit playback.
          if (type === 'call.dtmf.received') await effects.stopReservedLeg(stopKey(event), seal('leg', event.legId));
          throw error;
        }
        if (delivery && !restored.state.gather && (type === 'call.dtmf.received' || type === 'call.gather.ended')) {
          // Keep the verified leg available for containment if the keypad
          // input is invalid or the Gather owner never confirms acceptance.
          plan = restored.plan;
          restored = await awaitAcceptance(key, event, restored, received);
        }
        // A caller can hang up after the verified answer but before playback.
        // The leg veto alone is not the signed terminal observation.
        if (!restored.state.playback && type !== 'call.dtmf.received' && type !== 'call.hangup') return 'hold';
        if (type === 'call.playback.ended' && !restored.state.playing) return 'hold';
        if (type === 'call.gather.ended' && !restored.state.gather) return 'hold';
        if (['call.conversation.created', 'call.conversation.ended'].includes(type)
          && !restored.state.start) return 'hold';
        plan = restored.plan;
      } else if (!saved) {
        check(type === 'call.initiated' && payload.direction === 'incoming');
        if (development) await t.requirePermit();
        if (terminal) await terminal.requireReady(progress);
        const original = progress && await tablet.recoverIncoming(payload.from, payload.to, at);
        const candidate = original ? original.plan : restore(ledger.lineVisit(lineKey(keySecret, payload.to)));
        if (original) {
          await effects.requireOpen(stopKey(event), key);
        } else {
          check(candidate.route.testCaller === payload.from && candidate.route.receivingLine === payload.to
            && at >= ledger.active(candidate));
          await verifyRoute(candidate);
        }
        if (watchdog) check(now() < at + watchdog.maxStepMs);
        if (original) voice.restoreAnswer(candidate, key, {
          visit: original.visit, prepared: original.prepared, identity: identity(event),
        }, () => {});
        else voice.bind(candidate, key, identity(event));
        plan = candidate;
      } else {
        check(saved.identity === identity(event));
        plan = restoreCall(key);
      }
      requireEndpoints(payload, plan);
      // Both ends of the measured interval must identify the same named,
      // non-overlay notice before a worker may persist or replay either.
      if (type === 'call.playback.started' || type === 'call.playback.ended') {
        check(payload.media_name === noticeMediaName && payload.overlay === false);
      }
      // A signed model observation can contradict the approved release.
      // Check before replay, while the original call can still be held.
      if (type === 'call.conversation.ended' && Object.hasOwn(payload, 'llm_model')) {
        check(payload.llm_model === t.model);
      }
      const prior = step(key, type);
      const stamp = { id: handoff && type === 'call.initiated' ? seal('init-id', id) : id,
        at, digest: seal('event', JSON.stringify(payload)) };
      if (prior) {
        check(prior.id === stamp.id && prior.at === at && prior.digest === stamp.digest);
        // No completed consent gather means there is no request to settle.
        if (type === 'call.hangup' && !step(key, 'call.gather.ended')) return 'replay';
        if (type === 'call.conversation.ended') await disconnect(event, key);
        if (['call.hangup', 'call.conversation.ended', 'call.conversation.created'].includes(type)
          && !step(key, 'blocked')) {
          if (terminal) return await terminal.observe(progress, key);
          const row = ledger.current(plan);
          if (!row?.status) return await settle(key, plan);
          const winner = await effects.verifyNotification(row);
          if (row.status !== 'pending') await submissionEvidence(row, config, winner, true);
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
            check(end && at > step(key, 'command.gather').at && at - end.at <= plan.route.keypadWindowMs);
          }
          put(key, type, stamp);
        });
        if (progress) await progress.save(key, 'digit', stamp);
        return 'observed';
      }
      if (type === 'call.hangup') {
        check(at >= step(key, 'call.initiated').at);
        put(key, type, { ...stamp, normal: payload.hangup_cause === 'normal_clearing' });
        if (progress) {
          await progress.save(key, 'hangup', step(key, type));
          if (terminal) {
            if (step(key, 'blocked') || !step(key, 'call.gather.ended')) return 'stopped';
            return await terminal.observe(progress, key);
          }
          await recover(key, event, true);
        }
        if (step(key, 'blocked') || !step(key, 'call.gather.ended')) return 'stopped';
        return await settle(key, plan);
      }
      if (type === 'call.conversation.ended' || type === 'call.conversation.created') {
        check(at >= step(key, 'command.ai_assistant_start').at && (!payload.assistant_id || payload.assistant_id === assistantId));
        const conversation = seal('conversation', identifier(payload.conversation_id, 'conversation'));
        const start = step(key, 'started');
        check(!start || start.conversation === conversation);
        if (type === 'call.conversation.ended') {
          put(key, type, { ...stamp, conversation });
          await Promise.all([inhibit(key), disconnect(event, key)]);
          if (progress) await progress.save(key, 'ended', step(key, type));
        } else {
          await verifyConversation(key, conversation, false, event);
          voice.transition(() => {
            check(!step(key, 'blocked'));
            put(key, type, { ...stamp, conversation });
            index?.save(key, event);
          });
          if (progress) await progress.save(key, 'created', { stamp: step(key, type),
            sessionId: event.sessionId, legId: event.legId, conversationId: payload.conversation_id });
        }
        if (terminal) return await terminal.observe(progress, key);
        if (progress) await recover(key, event, true);
        return await settle(key, plan);
      }
      usable(key, plan);
      if (type === 'call.initiated') {
        if (put(key, type, { ...stamp, identity: identity(event), release, visit: plan.route.visitKey })) {
          await command(event, 'answer');
        }
      } else if (type === 'call.answered') {
        check(at >= step(key, 'command.answer').at);
        if (put(key, type, stamp)) await command(event, 'playback_start');
      } else if (type === 'call.playback.started') {
        check(at >= step(key, 'command.playback_start').at);
        put(key, type, stamp);
        if (progress) await progress.save(key, 'playing', stamp);
      } else if (type === 'call.playback.ended') {
        check(payload.status === 'completed'
          && at - step(key, 'call.playback.started').at >= plan.route.noticeDurationMs);
        // Contenders for the same signed playback must bind identical
        // provider arguments. Only the command winner may dispatch them.
        const gatherId = progress ? seal('gather', key, release, plan.route.visitKey, id, at).slice(0, 40) : randomUUID();
        if (put(key, type, { ...stamp, gatherId })) await command(event, 'gather', { gather_id: gatherId });
      } else if (type === 'call.gather.ended') {
        if (put(key, type, stamp)) return await grant(event, key, plan);
      } else throw new Error('Unexpected call transition.');
      return 'observed';
    } catch (error) {
      // A duplicate owner must not interrupt the winner's physical call.
      if (error instanceof CommandTaken) return 'hold';
      // Only an empty first confirmation lookup can request a terminal
      // redelivery. A conflicting response, command or send stays held.
      if (delivery && error instanceof ConfirmationPending && plan && step(key, 'call.hangup')
        && ['call.hangup', 'call.conversation.ended'].includes(event.type)) {
        try {
          ledger.active(plan);
          const { mapping } = ledger.admissions(plan).find(key);
          await effects.requireUnclaimedRequest(mapping.operationKey, key);
          await verifySettlement(key, plan);
          if (progress) await progress.requireClear(key);
          ledger.active(plan);
          check(!step(key, 'blocked') && !step(key, 'request_claimed'));
          return 'retry_delivery';
        } catch { return 'hold'; }
      }
      // A short-lived lookup outage after disconnect is recoverable by exact
      // authenticated redelivery. It must never restart or resend a command.
      if ((error instanceof PendingRead || error instanceof EffectPending) && plan && step(key, 'call.hangup')) return 'hold';
      if (plan) {
        try {
          await Promise.all([block(key), inhibit(key), disconnect(event, key)]);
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
    // A creation callback can precede the command reply. A worker lost
    // between them must remain subject to the shorter start deadline.
    if (step(key, 'call.conversation.created') && step(key, 'started')) return end;
    const starting = step(key, 'starting');
    if (starting) return Math.min(end, starting.at + maxStepMs);
    const played = step(key, 'call.playback.ended');
    if (played) return Math.min(end, played.at + plan.route.keypadWindowMs);
    const playing = step(key, 'call.playback.started');
    if (playing) return Math.min(end, playing.at + plan.route.noticeDurationMs + maxStepMs);
    const answered = step(key, 'call.answered');
    return Math.min(end, (answered || init).at + maxStepMs);
  }

  async function requireMonitor(leg, key, plan) {
    if (!handoff) return;
    const playback = step(key, 'command.playback_start');
    const command = playback || step(key, 'command.answer');
    check(command && (playback || !step(key, 'call.answered')));
    await effects.requireMonitor({ visitKey: plan.route.visitKey, callKey: key, legRef: seal('leg', leg.legId),
      command, playing: Boolean(playback) });
  }

  // Without an accepted Answer we can only contain the original reserved
  // leg. Recompute the signed command binding, compare both durable owners
  // and fail if an assignment appeared while the carrier was being read.
  async function reservedDeadline(leg, key) {
    const { identity: original, initiatedAt, eventId, owner, binding, visitKey, revision } = watchTarget;
    check(key === watchTarget.key && identity(leg) === original && Number.isSafeInteger(initiatedAt)
      && initiatedAt <= now() && binding === seal('command', 'answer', key, original, visitKey, release,
        eventId, initiatedAt, '{}'));
    const command = await progress.command(visitKey, 'answer');
    check(command?.owner === owner && command.binding === binding);
    await effects.requireAnswerReservation({ visitKey, callKey: key, legRef: seal('leg', leg.legId) });
    check(await progress.load(progress.address(visitKey, revision), 'assigned') === null);
    return initiatedAt + watchdog.maxStepMs;
  }

  async function evaluate(leg) {
    if (progress) {
      const key = callKey(leg);
      if (watchTarget && !watchTarget.assigned) {
        await reservedDeadline(leg, key);
        return () => reservedDeadline(leg, key);
      }
      // Establish the stored session, leg and control binding before
      // asking the provider about this particular control handle.
      await originalAnswer(leg, key);
      return async bounds => {
        const { answer, legRef } = await originalAnswer(leg, key);
        if (await progress.load(key, 'hangup') || await progress.load(key, 'disconnect')) return null;
        // Intermediate playback or intake evidence can be incomplete.
        // It cannot extend the original independently verified call bound.
        if (watchTarget && now() >= answer.initiatedAt + bounds.maxCallMs) return 0;
        if (await progress.load(key, 'blocked')) return 0;
        let plan;
        try {
          if (development) await t.requirePermit();
          plan = await tablet.recoverAssignment(answer);
        } catch { return 0; } // Original ownership permits containment only.
        await progress.hydrate(key, plan, answer, legRef);
        await requireMonitor(leg, key, plan);
        try {
          await effects.requireOpen(stopKey(leg));
          const created = step(key, 'call.conversation.created');
          if (created) await verifyConversation(key, created.conversation, false);
        } catch { return 0; }
        return deadline(key, plan, bounds);
      };
    }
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
    const id = randomUUID();
    if (progress) {
      const key = callKey(leg);
      if (watchTarget && !watchTarget.assigned) check(now() >= await reservedDeadline(leg, key));
      else await originalAnswer(leg, key);
      if (await progress.load(key, 'hangup') || !await progress.save(key, 'disconnect', id)) return;
      // The monitor can be a new process after the original visit closed.
      // Its one-shot disconnect must survive loss of the local journal.
      const signal = AbortSignal.timeout(timeoutMs);
      await Promise.allSettled([effects.stopCall(stopKey(leg), key), progress.save(key, 'blocked', true),
        bounded(() => hangup(leg, id, signal), timeoutMs)]);
      return;
    }
    const { key } = owned(leg);
    const won = voice.transition(() => {
      if (step(key, 'call.hangup') || step(key, 'hangup')) return false;
      put(key, 'blocked', true);
      voice.block(key);
      return put(key, 'hangup', { id });
    });
    if (!won) return;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      await Promise.all([inhibit(key), bounded(() => hangup(leg, id, signal), timeoutMs)]);
    } catch { put(key, 'hangup_pending', true); }
  }

  const inspect = receiptOnly || t.watchdog === undefined ? undefined : wire.watchdog({
    settings: watchdog, connectionId, timeoutMs, now, evaluate, stop,
    // An empty worker cache cannot certify that every shared answer has
    // a signed terminal event. Hold until the full journal is reconciled.
    unresolved: progress ? () => !watchTarget?.ended && !watchTarget?.contained : voice.unresolved,
  });
  let tablet;
  if (t.tablet) {
    check(index);
    tablet = tabletReader({ config, ledger, plans, restore, verifyRoute: verifyCarrier, verifyConversation, step,
      refreshReceipt, verifyRequestCallback, recoverResult: progress && recoverResult, progress, mail });
  }
  // Only a readResult projection is available to the receipt worker. It may
  // persist a verified inbox observation, never bind a visit or drive a call.
  if (receiptOnly) return Object.freeze({ tablet: Object.freeze({ readResult: tablet.readResult }) });
  if (t.supervisor) return Object.freeze({ watchVisit: inspect => t.supervisor.watch(progress, inspect) });
  if (watchTarget) return Object.freeze({ async inspect() {
    // Closure requires a signed hangup for the assigned call or a separate
    // containment receipt for its original reservation. Absence alone holds.
    if (watchTarget.ended) await originalAnswer(null, watchTarget.key);
    return inspect();
  } });
  if (terminal?.run) return Object.freeze({ settleVisit: () => terminal.run(progress, reconcileTerminal) });
  return Object.freeze({ receive, tool, ...(inspect ? { inspect } : {}), ...(tablet ? { tablet } : {}),
    ...(recovery ? { reconcileTerminal } : {}) });
}

module.exports = { createTelnyxRuntime };
