'use strict';

const { randomUUID } = require('node:crypto');
const { catalystBody, verifiedResponse } = require('../catalyst-mail');
const { mailbox, readMailJson } = require('../functions/revenue_desk_call_gateway/lib/zoho-inbox');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./evidence');
const { readDemoInbox } = require('./original-notification');

const id = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unavailable = () => new Error('Demo mail evidence unconfirmed.');
const disabled = Object.freeze({ async submit() { throw unavailable(); }, async readInbox() { throw unavailable(); } });
const disabledSender = Object.freeze({ submit: disabled.submit });

function requireMatch(condition) {
  if (!condition) throw unavailable();
}

function validateKeys(subject, operationKey, messageKey, payloadDigest) {
  requireMatch(typeof operationKey === 'string' && /^demo_[a-f0-9]{64}$/.test(operationKey)
    && subject === 'Demo internal QA request ' + operationKey && digest(messageKey) && digest(payloadDigest));
}

function validateEnvelope(keySecret, operationKey, messageKey, payloadDigest, message) {
  validateKeys(message.subject, operationKey, messageKey, payloadDigest);
  requireMatch(typeof message.content === 'string' && message.content.length > 0
    && Buffer.byteLength(message.content) <= 4096 && !/[\p{Cc}\p{Cf}\p{Zp}\p{Zl}]/u.test(message.content.replaceAll('\n', ''))
    && messageKey === keyedDigest(keySecret, 'demo-envelope/1',
      [operationKey, payloadDigest, JSON.stringify(message)]));
}

// An alias sender has no mailbox grant. Pin the reviewed settings and
// transport by identity, including omission of all reader capabilities.
function pinSenderSettings(settings, allowed) {
  requireMatch(settings && Object.getPrototypeOf(settings) === Object.prototype);
  const fields = Reflect.ownKeys(settings);
  const values = fields.map(key => {
    const field = Object.getOwnPropertyDescriptor(settings, key);
    requireMatch(allowed.includes(key) && Object.hasOwn(field, 'value') && field.value !== undefined);
    return field.value;
  });
  return () => requireMatch(Object.getPrototypeOf(settings) === Object.prototype
    && Reflect.ownKeys(settings).length === fields.length
    && fields.every((key, i) => Object.getOwnPropertyDescriptor(settings, key)?.value === values[i]));
}

/**
 * Dormant US Development only. Trusted bootstrap must verify each managed
 * connection and mailbox control before supplying short-lived identities.
 * Their fetch implementations authenticate one request, never retry, and
 * honor abort. A recipient's mailbox cannot independently reveal hidden Bcc.
 * The sole-recipient restriction must be enforced at the sender as well.
 */
function createZohoMailAdapter(config = {}) {
  const aliasOnly = config?.aliasOnly === true;
  if (config?.enabled !== true) return aliasOnly ? disabledSender : disabled;
  requireMatch(config.aliasOnly === undefined || aliasOnly);
  const checkConfig = aliasOnly && pinSenderSettings(config, ['enabled', 'aliasOnly', 'environment', 'dataCenter',
    'keySecret', 'mailFrom', 'qaMailbox', 'projectId', 'orgId', 'outbound', 'now', 'timeoutMs']);
  const checkTransport = aliasOnly && pinSenderSettings(config.outbound, ['environment', 'dataCenter', 'expiresAt',
    'projectId', 'orgId', 'connectionId', 'address', 'retries', 'scope', 'soleRecipient', 'senderVerified',
    'domainVerified', 'builtIn', 'fetch']);
  const { environment, dataCenter, keySecret, mailFrom, qaMailbox, projectId, orgId, inboxAccountId,
    inboxFolderId, outbound, audit, now = Date.now, timeoutMs = 2000 } = config;
  requireMatch(environment === 'Development' && dataCenter === 'US' && typeof keySecret === 'string'
    && keySecret.length >= 32 && mailbox(mailFrom) && mailbox(qaMailbox)
    && mailFrom.toLowerCase() !== qaMailbox.toLowerCase()
    && id(projectId) && id(orgId)
    && !Object.hasOwn(config, 'senderAccountId')
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && (config.readerOnly === undefined || config.readerOnly === true));
  const readerOnly = config.readerOnly === true;
  if (!aliasOnly) {
    requireMatch(audit && id(inboxAccountId) && id(inboxFolderId));
    requireMatch(readerOnly ? outbound === undefined
      : outbound && outbound.fetch !== audit.fetch && outbound.connectionId !== audit.connectionId);
  }
  const sender = 'https://api.catalyst.zoho.com/baas/v1/project/' + projectId + '/email/send';

  function bind(client, address, scope) {
    const { connectionId, fetch, expiresAt } = client;
    requireMatch(typeof connectionId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(connectionId)
      && typeof fetch === 'function' && fetch !== globalThis.fetch && Number.isSafeInteger(expiresAt));
    return () => {
      const time = now();
      requireMatch(Number.isSafeInteger(time) && time >= 0 && time < expiresAt
        && client.connectionId === connectionId && client.fetch === fetch && client.expiresAt === expiresAt
        && client.environment === environment && client.dataCenter === dataCenter
        && client.address === address && client.scope === scope && client.retries === 0);
    };
  }
  const verifySender = !readerOnly && bind(outbound, mailFrom, 'ZohoCatalyst.email.CREATE');
  const verifyReader = !aliasOnly && bind(audit, qaMailbox, 'ZohoMail.messages.READ');
  function verifyInbox() {
    verifyReader();
    requireMatch(audit.accountId === inboxAccountId && audit.inboxFolderId === inboxFolderId
      && audit.forwardingDisabled === true && audit.dedicated === true);
  }
  function verifyDispatch() {
    if (!aliasOnly) verifyInbox();
    verifySender();
    if (aliasOnly) {
      checkConfig();
      checkTransport();
    }
    requireMatch(outbound.projectId === projectId && outbound.orgId === orgId
      && outbound.soleRecipient === qaMailbox && outbound.builtIn === true
      && outbound.senderVerified === true && outbound.domainVerified === true);
  }
  if (readerOnly) verifyInbox();
  else verifyDispatch();

  async function run(action, external, verify) {
    const controller = new AbortController();
    try {
      const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
      return await bounded(async () => {
        verify();
        const result = await action(signal);
        verify();
        signal.throwIfAborted();
        return result;
      }, timeoutMs);
    } catch { throw unavailable(); }
    finally { controller.abort(); }
  }

  function submit(packet, options = {}) {
    return run(async signal => {
      exact(packet, ['operationKey', 'messageKey', 'message']);
      const { operationKey, messageKey, message } = packet;
      exact(message, ['from_email', 'to_email', 'subject', 'content', 'html_mode']);
      requireMatch(options.signal instanceof AbortSignal && message.html_mode === false
        && message.from_email === mailFrom && Array.isArray(message.to_email)
        && message.to_email.length === 1 && message.to_email[0] === qaMailbox);
      requireMatch(options.projectId === projectId);
      const envelope = { from_email: mailFrom, to_email: [qaMailbox],
        subject: message.subject, content: message.content, html_mode: false };
      validateEnvelope(keySecret, operationKey, messageKey, options.payloadDigest, envelope);
      // The ledger owns the durable claim. Any ambiguous response, including
      // an incomplete echo, is final for submission and eligible for readback.
      const boundary = 'demo-' + randomUUID();
      if (aliasOnly) verifyDispatch();
      signal.throwIfAborted();
      const response = await outbound.fetch(sender, {
        signal, redirect: 'error', cache: 'no-store',
        method: 'POST', body: catalystBody(envelope, boundary),
        headers: { Accept: 'application/json', Environment: 'Development', 'CATALYST-ORG': orgId,
          'Content-Type': 'multipart/form-data; boundary=' + boundary },
      });
      requireMatch(response.status === 200 || response.status === 201);
      const result = await readMailJson(response, sender, signal, 16384);
      requireMatch(verifiedResponse(result, envelope, projectId));
      // Catalyst echoes the project and envelope, not a mailbox message ID.
      return { operationKey, messageKey, status: 'accepted',
        receiptRef: 'mail_' + keyedDigest(keySecret, 'demo-catalyst-acceptance/1',
          [orgId, projectId, operationKey, messageKey]) };
    }, options?.signal, verifyDispatch);
  }

  function readInbox(subject, context, checkAccess) {
    // The narrower visit permission can end between two pages of a scan.
    const reader = { fetch(url, init) {
      checkAccess?.();
      verifyInbox();
      return audit.fetch(url, init);
    } };
    return run(async signal => {
      const { claimed, operationKey, messageKey, payloadDigest } = context;
      validateKeys(subject, operationKey, messageKey, payloadDigest);
      const { messageId, receivedAt, content } = await readDemoInbox({
        client: reader, accountId: inboxAccountId, folderId: inboxFolderId,
        sender: mailFrom, recipient: qaMailbox, subject, claimed, now, signal,
      }, body => validateEnvelope(keySecret, operationKey, messageKey, payloadDigest,
        { from_email: mailFrom, to_email: [qaMailbox], subject, content: body, html_mode: false }));
      const inboxRef = 'inbox_' + keyedDigest(keySecret, 'demo-mail-inbox/1',
        [inboxAccountId, inboxFolderId, messageId]);
      return [{ inboxRef, receivedAt, from: mailFrom, to: [qaMailbox], cc: [], bcc: [], subject, content }];
    }, context?.signal, verifyInbox);
  }

  // Submission acceptance is the only evidence this sender can produce.
  if (aliasOnly) return Object.freeze({ mailAliasOnly: true, mailProjectId: projectId, submit });

  // A fresh reconciliation worker can hold only the inbox grant. No sender
  // credential renewal or submit method is needed to prove an earlier delivery.
  return Object.freeze({ readInbox, mailProjectId: projectId,
    ...(readerOnly ? { mailReaderOnly: true, verifyInbox } : { submit }) });
}

module.exports = { createZohoMailAdapter };
