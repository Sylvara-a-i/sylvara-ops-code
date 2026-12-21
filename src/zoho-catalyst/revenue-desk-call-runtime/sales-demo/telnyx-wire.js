'use strict';

const { createPublicKey, KeyObject, verify: verifySignature } = require('node:crypto');
const { check } = require('./ledger');
const { createWatchdog } = require('./telnyx-watchdog');
const { exact, line, companyPattern, hoursPattern, servicePattern, zipPattern } = require('./evidence');

const eventFields = {
  'call.initiated': ['direction', 'state'],
  'call.answered': ['state'],
  'call.playback.started': ['media_name', 'overlay'],
  'call.playback.ended': ['media_name', 'overlay', 'status'],
  'call.dtmf.received': ['digit'],
  'call.gather.ended': ['digits', 'gather_id', 'status'],
  'call.conversation.created': ['assistant_id', 'conversation_id'],
  'call.conversation.start_failed': ['assistant_id', 'reason'],
  'call.conversation.ended': ['assistant_id', 'conversation_id', 'llm_model'],
  'call.hangup': ['hangup_cause', 'sip_hangup_cause', 'hangup_source', 'start_time', 'end_time'],
};

function token(value, max = 128) {
  check(/^[A-Za-z0-9_-]+$/.test(line(value, max)));
  return value;
}

function base64(value, length) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 512);
  const bytes = Buffer.from(value, 'base64');
  check(bytes.toString('base64') === value && (length === undefined || bytes.length === length));
  return bytes;
}

function verificationKey(key) {
  if (key instanceof KeyObject) {
    check(key.type === 'public' && key.asymmetricKeyType === 'ed25519');
    return key;
  }
  // The portal exports the 32 raw Ed25519 bytes, without an SPKI header.
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'),
    base64(key, 32)]), format: 'der', type: 'spki' });
}

function parseTelnyxJson(raw) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  let members = 0;
  const parsed = JSON.parse(text, function count(key, value) {
    if (!Array.isArray(this)) members++;
    return value;
  });
  // Count includes JSON.parse's synthetic root. Duplicate names, including
  // escaped equivalents, would have disappeared before the reviver ran.
  check(members === text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length);
  return parsed;
}

function readEvent(raw) {
  const { data } = parseTelnyxJson(raw);
  const { id, event_type: type, occurred_at: occurredAt, payload: source } = data;
  check(data.record_type === 'event' && typeof type === 'string' && Object.hasOwn(eventFields, type));
  check(typeof occurredAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(occurredAt));
  const at = Date.parse(occurredAt);
  check(Number.isSafeInteger(at) && new Date(at).toISOString().slice(0, 19) === occurredAt.slice(0, 19));
  const controlId = line(source.call_control_id, 512);
  check(/^[A-Za-z0-9:_-]+$/.test(controlId));

  // Conversation events may contain the entire message history. Only pass
  // scalar call evidence to the state machine, never the envelope or turns.
  const payload = { connection_id: token(source.connection_id) };
  for (const field of ['from', 'to', 'client_state', ...eventFields[type]]) {
    if (!Object.hasOwn(source, field) || source[field] === null) continue;
    // A URL conflicts with our named recording. Preserve the signed leg for
    // the existing refusal and hangup path without forwarding either source.
    if (field === 'media_name' && source.media_url != null) continue;
    const value = source[field];
    check(field === 'overlay' ? typeof value === 'boolean' : typeof value === 'string' && value.length <= 512);
    payload[field] = value;
  }
  return Object.freeze({ id: token(id), type, at, sessionId: token(source.call_session_id),
    legId: token(source.call_leg_id), controlId, payload: Object.freeze(payload) });
}

function assistantVariables(input) {
  exact(input, ['company_name', 'services', 'business_hours', 'service_area', 'trade', 'visit_ref']);
  const values = { ...input };
  // The visit projection joins selected services and ZIP codes with ", ".
  const services = line(values.services, 16 * 48 + 15 * 2).split(', ');
  const area = line(values.service_area, 32 * 5 + 31 * 2).split(', ');
  check(companyPattern.test(line(values.company_name, 96))
    && hoursPattern.test(line(values.business_hours, 120))
    && services.length <= 16 && services.every(s => servicePattern.test(s))
    && area.length <= 32 && area.every(s => zipPattern.test(s))
    && ['plumbing', 'hvac', 'garage_door'].includes(values.trade)
    && /^[a-f0-9]{64}$/.test(line(values.visit_ref, 64)));
  return values;
}

/**
 * No transport, route or credential is installed here. The trusted owner
 * verifies the visit, connection, consent sequence and durable command claim.
 * Its managed request must target the Telnyx API only, with retries disabled.
 */
function createTelnyxWire(options) {
  exact(options, ['publicKey', 'request', 'assistantId', 'assistantVersionId', 'noticeMediaName',
    ...(Object.hasOwn(options, 'now') ? ['now'] : [])]);
  const { request, assistantId, assistantVersionId, noticeMediaName, now = Date.now } = options;
  const key = verificationKey(options.publicKey);
  token(assistantId);
  token(assistantVersionId);
  check(typeof request === 'function' && typeof now === 'function'
    && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(line(noticeMediaName, 128)));
  const authenticated = new WeakSet();

  // Telnyx signs both Call Control events and assistant tool requests.
  // Verify the exact bytes once. Only events can be command triggers.
  function signedBody({ body, headers }, limit) {
    check(Buffer.isBuffer(body) && body.length > 0 && body.length <= limit && headers instanceof Headers);
    const timestamp = headers.get('telnyx-timestamp');
    const signature = base64(headers.get('telnyx-signature-ed25519'), 64);
    const current = now();
    check(Number.isSafeInteger(current) && /^\d{10}$/.test(timestamp)
      && Math.abs(Math.floor(current / 1000) - Number(timestamp)) <= 300);
    const raw = Buffer.from(body);
    check(verifySignature(null, Buffer.concat([Buffer.from(timestamp + '|'), raw]), key, signature));
    return { raw, timestamp, current };
  }

  function verifyTool(input) {
    try {
      const { raw } = signedBody(input, 4096);
      return { body: raw, headers: input.headers };
    } catch { throw new Error('Telnyx tool rejected.'); }
  }

  function verify(input) {
    try {
      const { raw, timestamp, current } = signedBody(input, 256 * 1024);
      const event = readEvent(raw);
      check(event.at <= current && event.at < (Number(timestamp) + 1) * 1000);
      authenticated.add(event);
      return event;
    } catch {
      // JSON and provider errors may include fragments of a private payload.
      throw new Error('Telnyx event rejected.');
    }
  }

  // A monitor receives a short-lived leg reference only after the dedicated
  // connection, current call status and prior signed identity all agree.
  // This entry cannot issue any command except hangup.
  function monitoredHangup(leg, commandId, signal) {
    check(typeof leg.controlId === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(leg.controlId));
    return dispatch(leg, 'hangup', commandId, { signal });
  }

  async function command(event, action, commandId, params = {}, beforePost) {
    check(authenticated.has(event));
    return dispatch(event, action, commandId, params, beforePost);
  }

  async function dispatch(event, action, commandId, params, beforePost) {
    const { signal, client_state: state, ...args } = params;
    check(signal === undefined || (signal instanceof AbortSignal && !signal.aborted));
    const body = { command_id: token(commandId) };
    if (state !== undefined) {
      base64(state);
      body.client_state = state;
    }
    switch (action) {
      case 'answer':
        check(event.type === 'call.initiated' && event.payload.direction === 'incoming');
        exact(args, []);
        break;
      case 'hangup':
        exact(args, []);
        break;
      case 'playback_start':
        check(event.type === 'call.answered');
        exact(args, Object.hasOwn(args, 'media_name') ? ['media_name'] : []);
        check(!Object.hasOwn(args, 'media_name') || args.media_name === noticeMediaName);
        Object.assign(body, { media_name: noticeMediaName, target_legs: 'self', loop: 1, overlay: false });
        break;
      case 'gather':
        check(event.type === 'call.playback.ended' && event.payload.status === 'completed'
          && event.payload.media_name === noticeMediaName && event.payload.overlay === false);
        exact(args, ['gather_id']);
        // Preserve wrong and repeated keys for rejection, including '#'.
        // The carrier still needs independent proof against early/buffered input.
        Object.assign(body, { gather_id: token(args.gather_id, 40), minimum_digits: 1, maximum_digits: 2,
          valid_digits: '0123456789#*', terminating_digit: '', initial_timeout_millis: 5000,
          inter_digit_timeout_millis: 1000, timeout_millis: 6000 });
        break;
      case 'ai_assistant_start':
        check(event.type === 'call.gather.ended' && event.payload.status === 'valid' && event.payload.digits === '1');
        token(event.payload.gather_id, 40);
        exact(args, ['assistant_id', 'assistant_version_id', 'dynamic_variables']);
        // Telnyx selects by assistant.id. The owner must independently verify
        // the active deployment before start and the used revision after.
        check(args.assistant_id === assistantId && args.assistant_version_id === assistantVersionId);
        body.assistant = { id: assistantId, dynamic_variables: assistantVariables(args.dynamic_variables) };
        body.send_message_history_updates = false;
        break;
      default:
        throw new Error('Telnyx command rejected.');
    }
    const path = '/v2/calls/' + encodeURIComponent(event.controlId) + '/actions/' + action;
    try {
      const packet = { method: 'POST', path, body, signal };
      const result = await (beforePost ? request(packet, beforePost) : request(packet));
      const data = result?.body?.data;
      check(!signal?.aborted && result?.status === 200 && data?.result === 'ok');
      return action === 'ai_assistant_start'
        ? { result: 'ok', conversation_id: token(data.conversation_id) } : { result: 'ok' };
    } catch {
      // Transport failure can follow a successful effect. Never issue a retry.
      throw new Error('Telnyx command outcome unknown.');
    }
  }

  function watchdog(options) {
    return createWatchdog({ ...options, stop: leg => options.stop(leg, monitoredHangup) });
  }
  return Object.freeze({ verify, verifyTool, command, watchdog });
}

module.exports = { createTelnyxWire, parseTelnyxJson };
