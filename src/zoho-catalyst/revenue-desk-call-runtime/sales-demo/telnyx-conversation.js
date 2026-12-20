'use strict';

const { check } = require('./ledger');
const { bounded } = require('../launch-catch-handoff');

// The host resolves the provider reference from its authenticated call index.
// Never use a conversation ID supplied by the assistant's intake tool. The
// private lookup must include the current, revocable permission observation.
function createConversationReader({ lookup, request, readEvidence, timeoutMs }) {
  check(typeof lookup === 'function' && typeof request === 'function'
    && typeof readEvidence === 'function' && readEvidence !== request && readEvidence !== lookup
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  return async function readConversation({ callKey, terminal }) {
    check(typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey) && typeof terminal === 'boolean');
    const end = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const bindings = await bounded(() => lookup(callKey, signal), timeoutMs);
    if (!Array.isArray(bindings) || bindings.length !== 1) return bindings?.length === 0 ? [] : [null];
    const binding = bindings[0];
    const id = binding?.conversationId;
    if (binding?.callKey !== callKey || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)
      || binding.consentStatus !== 'verified_active' || typeof binding.matchesCall !== 'function') return [null];
    const path = '/v2/ai/conversations/' + id;
    signal.throwIfAborted();
    if (performance.now() >= end) return [];
    const response = await bounded(() => request({ method: 'GET', path, signal, end }), timeoutMs);
    if (response?.status !== 200 || signal.aborted || performance.now() >= end) return [];
    const row = response.body?.data;
    if (row?.id !== id || !row.metadata?.assistant_id || binding.matchesCall(row.metadata) !== true || response.body.error
      || (response.body.errors != null && (!Array.isArray(response.body.errors) || response.body.errors.length))) return [null];

    // Telnyx records the handling version at conversation start. Missing
    // metadata can mean an unresolved version. Require it to corroborate
    // the separate per-call observation, never as proof on its own.
    const version = row.metadata.assistant_version_id;
    if (typeof version !== 'string' || !version.length) return [null];
    const ref = Object.freeze({ callKey, conversationId: id, terminal });
    const proof = await bounded(() => readEvidence(ref, signal), timeoutMs);
    if (signal.aborted || performance.now() >= end || (Array.isArray(proof) && !proof.length)) return [];
    if (!Array.isArray(proof) || proof.length !== 1) return [null];
    const [observed] = proof;
    if (observed?.callKey !== callKey || observed.conversationId !== id
      || observed.assistantId !== row.metadata.assistant_id || version !== observed.assistantVersionId
      || observed.status !== (terminal ? 'ended' : 'observed')
      || (terminal && (!Number.isSafeInteger(observed.aiDurationMs) || observed.aiDurationMs <= 0))) return [null];
    return [{ callKey, conversationId: id, assistantId: observed.assistantId,
      assistantVersionId: observed.assistantVersionId, consentStatus: binding.consentStatus,
      status: observed.status, ...(terminal ? { aiDurationMs: observed.aiDurationMs } : {}) }];
  };
}

module.exports = { createConversationReader };
