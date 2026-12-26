'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact, line } = require('../sales-demo/evidence');
const { HEX } = require('../sales-demo/visit-journal');
const { fields } = require('../sales-demo/telnyx-intake');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');

const verified = new WeakSet();
const requiredMedia = 'srtp';
const sidebandEventLimit = 4096;
const hints = new Set(['x-sylvara-link', 'call-id']);
const argumentsList = [...fields, 'revision', 'terminal'];

function token(value) {
  check(/^[A-Za-z0-9_-]+$/.test(line(value, 192)));
  return value;
}

function webhookKey(secret) {
  check(typeof secret === 'string' && secret.startsWith('whsec_') && secret.length <= 96);
  const key = Buffer.from(secret.slice(6), 'base64');
  check(key.length >= 24 && key.length <= 64 && key.toString('base64') === secret.slice(6));
  return key;
}

function signed(raw, headers, secret, now) {
  check(Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= 65536 && headers instanceof Headers);
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type')));
  const webhookId = token(headers.get('webhook-id'));
  const timestamp = headers.get('webhook-timestamp');
  check(/^\d{10}$/.test(timestamp) && Math.abs(now - Number(timestamp)) <= 300);
  const key = webhookKey(secret);
  const bytes = Buffer.from(raw);
  const expected = createHmac('sha256', key).update(webhookId + '.' + timestamp + '.').update(bytes).digest();
  // Standard Webhooks v1 signs the exact bytes. During rotation multiple
  // signatures can share one header, separated by spaces.
  const signatures = line(headers.get('webhook-signature'), 1024).split(' ');
  check(signatures.every(value => /^v1,[A-Za-z0-9+/]{43}=$/.test(value)));
  check(signatures.some(value => {
    const candidate = Buffer.from(value.slice(3), 'base64');
    return candidate.toString('base64') === value.slice(3) && timingSafeEqual(expected, candidate);
  }));
  return { bytes, webhookId, timestamp: Number(timestamp) };
}

/** Authenticate a Live project delivery. SIP headers are lookup hints only. */
function verifyIncoming({ rawBody, headers, webhookSecret, nowMs = Date.now() }) {
  try {
    check(Number.isSafeInteger(nowMs));
    const now = Math.floor(nowMs / 1000);
    const { bytes, webhookId, timestamp } = signed(rawBody, headers, webhookSecret, now);
    const { type, object, id, created_at: createdAt, data } = parseUniqueJson(bytes);
    // The carrier URI requests encryption. Only the signed SDP result on
    // this session attests negotiation. Missing and future values hold.
    check((object === undefined || object === 'event') && type === 'live.transport.incoming' && data.type === 'sip'
      && Object.hasOwn(data, 'sip_media_security') && data.sip_media_security === requiredMedia
      && Number.isSafeInteger(createdAt) && createdAt <= Math.min(now, timestamp) && now - createdAt <= 300
      && Array.isArray(data.sip_headers) && data.sip_headers.length <= 128);
    const sessionId = token(data.session_id);
    check(sessionId.startsWith('live_') && sessionId.length > 5);
    const sipHeaders = [];
    for (const header of data.sip_headers) {
      const name = line(header.name, 96).toLowerCase();
      if (!hints.has(name)) continue;
      check(!sipHeaders.some(entry => entry.name === name));
      sipHeaders.push(Object.freeze({ name, value: line(header.value, 512) }));
    }
    const incoming = Object.freeze({ sessionId, webhookId, mediaSecurity: data.sip_media_security,
      eventId: token(id), createdAt, sipHeaders: Object.freeze(sipHeaders) });
    verified.add(incoming);
    return incoming;
  } catch { return null; } // Neither parse errors nor provider bodies are safe to log.
}

function consumeIncoming(incoming) {
  check(verified.delete(incoming));
  return incoming.sessionId;
}

function tool(name, names) {
  const properties = Object.fromEntries(names.map(key => [key, {
    type: key === 'revision' ? 'integer'
      : ['callback_confirmed', 'sensitive_data_detected', 'terminal'].includes(key) ? 'boolean' : 'string',
  }]));
  return { type: 'function', name, strict: true,
    parameters: { type: 'object', additionalProperties: false, properties, required: [...names] } };
}

// Preserve the original wire payload and release fingerprint when absent.
// Never infer a maximum or inherit a project tier for an opted-in visit.
function backendPolicy(policy) {
  if (!Object.hasOwn(policy, 'backendMaxOutputTokens') && !Object.hasOwn(policy, 'backendServiceTier')) return {};
  const { backendMaxOutputTokens, backendServiceTier } = policy;
  check(Number.isSafeInteger(backendMaxOutputTokens) && backendMaxOutputTokens >= 16
    && backendServiceTier === 'default');
  return { backendMaxOutputTokens, backendServiceTier };
}

function configuration(policy) {
  const { enabled, instructions, voice, backendModel, backendInstructions } = policy;
  const { backendMaxOutputTokens, backendServiceTier } = backendPolicy(policy);
  check(enabled === true && /^[a-z][a-z0-9_-]*$/.test(line(voice, 48))
    && /^[a-z0-9][a-z0-9._-]*$/.test(line(backendModel, 96)));
  for (const text of [instructions, backendInstructions]) {
    check(typeof text === 'string' && text.trim() && !text.includes('\0') && Buffer.byteLength(text) <= 65536);
  }
  return { type: 'live', model: 'gpt-live-1.2', instructions, store: false, audio: { output: { voice } },
    delegation: { type: 'responses', responses: { model: backendModel, instructions: backendInstructions,
      ...(backendServiceTier && { service_tier: backendServiceTier, max_output_tokens: backendMaxOutputTokens }),
      include_input_audio: false, parallel_tool_calls: false, tool_choice: 'auto',
      tools: [tool('submit_intake', argumentsList), tool('withdraw_consent', [])] } } };
}

// Both hosts attest the same policy on this release's private channel.
// The independently provisioned random link key stays off the wire payload.
function policyDigest({ policy, project, expiresAt, maxCallSeconds, link, release }) {
  exact(link, ['url', 'credential']);
  check(typeof release === 'string' && HEX.test(release) && typeof link.url === 'string'
    && typeof link.credential === 'string' && HEX.test(link.credential) && release !== link.credential);
  const key = Buffer.from(link.credential, 'hex');
  try {
    // Both hosts must defer intake until the matching backend response completes.
    return createHmac('sha256', key).update('direct-voice/live-policy/4\0')
      .update(JSON.stringify([release, link.url, requiredMedia, project, expiresAt, maxCallSeconds, configuration(policy),
        ...(policy.captureTranscript === true ? ['fictional_qa'] : []),
        ...(policy.handsetCheck === true ? ['handset_qa'] : [])]))
      .digest('hex');
  } finally { key.fill(0); }
}

// Both snapshots can omit these documented false defaults. The original
// accept must explicitly disable each one, and an explicit null is invalid.
function matchesDisabled(actual, expected, name) {
  return Object.hasOwn(expected, name) && expected[name] === false
    && (!Object.hasOwn(actual, name) || actual[name] === false);
}

function matchesBackend(actual, expected, phase) {
  // A created event can precede the effective settings. Only tolerate
  // omission there. Final evidence is required on every counted response.
  return !!actual && ['model', 'service_tier', 'max_output_tokens'].every(name =>
    (phase === 'created' && !Object.hasOwn(actual, name)) || actual[name] === expected[name]);
}

function matchesSession(actual, sessionId, expected, phase = 'start') {
  const backend = actual?.delegation?.responses;
  const planned = expected.delegation.responses;
  // Missing tier or limit blocks startup. At close these two fields have a
  // separate cost hold. Keep all existing safety checks at both boundaries.
  return actual?.id === sessionId && actual.status === 'active' && actual.model === expected.model
    && actual.instructions === expected.instructions && matchesDisabled(actual, expected, 'store')
    && actual.audio?.output?.voice === expected.audio.output.voice
    && (!Object.hasOwn(actual, 'input') || isDeepStrictEqual(actual.input, []))
    && (!Object.hasOwn(actual, 'triggers') || isDeepStrictEqual(actual.triggers, []))
    && actual.delegation?.type === 'responses' && backend?.model === planned.model
    && (phase === 'close' || !planned.service_tier || matchesBackend(backend, planned))
    && backend.instructions === planned.instructions && matchesDisabled(backend, planned, 'include_input_audio')
    && backend.parallel_tool_calls === false && backend.tool_choice === 'auto'
    && isDeepStrictEqual(backend.tools, planned.tools);
}

function parseFrame(raw) {
  check((typeof raw === 'string' || Buffer.isBuffer(raw)) && Buffer.byteLength(raw) <= 256 * 1024);
  return parseUniqueJson(Buffer.from(raw));
}

// Cache reads and writes are disjoint subsets of input. A missing counter
// means the supplier cost needs reconciliation, never an observed zero.
function verifyBackendTokens(totals) {
  const fields = ['inputTokens', 'outputTokens'];
  const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens,
    cacheWrite30mTokens, cacheWrite12hTokens } = totals;
  if (cachedInputTokens !== undefined) fields.push('cachedInputTokens');
  if (cacheWriteTokens !== undefined) {
    check(cachedInputTokens !== undefined);
    fields.push('cacheWriteTokens');
  }
  if (cacheWrite30mTokens !== undefined || cacheWrite12hTokens !== undefined) {
    check(cacheWriteTokens !== undefined && cacheWrite30mTokens + cacheWrite12hTokens === cacheWriteTokens);
    fields.push('cacheWrite30mTokens', 'cacheWrite12hTokens');
  }
  exact(totals, fields);
  check(Object.values(totals).every(x => Number.isSafeInteger(x) && x >= 0)
    && Number.isSafeInteger(inputTokens + outputTokens)
    && (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0) <= inputTokens);
}

function responseTokens(usage) {
  const { input_tokens: inputTokens, output_tokens: outputTokens, input_tokens_details: details } = usage;
  const base = { inputTokens, outputTokens };
  verifyBackendTokens(base);
  check(usage.total_tokens === inputTokens + outputTokens);
  if (!details) return base;
  const counts = { ...base, cachedInputTokens: details.cached_tokens };
  if (Object.hasOwn(details, 'cache_write_tokens')) counts.cacheWriteTokens = details.cache_write_tokens;
  if (Object.hasOwn(details, 'cache_write_tokens_details')) {
    counts.cacheWrite30mTokens = details.cache_write_tokens_details?.ttl_30m_tokens;
    counts.cacheWrite12hTokens = details.cache_write_tokens_details?.ttl_12h_tokens;
  }
  // Malformed optional pricing data must not lose a confirmed caller request.
  try { verifyBackendTokens(counts); } catch { return base; }
  return counts;
}

function toolArguments({ name, arguments: raw, status }) {
  check(status === 'completed' && typeof raw === 'string' && Buffer.byteLength(raw) <= 4096);
  const args = parseFrame(raw);
  if (name === 'withdraw_consent') {
    exact(args, []);
  } else {
    check(name === 'submit_intake');
    exact(args, argumentsList);
    check(Number.isSafeInteger(args.revision) && args.revision > 0 && typeof args.terminal === 'boolean'
      && typeof args.callback_confirmed === 'boolean' && args.sensitive_data_detected === false);
    for (const key of fields) {
      if (!['callback_confirmed', 'sensitive_data_detected'].includes(key)) line(args[key], 240);
    }
  }
  return Object.freeze(args);
}

module.exports = { verifyIncoming, consumeIncoming, backendPolicy, configuration, policyDigest,
  matchesSession, matchesBackend, sidebandEventLimit, parseFrame,
  toolArguments, responseTokens, verifyBackendTokens, token, webhookKey, requiredMedia };
