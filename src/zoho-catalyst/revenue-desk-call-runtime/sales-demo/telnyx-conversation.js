'use strict';

const { check } = require('./ledger');
const { bounded } = require('../launch-catch-handoff');

// The host resolves the provider reference from its authenticated call index.
// Never use a conversation ID supplied by the assistant's intake tool. The
// private lookup must include the current, revocable permission observation.
function createConversationReader({ lookup, request, timeoutMs }) {
  check(typeof lookup === 'function' && typeof request === 'function'
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  return async function readConversation({ callKey, terminal }) {
    check(typeof callKey === 'string' && /^call_[a-f0-9]{64}$/.test(callKey) && typeof terminal === 'boolean');
    const signal = AbortSignal.timeout(timeoutMs);
    const bindings = await bounded(() => lookup(callKey, signal), timeoutMs);
    if (!Array.isArray(bindings) || bindings.length !== 1) return bindings?.length === 0 ? [] : [null];
    const binding = bindings[0];
    const id = binding?.conversationId;
    if (binding?.callKey !== callKey || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)
      || binding.consentStatus !== 'verified_active') return [null];
    const path = '/v2/ai/conversations/' + id + (terminal ? '/quality' : '');
    const response = await bounded(() => request({ method: 'GET', path, signal }), timeoutMs);
    if (response?.status !== 200) return [];
    const row = response.body?.data;
    const metadata = terminal ? row : row?.metadata;
    if ((terminal ? row?.conversation_id : row?.id) !== id || !metadata?.assistant_version_id
      || !metadata.assistant_id || (terminal && (!row.ended_at || !Number.isSafeInteger(row.duration_ms)))) return [null];
    // duration_ms is the voice conversation measurement. Never substitute
    // rounded, carrier or pre-consent time, or derive a fee from this read.
    return [{ callKey, conversationId: id, assistantId: metadata.assistant_id,
      assistantVersionId: metadata.assistant_version_id, consentStatus: binding.consentStatus,
      ...(terminal ? { status: 'ended', aiDurationMs: row.duration_ms } : { status: 'observed' }) }];
  };
}

module.exports = { createConversationReader };
