'use strict';

const { catalystBody, verifiedResponse, parseResponse } = require('./catalyst-mail');
const { postOnce } = require('./launch-qa-post');
const { randomUUID } = require('node:crypto');
const { createLaunchCatchHandoff, createLaunchQaMailEnvelope } = require('./launch-catch-handoff');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');

function unconfirmed() {
  return new Error('Launch QA mail submission is unconfirmed.');
}

/**
 * Dormant US Development composition. A trusted bootstrap must independently read
 * the job identity, enroll the private destination pin, and obtain a scoped token
 * before constructing this runtime. Nothing in the read-only worker imports it.
 */
function createLaunchQaMailRuntime({ projectId, jobIdentity, accessToken, mailFrom, qaMailbox,
  binding, keySecret, store, resolveEligibility, readGreetingConfig, readOfficeAcknowledgment, timeoutMs, mailAccount }) {
  if (mailAccount !== undefined || typeof projectId !== 'string' || !/^[1-9][0-9]{0,29}$/.test(projectId)
    || projectId !== projectId.trim() || jobIdentity?.projectId !== projectId
    || jobIdentity.environment !== 'Development' || jobIdentity.dataCenter !== 'US'
    || typeof accessToken !== 'string' || !accessToken.length || accessToken.length > 4096
    || /[^A-Za-z0-9._~-]/.test(accessToken)) throw new Error('Invalid Launch QA mail configuration.');
  const prepare = createLaunchQaMailEnvelope({ binding, keySecret, mailFrom, qaMailbox });
  return createLaunchCatchHandoff({ store, table: 'LaunchQaHandoffs', binding, keySecret, timeoutMs,
    resolveEligibility, readGreetingConfig, readOfficeAcknowledgment,
    async handoff(request, { signal }) {
      const message = prepare(request);
      const boundary = 'launch-' + randomUUID();
      const response = await postOnce('api.catalyst.zoho.com', `/baas/v1/project/${projectId}/email/send`,
        { Authorization: 'Zoho-oauthtoken ' + accessToken, Environment: 'Development',
          'Content-Type': 'multipart/form-data; boundary=' + boundary },
        catalystBody(message, boundary), signal, [200, 201], parseResponse);
      if (!verifiedResponse(response, message, projectId)) throw unconfirmed();
      // A matched provider response records submission. Office acceptance is independent.
      const receiptRef = 'mail_' + keyedDigest(keySecret, 'launch-qa-mail-acceptance/1',
        [projectId, request.operationKey, request.binding.destinationId, request.payloadDigest]);
      return { status: 'accepted', operationKey: request.operationKey, binding: request.binding,
        payloadDigest: request.payloadDigest, receiptRef };
    },
  });
}

module.exports = { createLaunchQaMailRuntime };
