'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('./ledger');

// These are projections of already verified events. No raw body, transcript,
// authentication header or control handle belongs in the shared store.
function progressCodec({ projectId, seal, release }) {
  const domain = 'demo-progress/1';
  const key = Buffer.from(seal(domain, 'encryption', projectId, release), 'hex');
  const address = (visit, revision) => 'call_' + seal(domain, 'visit', projectId, visit, revision);
  const aad = (call, stage, command) =>
    Buffer.from(JSON.stringify([domain, projectId, release, call, stage, command]));

  function open(call, stage, { command, content }) {
    const data = Buffer.from(content, 'base64url');
    check(data.length > 28 && data.length <= 5700 && data.toString('base64url') === content);
    const decrypt = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decrypt.setAAD(aad(call, stage, command));
    decrypt.setAuthTag(data.subarray(12, 28));
    const bytes = Buffer.concat([decrypt.update(data.subarray(28)), decrypt.final()]);
    return JSON.parse(bytes.toString('utf8'));
  }

  function encode(callKey, stage, value, command) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(callKey, stage, command ?? null));
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
  }

  return Object.freeze({ address, open, encode });
}

function createProgress({ effects, seal, release, step, put, voice, ledger, index, now, startParameters }) {
  const { address, open, encode } = progressCodec({ projectId: effects.projectId, seal, release });

  async function load(callKey, stage) {
    const row = await effects.readProgress({ callKey, stage });
    if (stage === 'blocked' && row?.sessionStopped === true) return true;
    return row === null ? null : open(callKey, stage, row);
  }

  function observation(callKey, rows, stage) {
    // Only an explicit null from a completed query means no observation.
    const row = rows[stage];
    if (row === null) return null;
    check(row?.command === null);
    const value = open(callKey, stage, row);
    check(value !== null);
    return value;
  }

  async function loadVisit(visitAddress) {
    const rows = await effects.readProgressBatch({ callKey: visitAddress, group: 'visit' });
    return {
      prepared: observation(visitAddress, rows, 'prepared'),
      assigned: observation(visitAddress, rows, 'assigned'),
    };
  }

  async function loadMail(callKey) {
    const rows = await effects.readProgressBatch({ callKey, group: 'mail' });
    return {
      claim: observation(callKey, rows, 'mail_claim'),
      result: observation(callKey, rows, 'mail_result'),
      inbox: observation(callKey, rows, 'mail_inbox'),
      office: observation(callKey, rows, 'mail_office'),
    };
  }

  // A single bounded read identifies a complete cohort. The worker still
  // has to hydrate and validate the original call before any business effect.
  async function terminal(callKey, expected) {
    const rows = await effects.readProgressBatch({ callKey, group: 'terminal' });
    const facts = ['created', 'ended', 'hangup', 'intake'].map(name => {
      const value = observation(callKey, rows, name);
      if (expected) check(same(value, expected[name]));
      return value;
    });
    if (facts.includes(null)) return null;
    check(facts[2].normal === true);
    return seal('terminal-cohort/1', callKey, release, JSON.stringify(facts));
  }

  async function save(callKey, stage, value, command, signal) {
    signal?.throwIfAborted();
    const content = encode(callKey, stage, value, command);
    const row = await effects.recordProgress({ callKey, stage, content, ...(command ? { command } : {}) }, signal);
    if (stage === 'blocked' && value === true && row?.sessionStopped === true) return;
    const winner = open(callKey, stage, row);
    if (stage === 'disconnect') return winner === value;
    check(same(winner, value) && same(row.command, command ?? null));
  }

  const stages = {
    playback: ['call.answered', 'playback_start'],
    gather: ['call.playback.ended', 'gather'],
    started: ['call.gather.ended', 'ai_assistant_start'],
  };

  // Only an acknowledged command, never a pending command row, advances
  // another worker. Tie the encrypted facts to the same immutable pair.
  async function accepted(call, stage, legRef, mapping) {
    const [name, action] = stages[stage];
    const init = step(call, 'call.initiated');
    const command = step(call, 'command.' + action);
    const facts = { event: step(call, name), command, acknowledgedAt: now() };
    if (stage === 'started') Object.assign(facts, {
      mapping, starting: step(call, 'starting'), started: step(call, 'started'),
    });
    await save(call, stage, facts, { visitKey: init.visit, legRef, binding: command.binding, owner: command.id });
  }

  function verifyCommand(call, plan, answer, legRef, stage, record) {
    if (record === null) return null;
    const facts = open(call, stage, record);
    const { event, command, acknowledgedAt } = facts;
    const [, action] = stages[stage];
    const params = stage === 'gather' ? { gather_id: event.gatherId }
      : stage === 'started' ? startParameters(plan, call) : {};
    check(same(record.command, { visitKey: answer.visit, legRef, binding: command.binding, owner: command.id })
      && command.binding === seal('command', action, call, answer.identity, answer.visit, release,
        event.id, event.at, JSON.stringify(params))
      && event.at >= answer.commandAt && command.at >= event.at && acknowledgedAt >= command.at
      && acknowledgedAt <= now());
    return facts;
  }

  async function requireClear(call) {
    check(await load(call, 'blocked') === null);
  }

  // A veto never grants access to intake. Only the immutable assignment
  // and admitted start are relevant, even if the tablet has moved on.
  async function requireWarningTarget(callKey, answer, legRef) {
    const record = await effects.readProgress({ callKey, stage: 'started' });
    if (record === null) {
      await effects.requireStartReservation({ callKey, legRef, visitKey: answer.visit });
      return;
    }
    const { command, acknowledgedAt, mapping, started, starting } = open(callKey, 'started', record);
    check(same(record.command, { visitKey: answer.visit, legRef, binding: command.binding, owner: command.id })
      && command.at >= answer.commandAt && acknowledgedAt >= command.at && acknowledgedAt <= now()
      && mapping.callKey === callKey && mapping.provider === 'telnyx' && mapping.carrierLegRef === legRef
      && mapping.admissionKey === starting.admissionKey && started.admissionKey === starting.admissionKey);
    await effects.verify('admission', answer.visit, mapping.admissionKey, null, mapping);
  }

  async function hydrate(call, plan, answer, legRef, closedAt, signal) {
    // Group only immutable observations. A concurrent Stop must still be
    // visible to the independent checks before restoring or acting on them.
    const [rows] = await Promise.all([
      effects.readProgressBatch({ callKey: call, group: 'call' }), requireClear(call),
    ]);
    signal?.throwIfAborted();
    const command = stage => verifyCommand(call, plan, answer, legRef, stage, rows[stage]);
    const [playback, gather, start] = ['playback', 'gather', 'started'].map(command);
    const [playing, digit, created, ended, hangup, intake] = ['playing', 'digit', 'created', 'ended', 'hangup', 'intake']
      .map(stage => observation(call, rows, stage));
    check(!playing || (playback && playing.at >= playback.command.at));
    check(!gather || (playing && gather.event.at - playing.at >= plan.route.noticeDurationMs));
    check(!digit || (gather && digit.at > gather.command.at));
    check(!start || (gather && start.event.at > gather.command.at
      && start.event.at - gather.event.at <= plan.route.keypadWindowMs));
    check(!(created || ended) || start);
    check(!intake || created);
    if (closedAt !== undefined) {
      // A signed terminal can arrive late. It cannot manufacture an
      // admission or extend the time in which the conversation ran.
      check(start && start.acknowledgedAt < closedAt
        && (!created || created.stamp.at < closedAt)
        && (!ended || ended.at <= closedAt) && (!hangup || hangup.at <= closedAt));
    }
    if (start) {
      const { mapping, started, starting } = start;
      check(mapping.callKey === call && mapping.provider === 'telnyx'
        && mapping.carrierLegRef === legRef && mapping.journeyId === plan.route.journeyId
        && mapping.authorizationId === plan.route.authorizationId
        && mapping.admissionKey === starting.admissionKey && started.admissionKey === starting.admissionKey
        && (!digit || (digit.at >= starting.pressedAt && digit.at <= starting.releasedAt))
        && (!created || created.stamp.conversation === started.conversation)
        && (!ended || ended.conversation === started.conversation));
      await effects.verify('admission', answer.visit, mapping.admissionKey, null, mapping);
    }
    await requireClear(call);
    signal?.throwIfAborted();
    const storeSteps = () => {
      put(call, 'call.initiated', { id: answer.eventId, at: answer.initiatedAt, digest: answer.eventDigest,
        identity: answer.identity, release, visit: answer.visit });
      put(call, 'command.answer', { id: answer.owner, binding: answer.binding, at: answer.commandAt });
      for (const [name, facts] of Object.entries({ playback, gather, started: start })) {
        const [event, action] = stages[name];
        if (facts) {
          put(call, event, facts.event);
          put(call, 'command.' + action, facts.command);
        } else check(!step(call, 'command.' + action));
      }
      for (const [name, value] of [['call.playback.started', playing], ['call.dtmf.received', digit],
        ['call.conversation.ended', ended], ['call.hangup', hangup], ['intake', intake]]) {
        if (value) put(call, name, value);
        else check(!step(call, name));
      }
      if (start) {
        put(call, 'starting', start.starting);
        put(call, 'started', start.started);
      }
      if (created) {
        put(call, 'call.conversation.created', created.stamp);
        index.save(call, { type: 'call.conversation.created', sessionId: created.sessionId, legId: created.legId,
          payload: { conversation_id: created.conversationId } });
      } else check(!step(call, 'call.conversation.created'));
      check(!step(call, 'blocked'));
    };
    if (closedAt === undefined) voice.restoreAnswer(plan, call, answer, storeSteps);
    else voice.restoreClosed(plan, call, answer, closedAt, start.mapping, storeSteps);
    if (start) {
      const store = ledger.admissions(plan);
      if (closedAt === undefined && !store.find(call)) store.claim(start.mapping);
      check(same(store.find(call)?.mapping, start.mapping));
    }
    return { playback, playing, gather, start, created, ended, hangup, intake };
  }

  return Object.freeze({ address, load, loadVisit, loadMail, terminal, save, requireClear, requireWarningTarget, accepted, hydrate,
    ...(typeof effects.readTerminalCommand === 'function' ? { command: effects.readTerminalCommand } : {}) });
}

module.exports = { createProgress, progressCodec };
