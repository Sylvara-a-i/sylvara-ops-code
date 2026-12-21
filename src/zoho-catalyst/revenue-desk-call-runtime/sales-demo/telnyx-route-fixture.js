'use strict';

const { createTelnyxRouteReader, routeConfigurationDigest } = require('./telnyx-route');
const { receptionistTemplate, finalIntakeTool } = require('./telnyx-template');
const { company, NOW, keySecret } = require('./demo-fixture');
const { preparePlan } = require('./evidence');

const template = receptionistTemplate('openai/gpt-5.4-mini');
const accountRef = 'demo-synthetic';
const canaryPath = '/v2/ai/assistants/agent/canary-deploys';

function routeFixture({ route = preparePlan(company('a'), keySecret).route,
  connectionId = 'app', noticeMediaName = 'notice.wav', mode = 'offline_synthetic_v04' } = {}) {
  const ref = { routeId: route.routeId, visitKey: route.visitKey };
  const updated_at = new Date(route.routeModifiedAt).toISOString();
  const tool = finalIntakeTool({ model: template.model, origin: new URL(route.inboundWebhookUrl).origin,
    description: 'Synthetic intake fixture', integrationSecretName: 'fixture', timeoutMs: 5000 });
  const agent = {
    id: 'agent', version_id: 'release-7', model: template.model,
    llm_api_key_ref: 'synthetic_model', voice_settings: { voice: 'Telnyx.KokoroTTS.af_heart' },
    transcription: { model: 'deepgram/flux', language: 'en' },
    greeting: 'Synthetic greeting for {{company_name}}.',
    instructions: 'Synthetic fixture: {{trade}}, {{services}}, {{business_hours}}, {{service_area}}.',
    enabled_features: ['telephony'], telephony_settings: { supports_unauthenticated_web_calls: false, disable_dtmf: true,
      time_limit_secs: 60, recording_settings: { enabled: false }, send_message_history_updates: false,
      send_conversation_message_events: false, conversation_ended_full_history: false },
    post_conversation_settings: { enabled: false }, privacy_settings: { data_retention: false, pii_redaction: 'redact' },
    observability_settings: { status: 'disabled', prompt_sync: 'disabled' },
    tools: [{ type: 'hangup', hangup: {}, shared: false }, { ...structuredClone(tool), shared: false }],
  };
  const resources = {
    number: { record_type: 'phone_number', id: 'number', status: 'active', phone_number: route.receivingLine,
      caller_id_name_enabled: false,
      country_iso_alpha2: 'US', phone_number_type: 'local', connection_id: connectionId, updated_at,
      call_forwarding_enabled: false, call_recording_enabled: false, inbound_call_screening: 'disabled' },
    voice: { record_type: 'voice_settings', id: 'number', connection_id: connectionId, inbound_call_screening: 'disabled',
      caller_id_name_enabled: false, usage_payment_method: 'pay-per-minute',
      call_forwarding: { call_forwarding_enabled: false }, call_recording: { inbound_call_recording_enabled: false } },
    voicemail: { enabled: false },
    application: { record_type: 'call_control_application', id: connectionId, active: true, updated_at,
      webhook_event_url: route.inboundWebhookUrl, webhook_api_version: '2', webhook_event_failover_url: null,
      inbound: { channel_limit: 1 }, first_command_timeout: true, first_command_timeout_secs: 5,
      webhook_timeout_secs: 10, redact_dtmf_debug_logging: true },
    media: { media_name: noticeMediaName, updated_at, content_type: 'audio/wav', expires_at: null },
    assistant: agent, version: structuredClone(agent),
    canary: { assistant_id: agent.id, rules: [], created_at: updated_at, updated_at },
  };
  const approval = { ...ref, accountRef, mode, status: 'verified_active',
    observedAt: NOW - 10, expiresAt: route.expiresAt, modifiedAt: route.routeModifiedAt,
    assistantId: agent.id, assistantVersionId: agent.version_id, model: agent.model,
    noticeVersion: route.noticeVersion, noticeMediaName: resources.media.media_name, noticeSha256: 'e'.repeat(64),
    noticeBytesVerified: true, testCallerVerified: true, immutableRelease: true, canaryDisabled: true,
    toolAuthVerified: true, withdrawalVerified: true, preConsentMediaIsolated: true,
    crossCallMemory: false, autoAnswerAgent: false, fallback: false, maxCallSeconds: 90,
    firstCommandBudgetMs: 3000, eventReplyBudgetMs: 6000, intakeReplyBudgetMs: 2500,
    numberId: 'number', connectionId, receivingLine: route.receivingLine, testCaller: route.testCaller,
    webhookUrl: route.inboundWebhookUrl, templateDigest: template.digest,
    configurationDigest: routeConfigurationDigest(keySecret, resources) };
  const meta = { page_number: 1, total_pages: 1, total_results: 1 };
  const calls = [];
  const observations = [];
  const state = { at: NOW, status: 200, accountRef, rows: [approval] };
  const paths = {
    ['/v2/phone_numbers?filter%5Bconnection_id%5D=' + connectionId]: { data: [resources.number], meta },
    '/v2/phone_numbers/number/voice': { data: resources.voice },
    '/v2/phone_numbers/number/voicemail': { data: resources.voicemail },
    ['/v2/call_control_applications/' + connectionId]: { data: resources.application },
    ['/v2/media/' + noticeMediaName]: { data: resources.media },
    '/v2/ai/assistants/agent?fetch_dynamic_variables_from_webhook=false': resources.assistant,
    '/v2/ai/assistants/agent/versions/release-7?include_mcp_servers=true': resources.version,
    [canaryPath]: resources.canary,
  };
  const options = { accountRef, keySecret, now: () => state.at, timeoutMs: 300,
    async readApproval(input) {
      observations.push(input);
      return state.rows;
    },
    async request(input) {
      calls.push(input);
      if (state.intercept) await state.intercept(input);
      return { accountRef: state.accountRef, status: state.status, body: paths[input.path] };
    } };
  return { resources, paths, approval, calls, observations, options, state, meta,
    read: createTelnyxRouteReader(options) };
}

function isolatedRoute(f = routeFixture()) {
  const { approval, resources, paths } = f;
  const texmlAppId = '123456789';
  const messagingProfileId = 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111';
  approval.isolatedDefaults = { texmlAppId, messagingProfileId, alternateIngressExcluded: true };
  for (const row of [resources.assistant, resources.version]) {
    row.telephony_settings.default_texml_app_id = texmlAppId;
    row.messaging_settings = { default_messaging_profile_id: messagingProfileId };
  }
  resources.texml = { record_type: 'texml_application', id: texmlAppId, active: false,
    inbound: { sip_subdomain: null }, outbound: { outbound_voice_profile_id: null }, updated_at: resources.application.updated_at };
  approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
  paths['/v2/texml_applications/' + texmlAppId] = { data: resources.texml };
  const profile = '/v2/messaging_profiles/' + messagingProfileId;
  const lists = ['/v2/phone_numbers?filter%5Bconnection_id%5D=' + texmlAppId,
    profile + '/phone_numbers', profile + '/short_codes'];
  for (const path of lists) paths[path] = { data: [], meta: { page_number: 1, total_pages: 0, total_results: 0 } };
  return { ...f, lists };
}

module.exports = { routeFixture, isolatedRoute, accountRef, canaryPath };
