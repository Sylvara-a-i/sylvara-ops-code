'use strict';

const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { createLaunchCatchHandoff, createLaunchQaMailEnvelope } = require('./launch-catch-handoff');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');

function unconfirmed() {
  return new Error('Launch QA mail submission is unconfirmed.');
}

// Node's HTTPS client issues a single request and leaves redirects to the caller.
// Use a fresh socket and bound the entire exchange, including a stalled response.
function postOnce(projectId, accessToken, message, signal) {
  const boundary = 'launch-' + randomUUID();
  const fields = { from_email: message.from_email, to_email: message.to_email[0],
    subject: message.subject, content: message.content, html_mode: 'false' };
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const body = Buffer.from(parts.join('') + `--${boundary}--\r\n`);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.catalyst.zoho.com', path: `/baas/v1/project/${projectId}/email/send`,
      method: 'POST', agent: false, signal, headers: {
        Authorization: 'Zoho-oauthtoken ' + accessToken, Environment: 'Development',
        'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length,
      },
    }, res => {
      res.once('error', () => reject(unconfirmed()));
      res.once('aborted', () => reject(unconfirmed()));
      if (![200, 201, 202].includes(res.statusCode) || !/^application\/json\b/i.test(res.headers['content-type'] || '')) {
        res.destroy();
        reject(unconfirmed());
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) {
          res.destroy();
          reject(unconfirmed());
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(unconfirmed()); }
      });
    });
    req.once('error', () => reject(unconfirmed()));
    req.end(body);
  });
}

function verifiedResponse(response, message, projectId) {
  const data = response?.data;
  const id = data?.project_details?.id;
  return response?.status === 'success' && typeof data?.isAsync === 'boolean'
    && (id === projectId || (Number.isSafeInteger(id) && String(id) === projectId))
    && data.from_email === message.from_email && Array.isArray(data.to_email)
    && data.to_email.length === 1 && data.to_email[0] === message.to_email[0]
    && ['cc', 'bcc', 'reply_to'].every(k => data[k] === undefined
      || (Array.isArray(data[k]) && data[k].length === 0))
    && data.html_mode === false && data.subject === message.subject && typeof data.content === 'string'
    && data.content.replaceAll('\r\n', '\n') === message.content;
}

/**
 * Dormant US Development composition. A trusted bootstrap must independently read
 * the job identity, enroll the private destination pin, and obtain a scoped token
 * before constructing this runtime. Nothing in the read-only worker imports it.
 */
function createLaunchQaMailRuntime({ projectId, jobIdentity, accessToken, mailFrom, qaMailbox,
  binding, keySecret, store, resolveEligibility, readGreetingConfig, readOfficeAcknowledgment, timeoutMs }) {
  if (typeof projectId !== 'string' || !/^[1-9][0-9]{0,29}$/.test(projectId)
    || projectId !== projectId.trim() || jobIdentity?.projectId !== projectId
    || jobIdentity.environment !== 'Development' || jobIdentity.dataCenter !== 'US'
    || typeof accessToken !== 'string' || !accessToken.length || accessToken.length > 4096
    || /[^A-Za-z0-9._~-]/.test(accessToken)) throw new Error('Invalid Launch QA mail configuration.');
  const prepare = createLaunchQaMailEnvelope({ binding, keySecret, mailFrom, qaMailbox });
  return createLaunchCatchHandoff({ store, table: 'LaunchQaHandoffs', binding, keySecret, timeoutMs,
    resolveEligibility, readGreetingConfig, readOfficeAcknowledgment,
    async handoff(request, { signal }) {
      const message = prepare(request);
      const response = await postOnce(projectId, accessToken, message, signal);
      if (!verifiedResponse(response, message, projectId)) throw unconfirmed();
      // Catalyst echoes the message. This local correlation reference attests
      // only to that matched submission; the office supplies its own evidence.
      const receiptRef = 'mail_' + keyedDigest(keySecret, 'launch-qa-mail-acceptance/1',
        [projectId, request.operationKey, request.binding.destinationId, request.payloadDigest]);
      return { status: 'accepted', operationKey: request.operationKey, binding: request.binding,
        payloadDigest: request.payloadDigest, receiptRef };
    },
  });
}

module.exports = { createLaunchQaMailRuntime };
