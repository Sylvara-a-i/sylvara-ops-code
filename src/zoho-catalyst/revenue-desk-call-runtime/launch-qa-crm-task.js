'use strict';

const { createLaunchCatchHandoff } = require('./launch-catch-handoff');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');
const { postOnce } = require('./launch-qa-post');

const SCOPE = 'ZohoCRM.modules.tasks.CREATE';
const HOST = 'sandbox.zohoapis.com';

function zohoId(value) {
  return typeof value === 'string' && value.trim() === value && /^[1-9][0-9]{0,29}$/.test(value);
}

/**
 * Construct only from independently verified Development job and OAuth enrollment
 * metadata. Caller input cannot select the project, CRM organization or task owner.
 * Only the separate synthetic task mode uses this runtime.
 */
function createLaunchQaTaskRuntime({ projectId, sandboxOrgId, ownerId, jobIdentity, credential,
  binding, keySecret, store, resolveEligibility, readGreetingConfig, readOfficeAcknowledgment, timeoutMs }) {
  if (![projectId, sandboxOrgId, ownerId].every(zohoId)
    || jobIdentity?.projectId !== projectId || jobIdentity.environment !== 'Development'
    || jobIdentity.dataCenter !== 'US' || credential?.orgId !== sandboxOrgId
    || credential.environment !== 'Sandbox' || credential.apiDomain !== 'https://' + HOST
    || credential.scope !== SCOPE || credential.userId !== ownerId
    || typeof credential.accessToken !== 'string' || !credential.accessToken
    || credential.accessToken.length > 4096 || /[^A-Za-z0-9._~-]/.test(credential.accessToken)) {
    throw new Error('Invalid Launch QA task enrollment.');
  }
  const pin = keyedDigest(keySecret, 'launch-qa-crm-task-destination/1', [
    binding.environment, binding.profile, binding.companyId, binding.agentId,
    binding.configurationVersion, projectId, sandboxOrgId, ownerId,
  ]);
  if (binding.destinationId !== 'qa_' + pin) throw new Error('Launch QA task destination differs.');
  const accessToken = credential.accessToken;
  let submitted = false;
  return createLaunchCatchHandoff({ store, table: 'LaunchQaHandoffs', binding, keySecret,
    resolveEligibility, readGreetingConfig, readOfficeAcknowledgment, timeoutMs,
    async handoff(request, { signal }) {
      const { issue, serviceAddress, callbackNumber } = request.intake;
      const task = { Owner: { id: ownerId }, Subject: 'Launch internal QA handoff ' + request.operationKey,
        Description: ['Issue: ' + issue, 'Service address: ' + serviceAddress,
          'Confirmed callback: ' + callbackNumber].join('\n'),
        Status: 'Not Started', Send_Notification_Email: false };
      const body = Buffer.from(JSON.stringify({ data: [task], trigger: [] }));
      // This QA runtime has a single POST budget even if durable state disappears on replay.
      if (submitted) throw new Error('Task submission budget consumed.');
      submitted = true;
      const response = await postOnce(HOST, '/crm/v8/Tasks', {
        Authorization: 'Zoho-oauthtoken ' + accessToken, 'Content-Type': 'application/json',
        Accept: 'application/json',
      }, body, signal, [201]);
      const rows = response?.data;
      const record = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
      if (record?.status !== 'success' || record.code !== 'SUCCESS' || !zohoId(record.details?.id)
        || record.details.Created_By?.id !== ownerId) throw new Error('Launch QA task creation unconfirmed.');
      // The native ID permits independent readback after acceptance. A create
      // response alone never supplies the office acknowledgment.
      return { status: 'accepted', operationKey: request.operationKey, binding: request.binding,
        payloadDigest: request.payloadDigest, receiptRef: 'task_' + record.details.id };
    },
  });
}

module.exports = { createLaunchQaTaskRuntime };
