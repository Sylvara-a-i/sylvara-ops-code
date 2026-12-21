'use strict';

const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { e164, identifier, integer, isPlainObject, unixMillis } =
  require('../functions/revenue_desk_call_gateway/lib/validation');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { receptionistTemplate } = require('./telnyx-template');
const { parseTelnyxJson } = require('./telnyx-wire');
const { callbackUrls } = require('./telnyx-callbacks');

const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const segment = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const empty = s => s == null || s === '';
const noItems = list => list == null || (Array.isArray(list) && list.length === 0);
const noFields = fields => fields == null || (isPlainObject(fields) && Object.keys(fields).length === 0);

function time(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  check(new Date(ms).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z'));
  return ms;
}

// Produce a private review pin from independently obtained resource bodies.
// Fingerprint the entire configuration, including nested tools and private
// instructions, without returning it or retaining the number or voicemail PIN.
function routeConfigurationDigest(keySecret, resources) {
  const defaults = Object.hasOwn(resources, 'texml');
  exact(resources, ['number', 'voice', 'voicemail', 'application', 'media', 'assistant', 'version', 'canary',
    ...(defaults ? ['texml'] : [])]);
  const { external_pin, ...number } = resources.number;
  const ordered = JSON.stringify({ ...resources, number, voicemail: { enabled: resources.voicemail.enabled } },
    (_, value) => isPlainObject(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return keyedDigest(keySecret, defaults ? 'telnyx-demo-route-config/3' : 'telnyx-demo-route-config/2', [ordered]);
}

function validateApproval(a, ref, accountRef, now, mode) {
  check(isPlainObject(a) && a.mode === mode && a.status === 'verified_active'
    && a.accountRef === accountRef && a.routeId === ref.routeId && a.visitKey === ref.visitKey
    && unixMillis(a.observedAt, 'observation') <= now && unixMillis(a.expiresAt, 'expiry') > now
    && a.expiresAt - a.observedAt <= 15 * 60_000 && unixMillis(a.modifiedAt, 'revision') <= a.observedAt
    && segment(a.numberId) && segment(a.connectionId) && segment(a.assistantId) && segment(a.assistantVersionId)
    && typeof a.noticeMediaName === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(a.noticeMediaName)
    && digest(a.configurationDigest) && digest(a.noticeSha256) && a.noticeBytesVerified === true
    && a.immutableRelease === true && a.canaryDisabled === true && a.preConsentMediaIsolated === true
    && a.autoAnswerAgent === false && a.fallback === false && a.crossCallMemory === false
    && a.toolAuthVerified === true && a.withdrawalVerified === true && a.testCallerVerified === true
    && a.templateDigest === receptionistTemplate(a.model).digest);
  integer(a.maxCallSeconds, 'duration', 1, 3600);
  identifier(a.noticeVersion, 'notice');
  check(e164(a.testCaller, 'tester') !== e164(a.receivingLine, 'line') && /^\+1\d{10}$/.test(a.receivingLine));
  check(a.webhookUrl === callbackUrls(new URL(a.webhookUrl).origin).event);
}

// Telnyx substitutes only referenced variables. Unknown names can be left
// unresolved or sourced from SIP headers. Allow non-identifying system values
// but never a caller number, call-control ID or arbitrary extra visit input.
function publicSystemVariable(name) {
  if (/^telnyx_(?:conversation_channel|current_(?:time|time_of_day|date|weekday|month|day|year))$/.test(name)) return true;
  const zoned = /^telnyx_current_time(?:_of_day)?_([A-Za-z0-9_+/-]+)$/.exec(name);
  const formatted = /^telnyx_current_time\s*\|\s*date:\s*"[^"{}]+"(?:\s*,\s*"([A-Za-z0-9_+/-]+)")?$/.exec(name);
  if (!zoned && !formatted) return false;
  const timeZone = (zoned || formatted)[1];
  if (timeZone) new Intl.DateTimeFormat('en', { timeZone }); // Unknown zones leave a literal placeholder.
  return true;
}

function validatePersonalization(row, variables, webhook) {
  const referenced = new Set();
  function collect(text) {
    check(typeof text === 'string' && !/visit_ref/i.test(text));
    const rest = text.replace(/\{\{([^{}]+)\}\}/g, (token, expression, offset) => {
      check(text[offset - 1] !== '{' && text[offset + token.length] !== '}');
      const name = expression.trim();
      if (variables.includes(name)) referenced.add(name);
      else check(publicSystemVariable(name));
      return '';
    });
    check(!rest.includes('{{') && !rest.includes('}}'));
  }
  collect(row.greeting);
  check(referenced.has('company_name'));
  collect(row.instructions);
  check(variables.every(name => referenced.has(name)));
  // A tool can speak filler messages as well as supply model descriptions.
  // Only the already verified, server-injected preset may carry the reference.
  function checkText(value) {
    if (value === webhook.preset_body_fields || value === webhook.headers) return;
    if (typeof value === 'string') collect(value);
    else if (value && typeof value === 'object') {
      for (const field of Object.values(value)) checkText(field);
    }
  }
  // A filler message must not satisfy a missing instruction above.
  checkText([row.description, row.voice_settings, row.telephony_settings.voicemail_detection, row.tools]);
}

// Use the same admission profile when preparing the private create body
// and checking both provider reads. Two missing values can compare equal.
function validateCallProfile(row, template, tool) {
  const hook = tool.webhook;
  const voice = row.voice_settings;
  const stt = row.transcription;
  const stop = row.tools.find(item => item.type === 'hangup');
  // Publishing private instructions is a separate switch from tracing.
  check(row.observability_settings.prompt_sync === 'disabled'
    && !/^Bearer \{\{#integration_secret\}\}sk-/i.test(hook.headers[0].value));
  const duration = integer(row.telephony_settings.time_limit_secs, 'assistant duration', 30, 3600);
  integer(tool.timeout_ms, 'intake timeout', 1, duration * 1000);
  check(row.model === template.model && (template.candidate === 'primary'
    ? segment(row.llm_api_key_ref) && !/^sk-/i.test(row.llm_api_key_ref)
    : empty(row.llm_api_key_ref)));
  check(typeof voice?.voice === 'string' && /^Telnyx\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,128}$/.test(voice.voice)
    && empty(voice.api_key_ref) && noItems(voice.language_voices)
    && ['deepgram/flux', 'distil-whisper/distil-large-v2'].includes(stt?.model)
    && stt.language === 'en' && empty(stt.api_key_ref)
    && isPlainObject(stop?.hangup) && noItems(row.tool_ids));
  if (template.candidate === 'primary') {
    check(hook.headers[0].value !== 'Bearer {{#integration_secret}}' + row.llm_api_key_ref + '{{/integration_secret}}');
  }
  validatePersonalization(row, template.identity.businessVariables, hook);
}

function validateAssistant(row, a) {
  const t = row.telephony_settings;
  const profile = row.messaging_settings?.default_messaging_profile_id;
  // Telnyx can create both defaults even when no number was assigned.
  // Never let a provider response choose the additional read targets.
  if (a.isolatedDefaults) {
    check(profile === a.isolatedDefaults.messagingProfileId && t?.default_texml_app_id === a.isolatedDefaults.texmlAppId);
  } else check(empty(profile) && empty(t?.default_texml_app_id));
  check(row.id === a.assistantId && row.version_id === a.assistantVersionId && row.model === a.model
    && typeof row.instructions === 'string' && row.instructions.trim()
    && isDeepStrictEqual(row.enabled_features, ['telephony'])
    && row.external_llm == null && row.fallback_config == null && row.conversation_flow == null
    && noItems(row.transcription?.fallback_models) && row.transcription?.challenger == null
    && empty(row.dynamic_variables_webhook_url) && noFields(row.dynamic_variables)
    && noItems(row.mcp_servers) && noItems(row.a2a_agents) && noItems(row.integrations)
    && noItems(row.related_mission_ids) && empty(row.insight_settings?.insight_group_id)
    && (row.websocket_settings == null || row.websocket_settings.enabled === false)
    && (row.delegation_settings == null || row.delegation_settings.enabled === false)
    // Tool response logs have a separate lifetime from conversation history.
    && row.privacy_settings?.data_retention === false && row.privacy_settings.pii_redaction === 'redact'
    && row.post_conversation_settings?.enabled === false
    && row.observability_settings?.status === 'disabled' && t?.recording_settings?.enabled === false
    // Only Call Control gathers the consent digit, before assistant start.
    // The speech-only assistant must never receive keypad input by default.
    && t.disable_dtmf === true
    && t.supports_unauthenticated_web_calls === false
    && empty(t.fallback_destination) && t.send_message_history_updates === false
    && t.send_conversation_message_events === false && t.conversation_ended_full_history === false);
  integer(t.time_limit_secs, 'assistant duration', 1, a.maxCallSeconds);

  // A library tool can change independently of the reviewed assistant.
  check(Array.isArray(row.tools) && row.tools.length === 2 && row.tools.every(tool => tool.shared === false)
    && row.tools.some(tool => tool.type === 'hangup'));
  const tool = row.tools.find(item => item.type === 'webhook');
  const hook = tool?.webhook;
  const template = receptionistTemplate(a.model);
  const expected = template.finalTool.webhook;
  check(hook?.name === expected.name && hook.method === expected.method
    // The assistant must wait for the final intake response before moving on.
    && (!Object.hasOwn(hook, 'async') || hook.async === false)
    && typeof hook.description === 'string' && hook.description.trim().length > 0
    && hook.url === callbackUrls(new URL(a.webhookUrl).origin).tool
    && noFields(hook.query_parameters) && noFields(hook.path_parameters) && noFields(hook.preset_query_params)
    && isDeepStrictEqual(hook.preset_body_fields, expected.preset_body_fields)
    && isDeepStrictEqual(hook.body_parameters, expected.body_parameters)
    && Array.isArray(hook.headers) && hook.headers.length === 1
    && hook.headers[0].name === 'Authorization' && typeof hook.headers[0].value === 'string'
    && /^Bearer \{\{#integration_secret\}\}[a-zA-Z0-9_-]{1,128}\{\{\/integration_secret\}\}$/.test(hook.headers[0].value));
  if (a.mode !== 'development_receipt_v04' && a.mode !== 'development_alias_v04') {
    validateCallProfile(row, template, tool);
  }
  return tool;
}

function validateResources(resources, a, keySecret) {
  const { number, voice, voicemail, application, media, assistant, version, canary } = resources;
  if (a.isolatedDefaults) validateIsolatedApplication(a, resources.texml);
  check(number.record_type === 'phone_number' && number.id === a.numberId && number.status === 'active'
    && number.phone_number === a.receivingLine && number.phone_number_type === 'local'
    && number.country_iso_alpha2 === 'US' && number.connection_id === a.connectionId
    && number.call_forwarding_enabled === false && number.call_recording_enabled === false
    && number.inbound_call_screening === 'disabled' && empty(number.messaging_profile_id)
    && time(number.updated_at) <= a.observedAt);
  check(voice.record_type === 'voice_settings' && voice.id === a.numberId && voice.connection_id === a.connectionId
    && voice.call_forwarding?.call_forwarding_enabled === false && empty(voice.call_forwarding.forwards_to)
    && voice.call_recording?.inbound_call_recording_enabled === false && voice.inbound_call_screening === 'disabled'
    && empty(voice.translated_number) && voicemail.enabled === false);
  if (a.mode === 'development_assignment_v04' || a.mode === 'development_voice_v04') {
    // The voice GET can omit the number. Its ID and connection must still
    // match above, and any echoed number must agree with the inventory.
    // A pinned digest alone could approve a different billing or lookup setting.
    check((!Object.hasOwn(voice, 'phone_number') || voice.phone_number === number.phone_number)
      && voice.usage_payment_method === 'pay-per-minute'
      && number.caller_id_name_enabled === false && voice.caller_id_name_enabled === false);
  }
  check(application.record_type === 'call_control_application' && application.id === a.connectionId
    && application.active === true && time(application.updated_at) === a.modifiedAt
    && application.webhook_event_url === a.webhookUrl && application.webhook_api_version === '2'
    && empty(application.webhook_event_failover_url) && application.inbound?.channel_limit === 1
    && empty(application.inbound.sip_subdomain)
    && empty(application.outbound?.outbound_voice_profile_id)
    && application.redact_dtmf_debug_logging === true && application.first_command_timeout === true);
  const initial = integer(application.first_command_timeout_secs, 'initial timeout', 1, a.maxCallSeconds);
  const intake = validateAssistant(assistant, a);
  validateAssistant(version, a);
  // First command and HTTP delivery use separate carrier timers. Require
  // explicit headroom for new calls, leaving prior receipt reviews intact.
  if (a.mode !== 'development_receipt_v04' && a.mode !== 'development_alias_v04') {
    const webhook = integer(application.webhook_timeout_secs, 'webhook timeout', 1, 30);
    // The synchronous assistant tool has its own timeout in milliseconds.
    // Both complete tool definitions must also match below.
    check(!Object.hasOwn(intake.webhook, 'timeout_ms'));
    const toolMs = integer(intake.timeout_ms, 'intake timeout', 1, a.maxCallSeconds * 1000);
    integer(a.intakeReplyBudgetMs, 'intake reply budget', 1, toolMs - 1);
    integer(a.firstCommandBudgetMs, 'first command budget', 1, initial * 1000 - 1);
    integer(a.eventReplyBudgetMs, 'event reply budget', 1, webhook * 1000 - 1);
  }
  // Named playback only supports WAV and MP3. A media name can be an
  // arbitrary label, so also require the separately reviewed notice bytes.
  check(media.media_name === a.noticeMediaName && typeof media.content_type === 'string'
    && ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3'].includes(media.content_type.toLowerCase())
    && time(media.updated_at) <= a.observedAt
    && (media.expires_at === null || time(media.expires_at) > a.expiresAt));
  // The digest pins both reads but could pin a contradictory pair. Compare
  // the effective speech and call settings, ignoring labels and timestamps.
  // Both tools are unique by type. Their response order is immaterial.
  const tool = (row, type) => {
    const value = row.tools.find(item => item.type === type);
    // Omitted and explicitly false are both the synchronous contract.
    return type === 'webhook' ? { ...value, webhook: { async: false, ...value.webhook } } : value;
  };
  const settings = ['instructions', 'greeting', 'llm_api_key_ref', 'voice_settings', 'transcription',
    'interruption_settings', 'telephony_settings', 'privacy_settings'];
  check(settings.every(key => isDeepStrictEqual(assistant[key], version[key]))
    && ['webhook', 'hangup'].every(type => isDeepStrictEqual(tool(assistant, type), tool(version, type))));
  // Caller-specific or default rules can override the main version even
  // when both assistant reads match. Only an explicit empty list qualifies.
  exact(canary, ['assistant_id', 'rules', 'created_at', 'updated_at']);
  check(canary.assistant_id === a.assistantId && Array.isArray(canary.rules) && canary.rules.length === 0);
  const updatedAt = time(canary.updated_at);
  check(time(canary.created_at) <= updatedAt && updatedAt <= a.observedAt);
  check(routeConfigurationDigest(keySecret, resources) === a.configurationDigest);
  return Object.freeze({ status: a.status, visitKey: a.visitKey, connectionId: application.id,
    receivingLine: number.phone_number, testCaller: a.testCaller, webhookUrl: application.webhook_event_url,
    modifiedAt: time(application.updated_at), noticeMediaName: media.media_name, noticeVersion: a.noticeVersion,
    assistantId: assistant.id, assistantVersionId: assistant.version_id, model: assistant.model,
    templateDigest: a.templateDigest, immutableRelease: a.immutableRelease, autoAnswerAgent: a.autoAnswerAgent,
    fallback: a.fallback, recording: assistant.telephony_settings.recording_settings.enabled,
    retention: assistant.privacy_settings.data_retention, crossCallMemory: a.crossCallMemory,
    preConsentMediaIsolated: a.preConsentMediaIsolated });
}

// Only the fixed route queries and scoped readers below can construct paths.
// Never hand the underlying authenticated transport to the voice adapters.
function managedReader(connection, accountRef, now) {
  const { connectionId, fetch, expiresAt } = connection;
  check(segment(connectionId) && typeof fetch === 'function' && fetch !== globalThis.fetch);
  function current() {
    check(connection.enabled === true && connection.environment === 'Development'
      && connection.accountRef === accountRef && connection.connectionId === connectionId
      && connection.fetch === fetch && connection.expiresAt === expiresAt
      && connection.readOnly === true && connection.retries === 0
      && unixMillis(now(), 'time') < unixMillis(expiresAt, 'expiry'));
  }
  current();
  async function get({ method, path, signal, end }) {
    current();
    signal.throwIfAborted();
    check(method === 'GET' && (end === undefined || performance.now() < end));
    const url = 'https://api.telnyx.com' + path;
    const response = await connection.fetch(url, { method: 'GET', redirect: 'error',
      headers: { accept: 'application/json' }, cache: 'no-store', signal, ...(end === undefined ? {} : { end }) });
    const reader = response?.body?.getReader();
    try {
      check(reader && response.status === 200 && !response.redirected
        && (!response.url || response.url === url)
        && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''));
      const chunks = [];
      let size = 0;
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        check(value instanceof Uint8Array && value.byteLength > 0);
        size += value.byteLength;
        check(size <= 256 * 1024);
        chunks.push(value);
      }
      signal.throwIfAborted();
      current();
      const body = parseTelnyxJson(Buffer.concat(chunks));
      check(end === undefined || performance.now() < end);
      check(isPlainObject(body) && noItems(body.errors) && body.error == null);
      return { accountRef, status: 200, body };
    } finally {
      if (reader) void reader.cancel().catch(() => {});
    }
  }
  return { get, current };
}

/**
 * Host supplies a private GET-only client restricted to one Telnyx account,
 * with bounded JSON replies, no redirects and no retries. readApproval must
 * authenticate one independent, revocable visit grant. GETs cannot establish
 * a pre-start version lock, media isolation, a notice hash or a caller's assent.
 */
function createTelnyxRouteReader(options) {
  return routeReader(options, 'offline_synthetic_v04');
}

// The verifier and connection share this exact allowlist. The optional
// assignment lists never require reading the messaging profile's secrets.
function routePaths(a) {
  check([a.numberId, a.connectionId, a.assistantId, a.assistantVersionId].every(segment)
    && typeof a.noticeMediaName === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(a.noticeMediaName));
  const number = 'phone_numbers/' + a.numberId;
  const assistant = 'ai/assistants/' + a.assistantId;
  // Filtering by number could hide a second number on this application.
  const numbers = id => 'phone_numbers?' + new URLSearchParams({ 'filter[connection_id]': id });
  const paths = [numbers(a.connectionId), number + '/voice', number + '/voicemail',
    'call_control_applications/' + a.connectionId, 'media/' + a.noticeMediaName,
    assistant + '?fetch_dynamic_variables_from_webhook=false',
    assistant + '/versions/' + a.assistantVersionId + '?include_mcp_servers=true',
    assistant + '/canary-deploys'];
  if (Object.hasOwn(a, 'isolatedDefaults')) {
    exact(a.isolatedDefaults, ['texmlAppId', 'messagingProfileId', 'alternateIngressExcluded']);
    const { texmlAppId, messagingProfileId, alternateIngressExcluded } = a.isolatedDefaults;
    check(alternateIngressExcluded === true && typeof texmlAppId === 'string'
      && /^[1-9][0-9]{0,19}$/.test(texmlAppId) && texmlAppId !== a.connectionId
      && typeof messagingProfileId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(messagingProfileId));
    const profile = 'messaging_profiles/' + messagingProfileId;
    paths.push('texml_applications/' + texmlAppId, numbers(texmlAppId),
      profile + '/phone_numbers', profile + '/short_codes');
  }
  return paths;
}

function isolatedApplication([application, lines, phones, codes]) {
  // An inactive flag alone cannot establish that no number is attached.
  // Require current, exhaustive empty inventories on every pass.
  for (const page of [lines, phones, codes]) {
    check(Array.isArray(page.data) && page.data.length === 0 && page.meta?.page_number === 1
      && page.meta.total_results === 0 && [0, 1].includes(page.meta.total_pages));
  }
  return application.data;
}

function validateIsolatedApplication(a, t) {
  check(t?.record_type === 'texml_application' && t.id === a.isolatedDefaults.texmlAppId
    && t.active === false && isPlainObject(t.inbound) && empty(t.inbound.sip_subdomain)
    && isPlainObject(t.outbound) && empty(t.outbound.outbound_voice_profile_id)
    && empty(t.voice_fallback_url) && time(t.updated_at) <= a.observedAt);
}

function routeReader({ accountRef, keySecret, request, connection, readApproval, now, timeoutMs }, mode) {
  identifier(accountRef, 'account reference');
  integer(timeoutMs, 'timeout', 1, 5000);
  let managed;
  if (connection !== undefined) {
    check(connection && request === undefined && typeof now === 'function');
    managed = managedReader(connection, accountRef, now);
    request = managed.get;
  }
  check(typeof keySecret === 'string' && keySecret.length >= 32 && typeof now === 'function'
    && typeof request === 'function' && typeof readApproval === 'function' && request !== readApproval);

  // A voice reader belongs to one callback. A later route check in that
  // callback cannot silently adopt a replacement visit, grant or release.
  let voiceGrant;
  async function inspect(input, signal, end) {
    exact(input, ['routeId', 'visitKey']);
    check(digest(input.visitKey));
    const ref = Object.freeze({ routeId: identifier(input.routeId, 'route'), visitKey: input.visitKey });
    async function approval(deadline, until) {
      deadline.throwIfAborted();
      managed?.current();
      const rows = mode === 'offline_synthetic_v04'
        ? await readApproval(ref, deadline) : await readApproval(ref, deadline, until);
      managed?.current();
      deadline.throwIfAborted();
      check(Array.isArray(rows) && rows.length === 1);
      const a = structuredClone(rows[0]);
      validateApproval(a, ref, accountRef, unixMillis(now(), 'time'), mode);
      if (mode === 'development_voice_v04') {
        check(callbackUrls(new URL(a.webhookUrl).origin).catalyst);
        voiceGrant ??= a;
        check(isDeepStrictEqual(voiceGrant, a));
      }
      return a;
    }
    const a = await approval(signal, end);
    async function get(path) {
      signal.throwIfAborted();
      check(performance.now() < end);
      const response = await request({ method: 'GET', path: '/v2/' + path, signal });
      signal.throwIfAborted();
      check(performance.now() < end);
      const body = response?.body;
      check(response?.accountRef === accountRef && response.status === 200 && isPlainObject(body)
        && noItems(body.errors) && body.error == null);
      return structuredClone(body);
    }
    const [numbers, voice, voicemail, application, media, assistant, version, canary, ...defaults] =
      await Promise.all(routePaths(a).map(get));
    check(numbers.meta?.page_number === 1 && numbers.meta.total_pages === 1 && numbers.meta.total_results === 1
      && Array.isArray(numbers.data) && numbers.data.length === 1);
    const result = validateResources({ number: numbers.data[0], voice: voice.data, voicemail: voicemail.data,
      application: application.data, media: media.data, assistant, version, canary,
      ...(a.isolatedDefaults ? { texml: isolatedApplication(defaults) } : {}) }, a, keySecret);
    async function recheckApproval(deadline) {
      const until = deadline === signal ? end : performance.now() + timeoutMs;
      check(performance.now() < until);
      check(isDeepStrictEqual(a, await approval(deadline, until)));
      check(performance.now() < until);
    }
    await recheckApproval(signal);
    if (mode === 'development_voice_v04') {
      return [Object.freeze({ result, approvalUntil: a.expiresAt, recheckApproval,
        firstCommandBudgetMs: a.firstCommandBudgetMs, eventReplyBudgetMs: a.eventReplyBudgetMs,
        intakeReplyBudgetMs: a.intakeReplyBudgetMs })];
    }
    if (mode === 'development_receipt_v04' || mode === 'development_assignment_v04'
      || mode === 'development_alias_v04') {
      return [Object.freeze({ result, approvalUntil: a.expiresAt, recheckApproval })];
    }
    return [result];
  }

  return async function readRoute(input, parent) {
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
    // A stalled event loop can resume a promise before the timeout fires.
    const end = performance.now() + timeoutMs;
    try {
      const rows = await bounded(() => inspect(input, signal, end), timeoutMs);
      signal.throwIfAborted();
      check(performance.now() < end);
      return rows;
    } catch { return []; }
    finally { controller.abort(); }
  };
}

// An assignment needs the line and release only. It must not need a
// conversation index, caller evidence, monitor or call command permission.
function accountRoute({ telnyx, keySecret, now, timeoutMs }, mode, independent) {
  const { readback, connectionId, assistantId, assistantVersionId } = telnyx;
  exact(readback, ['connection', 'accountRef', 'readApproval']);
  const { connection, accountRef, readApproval } = readback;
  const roles = [connection?.fetch, readApproval, ...independent];
  check(roles.every(fn => typeof fn === 'function') && new Set(roles).size === roles.length
    && [connectionId, assistantId, assistantVersionId].every(segment));
  const client = managedReader(connection, accountRef, now);
  function current() {
    client.current();
    check(telnyx.readback === readback && readback.connection === connection
      && readback.accountRef === accountRef && readback.readApproval === readApproval
      && telnyx.connectionId === connectionId && telnyx.assistantId === assistantId
      && telnyx.assistantVersionId === assistantVersionId);
  }
  // Consent, revision and approval reads can finish after revocation. Keep
  // the same pinned connection throughout, including the last command check.
  function guarded(read) {
    return async (ref, signal, ...args) => {
      current();
      const rows = await read(ref, signal, ...args);
      current();
      return rows;
    };
  }
  const readRoute = routeReader({ accountRef, keySecret, now, timeoutMs, request: client.get,
    readApproval: guarded(async (ref, signal, ...args) => {
      const rows = await readApproval(ref, signal, ...args);
      check(Array.isArray(rows) && rows.length === 1 && rows[0]?.connectionId === connectionId
        && rows[0].assistantId === assistantId && rows[0].assistantVersionId === assistantVersionId);
      return rows;
    }) }, mode);
  return { current, readRoute, client, guarded };
}

function bindAssignmentReadback(settings, insertAssignment) {
  const { current, readRoute } = accountRoute(settings, 'development_assignment_v04',
    [settings.telnyx.tablet.readApproval, insertAssignment]);
  return Object.freeze({ current, readRoute });
}

function accountReaders(settings, mode, independent) {
  const { telnyx } = settings;
  const { callIndex } = telnyx;
  exact(callIndex, ['key', 'readEvidence']);
  const { current, readRoute, client, guarded } = accountRoute(settings, mode,
    [telnyx.readConsent, callIndex.readEvidence, ...independent]);
  function scoped(allowed) {
    return ({ method, path, signal, end }) => {
      const until = Math.min(end ?? Infinity, performance.now() + settings.timeoutMs);
      current();
      check(typeof path === 'string' && allowed(path) && performance.now() < until);
      return client.get({ method, path, signal, end: until });
    };
  }
  return { current, scoped, readRoute, readConsent: guarded(telnyx.readConsent),
    callIndex: { key: callIndex.key, readEvidence: guarded(callIndex.readEvidence),
      get: scoped(path => /^\/v2\/ai\/conversations\/[a-zA-Z0-9_-]{1,128}$/.test(path)) } };
}

function bindReceiptReadback(settings, readCandidate) {
  const { telnyx, readConfirmation } = settings;
  const roles = [readConfirmation, telnyx.tablet.readApproval];
  // A display approval must never qualify a callback writer. The listener's
  // key reader must also be separate from every route and evidence reader.
  const listener = readCandidate !== undefined;
  if (listener) roles.push(readCandidate);
  const mode = listener ? 'development_alias_v04' : 'development_receipt_v04';
  const { current, readRoute, readConsent, callIndex } = accountReaders(settings, mode, roles);
  return Object.freeze({ current, readRoute, readConsent, callIndex, expiresAt: telnyx.readback.connection.expiresAt });
}

function watchdogReader(scoped, connectionId) {
  return scoped(path => path === '/v2/connections/' + connectionId + '/active_calls'
    || /^\/v2\/calls\/(?:[a-zA-Z0-9_-]|%3A){1,512}$/.test(path));
}

function callAction(path) {
  check(typeof path === 'string');
  const action = /^\/v2\/calls\/(?:[a-zA-Z0-9_-]|%3A){1,512}\/actions\/(answer|playback_start|gather|ai_assistant_start|hangup)$/.exec(path)?.[1];
  check(action);
  return action;
}

// The private host binds a fresh reader for each signed event. Only the
// runtime owns the leg and command claim. The sender rechecks the original
// approval again after any asynchronous credential lookup, before dispatch.
function bindVoiceReadback(settings) {
  // The host binds once per callback before it reads the HTTP body. Count
  // that time even if the wall clock stalls during grant or worker checks.
  const started = performance.now();
  const { callbackStarted = started } = settings;
  check(Number.isFinite(callbackStarted) && callbackStarted >= 0 && callbackStarted <= started);
  const { telnyx, mode, now, timeoutMs, readConfirmation } = settings;
  const { connectionId, request, watchdog, tablet } = telnyx;
  check(mode === 'development_voice_v04' && settings.mailReaderOnly === undefined
    && !Object.hasOwn(telnyx, 'readRoute') && !Object.hasOwn(telnyx, 'readConversation'));
  exact(watchdog, ['maxStepMs', 'maxCallMs']);
  const account = accountReaders(settings, mode, [request, readConfirmation, tablet.readApproval]);
  const openedAt = unixMillis(now(), 'time');
  let initiatedAt;
  let grant;
  let held = false;
  function current() {
    account.current();
    check(!held && settings.mode === mode && settings.telnyx === telnyx && telnyx.request === request
      && (!grant || unixMillis(now(), 'time') < grant.approvalUntil));
  }
  function requireAnswerWindow(at) {
    current();
    const observed = unixMillis(now(), 'time');
    check(grant && Number.isSafeInteger(at) && at >= 0 && at <= observed && openedAt <= observed);
    // The signed initiation includes delivery delay before the callback.
    // Neither a repeated route read nor a newer timestamp can buy more time.
    initiatedAt ??= at;
    check(at === initiatedAt && observed - at < grant.firstCommandBudgetMs
      && Math.max(0, openedAt - at) + (performance.now() - started) < grant.firstCommandBudgetMs);
  }
  // The entry starts this clock before SDK binding and the body read. A
  // route refresh cannot restart it. Private settlement of a closed visit
  // has no current route approval and cannot supply a callback deadline.
  let pickupUntil;
  function replyDeadline(tool, cutoff) {
    if (!grant) return null;
    // A missing or expired reply grant cannot contradict an intake that
    // was already saved. The original worker verifies its own permissions.
    try { current(); } catch { return null; }
    if (cutoff !== undefined) pickupUntil = Math.min(pickupUntil ?? cutoff, cutoff);
    const deadline = callbackStarted + (tool ? grant.intakeReplyBudgetMs : grant.eventReplyBudgetMs);
    return Math.min(deadline, pickupUntil ?? deadline);
  }
  function replyStatus(tool) {
    const deadline = replyDeadline(tool);
    if (!Number.isFinite(deadline)) return 409;
    if (performance.now() < deadline) return 200;
    // Only a signed event with a pending worker pickup can request redelivery.
    return !tool && pickupUntil !== undefined ? 503 : 409;
  }
  async function readRoute(ref, signal) {
    try {
      current();
      const rows = await account.readRoute(ref, signal);
      check(rows.length === 1);
      grant ??= rows[0];
      current();
      return [rows[0].result];
    } catch {
      held = true;
      return [];
    }
  }
  async function send({ method, path, body, signal }, beforePost) {
    check(method === 'POST' && typeof path === 'string' && signal instanceof AbortSignal && !signal.aborted);
    const action = callAction(path);
    check(isPlainObject(body));
    const packet = { method, path, body: structuredClone(body), signal };
    // Withdrawal must not strand a verified live leg. The runtime has
    // already consumed the exclusive disconnect claim for this hangup.
    if (action === 'hangup') return request(packet, async () => {});
    async function recheck() {
      const controller = new AbortController();
      const deadline = AbortSignal.any([controller.signal, signal]);
      try {
        current();
        check(grant);
        await bounded(() => grant.recheckApproval(deadline), timeoutMs);
        deadline.throwIfAborted();
        current();
        if (action === 'answer') requireAnswerWindow(initiatedAt);
      } catch {
        held = true;
        throw new Error('Voice approval unavailable.');
      } finally { controller.abort(); }
    }
    await recheck();
    signal.throwIfAborted();
    current();
    return request(packet, recheck, beforePost);
  }
  return Object.freeze({ current, requireAnswerWindow, replyDeadline, replyStatus, readRoute, readConsent: account.readConsent,
    callIndex: Object.freeze(account.callIndex), request: send,
    // A withdrawn route prohibits new work. Only the independent GET
    // permission is needed to confirm a live leg for containment.
    watchdog: Object.freeze({ ...watchdog, requireCurrent: account.current,
      get: watchdogReader(account.scoped, connectionId) }) });
}

function bindTelnyxReadback(settings) {
  const { telnyx, mode, mailReaderOnly } = settings;
  check(mode === 'offline_synthetic_v04' && mailReaderOnly === undefined
    && !Object.hasOwn(telnyx, 'readRoute') && !Object.hasOwn(telnyx, 'readConversation'));
  const { readback, callIndex, watchdog, ...worker } = telnyx;
  exact(watchdog, ['maxStepMs', 'maxCallMs']);
  const { connectionId, request } = worker;
  const { current, scoped, ...readers } = accountReaders(settings, mode, [request]);
  worker.request = input => {
    check(input.method === 'POST');
    // The signed command handler still owns the leg. Losing read access
    // must not suppress its one-shot containment command.
    if (!/^\/v2\/calls\/(?:[a-zA-Z0-9_-]|%3A){1,512}\/actions\/hangup$/.test(input.path)) current();
    return request(input);
  };
  worker.watchdog = { ...watchdog, requireCurrent: current, get: watchdogReader(scoped, connectionId) };
  return { ...worker, ...readers };
}

module.exports = { bindTelnyxReadback, bindReceiptReadback, bindAssignmentReadback, bindVoiceReadback,
  createTelnyxRouteReader, routeConfigurationDigest, routePaths, callAction, validateCallProfile, validateResources };
