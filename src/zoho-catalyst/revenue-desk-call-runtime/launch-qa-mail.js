'use strict';

const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { createLaunchCatchHandoff, createLaunchQaMailEnvelope } = require('./launch-catch-handoff');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');

function unconfirmed() {
  return new Error('Launch QA mail submission is unconfirmed.');
}

function catalystBody(message, boundary) {
  const fields = { from_email: message.from_email, to_email: message.to_email[0],
    subject: message.subject, content: message.content, html_mode: 'false' };
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  return Buffer.from(parts.join('') + `--${boundary}--\r\n`);
}

// Both providers use one fresh socket, a bounded response and the Launch deadline.
// No redirect or retry may replay a POST whose effect is unknown.
function postOnce(hostname, path, headers, body, signal, allowedStatuses) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, path, method: 'POST', agent: false, signal,
      headers: { ...headers, 'Content-Length': body.length },
    }, res => {
      res.once('error', () => reject(unconfirmed()));
      res.once('aborted', () => reject(unconfirmed()));
      if (!allowedStatuses.includes(res.statusCode) || !/^application\/json\b/i.test(res.headers['content-type'] || '')) {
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
function createBoundRuntime({ projectId, jobIdentity, accessToken, mailFrom, qaMailbox,
  binding, keySecret, store, resolveEligibility, readGreetingConfig, readOfficeAcknowledgment, timeoutMs },
  receiptDomain, submit) {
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
      const evidence = await submit(message, signal);
      // A matched provider response records submission. Office acceptance is independent.
      const receiptRef = 'mail_' + keyedDigest(keySecret, receiptDomain,
        [projectId, request.operationKey, request.binding.destinationId, request.payloadDigest, ...evidence]);
      return { status: 'accepted', operationKey: request.operationKey, binding: request.binding,
        payloadDigest: request.payloadDigest, receiptRef };
    },
  });
}

function createLaunchQaMailRuntime(config) {
  const { projectId, accessToken } = config;
  return createBoundRuntime(config, 'launch-qa-mail-acceptance/1', async (message, signal) => {
    const boundary = 'launch-' + randomUUID();
    const response = await postOnce('api.catalyst.zoho.com', `/baas/v1/project/${projectId}/email/send`,
      { Authorization: 'Zoho-oauthtoken ' + accessToken, Environment: 'Development',
        'Content-Type': 'multipart/form-data; boundary=' + boundary },
      catalystBody(message, boundary), signal, [200, 201, 202]);
    if (!verifiedResponse(response, message, projectId)) throw unconfirmed();
    return [];
  });
}

/**
 * Use only the independently identified US QA mailbox. The Zoho Mail credential
 * can address other mailboxes; Launch's enrolled envelope is the recipient control.
 * Selecting this provider is an explicit bootstrap choice, never a send fallback.
 */
function createLaunchQaZohoMailRuntime(config) {
  const { mailAccount, mailFrom, accessToken } = config;
  const accountId = mailAccount?.id;
  if (typeof accountId !== 'string' || !/^[1-9][0-9]{0,29}$/.test(accountId)
    || accountId !== accountId.trim() || mailAccount.address !== mailFrom
    || mailAccount.dataCenter !== 'US') throw new Error('Invalid Launch QA mailbox identity.');

  return createBoundRuntime(config, 'launch-qa-zoho-mail-acceptance/1', async (message, signal) => {
    const body = Buffer.from(JSON.stringify({ fromAddress: message.from_email,
      toAddress: message.to_email[0], subject: message.subject, content: message.content,
      mailFormat: 'plaintext' }));
    const response = await postOnce('mail.zoho.com', `/api/accounts/${accountId}/messages`,
      { Authorization: 'Zoho-oauthtoken ' + accessToken, 'Content-Type': 'application/json',
        Accept: 'application/json' }, body, signal, [200]);
    const data = response?.data;
    if (response?.status?.code !== 200 || response.status.description !== 'success'
      || typeof data?.messageId !== 'string' || !/^[1-9][0-9]{0,39}$/.test(data.messageId)
      || data.messageId !== data.messageId.trim() || data.fromAddress !== message.from_email
      || data.toAddress !== message.to_email[0] || data.subject !== message.subject
      || typeof data.content !== 'string' || data.content.replaceAll('\r\n', '\n') !== message.content
      || !['ccAddress', 'bccAddress', 'replyTo', 'replyToAddress'].every(
        key => data[key] === undefined || data[key] === '')) throw unconfirmed();
    return [accountId, data.messageId];
  });
}

module.exports = { createLaunchQaMailRuntime, createLaunchQaZohoMailRuntime };
