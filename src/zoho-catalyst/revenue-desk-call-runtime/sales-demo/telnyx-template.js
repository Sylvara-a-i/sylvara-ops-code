'use strict';

const { createHash } = require('node:crypto');
const { E164_PATTERN } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { check } = require('./ledger');
const { exact, servicePattern, zipPattern } = require('./evidence');
const { fields } = require('./telnyx-intake');
const { callbackUrls } = require('./telnyx-callbacks');

const primary = 'openai/gpt-5.4-mini';
const comparison = 'moonshotai/Kimi-K2.6';
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const properties = {
  caller_name: text(96),
  customer_type: { type: 'string', enum: ['new', 'existing'] },
  callback_number: { ...text(16), pattern: E164_PATTERN.source,
    description: 'Final confirmed number in E.164 format. Exclude any earlier number.' },
  callback_confirmed: { type: 'boolean',
    description: 'True only after the caller confirms the final readback, including any correction.' },
  service_address: { ...text(200),
    description: 'Confirmed service address ending in a space and the same five digits supplied in zip.' },
  zip: { type: 'string', pattern: zipPattern.source,
    description: 'Five-digit service ZIP code, including any leading zero. Never infer it.' },
  service: { ...text(48), pattern: servicePattern.source,
    description: 'Use the configured service label for an exact match. Preserve an unsupported service as a distinct label.' },
  issue: text(240),
  urgency: { type: 'string', enum: ['routine', 'urgent'] },
  summary: text(160),
  requested_action: { type: 'string', enum: ['callback', 'information', 'none'] },
  sensitive_data_detected: { type: 'boolean' },
};
exact(properties, fields);

function freezeTree(value) {
  for (const item of Object.values(value)) {
    if (item && typeof item === 'object') freezeTree(item);
  }
  return Object.freeze(value);
}

// Review material only. The private destination, managed authorization,
// safety wording, voice and instructions need a separate installation review.
const contract = freezeTree({
  revision: 'sales_demo_v04_telnyx_3',
  enabled: false,
  mode: 'offline_synthetic_v04',
  modelFallback: false,
  requiredReadback: ['account_model_access', 'approved_cost_ceiling', 'immutable_assistant_version',
    'approved_private_instructions', 'tool_destination_and_auth', 'media_isolation', 'consent_revocation'],
  entry: { autoAnswer: false, directNumber: false, fallbackAgent: false,
    start: 'same_leg_after_verified_keypad_consent', maxCallsPerVisit: 1 },
  identity: { introduction: 'company_virtual_assistant',
    businessVariables: ['company_name', 'services', 'business_hours', 'service_area', 'trade'],
    missingConfiguration: 'stop' },
  privacy: { recording: false, transcriptRetention: false, crossCallMemory: false, messageHistoryUpdates: false,
    conversationMessageEvents: false, postConversationProcessing: false, sensitiveData: 'stop_without_submission' },
  intake: { timing: 'immediate_stop_or_once_after_final_readback', positiveFields: fields,
    callback: 'independent_final_confirmation',
    correction: 'discard_prior_number_and_reconfirm', conflictingSubmission: 'hold',
    incomplete: 'hold_without_guessing', qualification: 'server_checks_service_and_zip',
    urgent: 'urgent_unresolved', immediateDanger: 'stop_intake_use_separately_approved_safety_procedure',
    withdrawal: 'stop_revoke_consent_and_hang_up', notification: 'server_review_only' },
  permissions: { transfer: false, automaticCallback: false, messaging: false, booking: false, pricing: false,
    dispatch: false, promisedResponseTime: false, troubleshooting: false },
  allowedTools: ['submit_final_intake', 'hangup'],
  finalTool: {
    type: 'webhook',
    webhook: {
      name: 'submit_final_intake',
      method: 'POST',
      // Telnyx injects presets separately. The model cannot select a visit,
      // company, destination or route. The server still authenticates the call.
      preset_body_fields: { visit_ref: '{{visit_ref}}' },
      // A stop can precede any personal details. Only the two safety flags
      // are unconditional here. The server requires every field for intake.
      body_parameters: { type: 'object', additionalProperties: false, properties,
        required: ['callback_confirmed', 'sensitive_data_detected'] },
    },
  },
});

/**
 * Pin an explicit review candidate to a deterministic SHA-256 over this
 * ordered, public contract. Matching the digest cannot establish which
 * assistant, private settings or model the provider actually used.
 */
function receptionistTemplate(model) {
  check(model === primary || model === comparison);
  const template = { ...contract, model, candidate: model === primary ? 'primary' : 'comparison' };
  const digest = createHash('sha256').update(JSON.stringify(template)).digest('hex');
  return Object.freeze({ ...template, digest });
}

// The provider needs a description and a destination in addition to the
// public schema. Keep the reviewed wording and secret reference private.
// This constructs a candidate only. It has no provider client or credentials.
function finalIntakeTool({ model, origin, description, integrationSecretName, timeoutMs }) {
  const { webhook } = receptionistTemplate(model).finalTool;
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  check(typeof description === 'string' && description.trim().length > 0
    && typeof integrationSecretName === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(integrationSecretName));
  const value = 'Bearer {{#integration_secret}}' + integrationSecretName + '{{/integration_secret}}';
  // Telnyx can store a nested timeout without applying it to the request.
  return freezeTree({ type: 'webhook', timeout_ms: timeoutMs, webhook: { ...webhook, description, url: callbackUrls(origin).tool,
    headers: [{ name: 'Authorization', value }] } });
}

module.exports = { receptionistTemplate, finalIntakeTool };
