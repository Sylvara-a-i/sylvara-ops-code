'use strict';

const { types, isDeepStrictEqual } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { callbackUrls } = require('../sales-demo/telnyx-callbacks');
const { receptionistTemplate, finalIntakeTool } = require('../sales-demo/telnyx-template');
const { validateCallProfile, validateResources, routeConfigurationDigest, routePaths } = require('../sales-demo/telnyx-route');

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
}

// Private operator workstation only. Build a POST body in memory, without
// reading credentials or printing, storing or submitting private wording.
// Never start from a GET response. In particular, shared is response-only.
function assistantCreateBody(input) {
  try {
    check(input && !types.isProxy(input) && Object.getPrototypeOf(input) === Object.prototype);
    const template = receptionistTemplate(Object.getOwnPropertyDescriptor(input, 'model')?.value);
    const external = template.candidate === 'primary';
    const keys = ['model', 'name', 'instructions', 'greeting', 'origin', 'description', 'integrationSecretName',
      'voice', 'transcriptionModel', 'maxCallSeconds', 'assistantSeconds', 'timeoutMs', 'intakeReplyBudgetMs',
      ...(external ? ['llmSecretName'] : [])];
    check(Reflect.ownKeys(input).length === keys.length && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(input, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
    const { model, name, instructions, greeting, origin, description, integrationSecretName, llmSecretName,
      voice, transcriptionModel, maxCallSeconds, assistantSeconds, timeoutMs, intakeReplyBudgetMs } = input;
    check([name, instructions, greeting, origin, description, integrationSecretName].every(s =>
      typeof s === 'string' && s.trim() === s && s.length > 0 && !/[\0\r]/.test(s))
      && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,127}$/.test(name)
      && callbackUrls(origin).catalyst);
    // These local bounds never authorize a billable leg. The carrier
    // cutoff and verified disconnect remain separate requirements.
    check([maxCallSeconds, assistantSeconds, timeoutMs, intakeReplyBudgetMs].every(Number.isSafeInteger)
      && assistantSeconds <= maxCallSeconds && maxCallSeconds <= 3600
      && intakeReplyBudgetMs > 0 && intakeReplyBudgetMs < timeoutMs);
    const tool = finalIntakeTool({ model, origin, description, integrationSecretName, timeoutMs });
    const webhook = { ...tool.webhook, async: false };
    const body = {
      name, model, instructions, greeting,
      ...(external ? { llm_api_key_ref: llmSecretName } : {}),
      enabled_features: ['telephony'],
      voice_settings: { voice },
      transcription: { model: transcriptionModel, language: 'en' },
      telephony_settings: {
        time_limit_secs: assistantSeconds, supports_unauthenticated_web_calls: false,
        disable_dtmf: true, recording_settings: { enabled: false }, send_message_history_updates: false,
        send_conversation_message_events: false, conversation_ended_full_history: false,
      },
      privacy_settings: { data_retention: false, pii_redaction: 'redact' },
      observability_settings: { status: 'disabled', prompt_sync: 'disabled' },
      post_conversation_settings: { enabled: false },
      tools: [{ type: 'hangup', hangup: {} }, { ...tool, webhook }],
    };
    validateCallProfile(body, template, body.tools[1]);
    return freeze(body);
  } catch {
    throw new Error('Demo assistant configuration unavailable.');
  }
}

// A digest of two matching reads alone could pin the wrong private wording
// or voice. Compare both to the operator's original request before returning
// the existing route digest. This produces no authority to handle a call.
function compareConfiguration(keySecret, resources, input, candidate) {
  try {
    const { tools, telephony_settings: phone, ...prepared } = assistantCreateBody(input);
    check(typeof keySecret === 'string' && keySecret.length >= 32
      && ['development_assignment_v04', 'development_voice_v04', 'offline_synthetic_v04'].includes(candidate.mode)
      && candidate.maxCallSeconds === input.maxCallSeconds && candidate.intakeReplyBudgetMs === input.intakeReplyBudgetMs
      && candidate.webhookUrl === callbackUrls(input.origin).event
      && candidate.templateDigest === receptionistTemplate(input.model).digest
      && Boolean(candidate.isolatedDefaults) === Object.hasOwn(resources, 'texml'));
    routePaths(candidate); // Validate the explicitly chosen IDs without making any requests.
    const configurationDigest = routeConfigurationDigest(keySecret, resources);
    validateResources(resources, { ...candidate, configurationDigest }, keySecret);
    for (const row of [resources.assistant, resources.version]) {
      for (const [field, value] of Object.entries(prepared)) check(isDeepStrictEqual(row[field], value));
      // The route validator above independently checks the generated
      // default application ID, tool ownership and synchronous behavior.
      const { default_texml_app_id, ...observed } = row.telephony_settings;
      check(isDeepStrictEqual(observed, phone));
      for (const expected of tools) {
        const { shared, ...actual } = row.tools.find(item => item.type === expected.type);
        if (expected.type === 'webhook') actual.webhook = { async: false, ...actual.webhook };
        check(isDeepStrictEqual(actual, expected));
      }
    }
    return configurationDigest;
  } catch {
    throw new Error('Demo assistant review unavailable.');
  }
}

// Preserve synchronous fixture comparisons. A Development pin must also
// review the hosted audio and cannot inherit a previous verification flag.
function reviewedRouteConfigurationDigest(keySecret, resources, input, candidate) {
  if (candidate?.mode !== 'offline_synthetic_v04') throw new Error('Development requires an independent notice review.');
  return compareConfiguration(keySecret, resources, input, candidate);
}

async function reviewDevelopmentRoute(keySecret, resources, input, candidate, settings) {
  try {
    check(['development_assignment_v04', 'development_voice_v04'].includes(candidate.mode)
      && !['noticeSha256', 'noticeBytesVerified', 'configurationDigest'].some(key => Object.hasOwn(candidate, key)));
    const configurationDigest = compareConfiguration(keySecret, resources, input, candidate);
    const original = structuredClone({ resources, input, candidate });
    const unchanged = () => isDeepStrictEqual(original, { resources, input, candidate });
    const { verifyNotice } = require('./review-demo-notice');
    const noticeSha256 = await verifyNotice(settings, original.candidate, original.resources.media, unchanged);
    check(unchanged());
    return Object.freeze({ configurationDigest, noticeSha256, noticeBytesVerified: true });
  } catch {
    throw new Error('Demo notice review unavailable.');
  }
}

module.exports = { assistantCreateBody, reviewedRouteConfigurationDigest, reviewDevelopmentRoute };
