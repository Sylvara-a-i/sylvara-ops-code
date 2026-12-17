'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { exact } = require('./evidence');
const { check } = require('./ledger');
const { createConversationReader } = require('./telnyx-conversation');

const stage = 'conversation_lookup';
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

// Only the authenticated creation event can supply the initial references.
// Keep the control handle, webhook body and turn history out of the index.
// A separate key protects the minimum needed to repeat the two private reads.
function createTelnyxCallIndex({ settings, voice, seal, step, callKey, identity, authorize, timeoutMs }) {
  exact(settings, ['key', 'get', 'readEvidence']);
  check(Buffer.isBuffer(settings.key) && settings.key.length === 32 && typeof settings.get === 'function');
  const key = Buffer.from(settings.key);
  const request = settings.get;
  const { readEvidence } = settings;
  check(typeof readEvidence === 'function' && readEvidence !== request);

  function project(event) {
    check(event.type === 'call.conversation.created');
    const { sessionId, legId, payload: { conversation_id: conversationId } } = event;
    check([sessionId, legId, conversationId].every(token));
    return { sessionId, legId, conversationId };
  }

  function context(id, owner) {
    const init = step(id, 'call.initiated');
    const starting = step(id, 'starting');
    check(init && starting && !step(id, 'blocked'));
    return Buffer.from(JSON.stringify(['demo-call-index/1', id, init.identity, init.visit, init.release,
      starting.admissionKey, owner]));
  }

  function validate(id, refs, initial) {
    check(id === callKey(refs) && !step(id, 'blocked'));
    const owner = voice.stepOwner(seal(stage, refs.conversationId));
    check((initial && !owner) || (owner?.callKey === id && owner.stage === stage));
    const conversation = seal('conversation', refs.conversationId);
    const created = step(id, 'call.conversation.created');
    const started = step(id, 'started');
    const ended = step(id, 'call.conversation.ended');
    // The signed creation event can race the assistant-start acknowledgment.
    // When both are available they must refer to the same conversation.
    check((initial || created) && (!created || created.conversation === conversation)
      && (!started || (started.conversation === conversation && started.admissionKey === step(id, 'starting').admissionKey))
      && (!ended || ended.conversation === conversation));
    return refs;
  }

  function load(id) {
    const row = voice.step(id, stage);
    check(row && row.observation.length <= 1024);
    const bytes = Buffer.from(row.observation, 'base64url');
    check(bytes.length > 28 && bytes.toString('base64url') === row.observation);
    const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decrypt.setAAD(context(id, row.seal));
    decrypt.setAuthTag(bytes.subarray(12, 28));
    const plain = Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]);
    const refs = JSON.parse(plain.toString('utf8'));
    check(row.seal === seal(stage, refs.conversationId));
    return validate(id, refs, false);
  }

  // Run inside the same immediate transaction as the signed creation stamp.
  // The existing UNIQUE seal reserves one conversation across every visit.
  // GCM authenticates the encrypted references and all associated ownership.
  function save(id, event) {
    const refs = validate(id, project(event), true);
    const owner = seal(stage, refs.conversationId);
    if (!voice.step(id, stage)) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(context(id, owner));
      const body = Buffer.concat([cipher.update(JSON.stringify(refs)), cipher.final()]);
      const encoded = Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
      check(voice.append(id, stage, encoded, owner));
    }
    check(isDeepStrictEqual(load(id), refs));
  }

  // No per-process cache. A restart must recover the original visit even
  // after its line has been reassigned. New references stay provisional
  // until the scoped GET and pinned assistant/version checks have passed.
  function read(ref, event) {
    async function lookup(id, signal) {
      let refs;
      try { refs = event ? validate(id, project(event), true) : load(id); }
      catch { return [null]; }
      const status = await authorize(id, refs, signal);
      if (signal.aborted) return [];
      if (status !== 'verified_active') return [null];
      try {
        if (event) validate(id, refs, true);
        else check(isDeepStrictEqual(load(id), refs));
      } catch { return [null]; }
      // Optional provider metadata can contradict a signed event, but it
      // cannot supply the original leg. Compare the control handle against
      // its existing seal without adding the handle to the durable index.
      function matchesCall(metadata) {
        if (Object.hasOwn(metadata, 'call_session_id') && metadata.call_session_id !== refs.sessionId) return false;
        if (Object.hasOwn(metadata, 'call_leg_id') && metadata.call_leg_id !== refs.legId) return false;
        if (!Object.hasOwn(metadata, 'call_control_id')) return true;
        const controlId = metadata.call_control_id;
        return typeof controlId === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(controlId)
          && identity({ sessionId: refs.sessionId, legId: refs.legId, controlId }) === step(id, 'call.initiated')?.identity;
      }
      return [{ callKey: id, conversationId: refs.conversationId, consentStatus: status, matchesCall }];
    }
    return createConversationReader({ lookup, request, readEvidence, timeoutMs })(ref);
  }

  return Object.freeze({ read, save });
}

module.exports = { createTelnyxCallIndex };
