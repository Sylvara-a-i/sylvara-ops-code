'use strict';

const { randomUUID } = require('node:crypto');
const { catalystBody, verifiedResponse, parseResponse } = require('../catalyst-mail');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./evidence');
const { originalNotification } = require('./original-notification');

const origin = 'https://mail.zoho.com/api/accounts/';
const pageSize = 50;
const maxPages = 4;
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unavailable = () => new Error('Demo mail evidence unconfirmed.');
const disabled = Object.freeze({ async submit() { throw unavailable(); }, async readInbox() { throw unavailable(); } });
const disabledSender = Object.freeze({ submit: disabled.submit });

function requireMatch(condition) {
  if (!condition) throw unavailable();
}

function mailbox(value) {
  return typeof value === 'string' && value.length <= 254 && value.indexOf('@') <= 64
    && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value)
    && value.split('@')[1].split('.').every(label => label.length <= 63 && !/^-|-$/.test(label));
}

async function request(client, url, signal, submission, limit = 16384) {
  signal.throwIfAborted();
  const init = submission || { method: 'GET', headers: { Accept: 'application/json' } };
  const response = await client.fetch(url, { ...init, signal, redirect: 'error', cache: 'no-store' });
  requireMatch((response.status === 200 || (submission && response.status === 201))
    && !response.redirected && (!response.url || response.url === url)
    && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') || ''));
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    requireMatch(size <= limit);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  const result = parseResponse(Buffer.concat(chunks));
  if (submission) return result;
  requireMatch(result?.status?.code === 200 && result.status.description === 'success');
  return result.data;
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

const noCopies = data => ['ccAddress', 'bccAddress', 'replyTo', 'replyToAddress'].every(
  name => data[name] === undefined || data[name] === '' || data[name] === 'Not Provided');

function verifyTarget(hit, mailFrom, qaMailbox, claimed, now) {
  // Zoho can return a single HTML-escaped display name and address. Never
  // split a list or search for the intended recipient as a substring.
  const recipient = typeof hit.toAddress === 'string' && hit.toAddress.length <= 512
    && /^(?:&quot;[\p{L}\p{N} ._@'-]{1,128}&quot; ?)?&lt;([^&<>]+)&gt;$/u.exec(hit.toAddress);
  requireMatch(hit.fromAddress === mailFrom && (hit.toAddress === qaMailbox || recipient?.[1] === qaMailbox)
    && Object.hasOwn(hit, 'ccAddress') && noCopies(hit)
    && hit.hasAttachment === '0' && hit.hasInline === 'false'
    && typeof hit.receivedTime === 'string' && /^[1-9]\d{12}$/.test(hit.receivedTime)
    && Number(hit.receivedTime) >= claimed && Number(hit.receivedTime) <= now);
}

// /messages/view has a 1-based start and no documented snapshot cursor.
// Exhaust the small dedicated folder and require stable membership around the
// content read. A full final page, duplicate ID or changing scan is ambiguous.
async function scan(client, root, folderId, subject, signal) {
  const ids = new Set();
  let match;
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ folderId, start: String(1 + page * pageSize), limit: String(pageSize),
      sortBy: 'messageId', sortorder: 'false', includeto: 'true', includesent: 'false', status: 'all' });
    const rows = await request(client, root + '/messages/view?' + query, signal, null, 262144);
    requireMatch(Array.isArray(rows) && rows.length <= pageSize);
    for (const row of rows) {
      requireMatch(row.folderId === folderId && id(row.messageId) && !ids.has(row.messageId)
        && typeof row.subject === 'string');
      ids.add(row.messageId);
      if (row.subject !== subject) continue;
      requireMatch(!match);
      match = row;
    }
    if (rows.length < pageSize) {
      requireMatch(match);
      return { match, membership: [...ids].join(',') };
    }
  }
  throw unavailable();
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
      const result = await request(outbound, sender, signal, {
        method: 'POST', body: catalystBody(envelope, boundary),
        headers: { Accept: 'application/json', Environment: 'Development', 'CATALYST-ORG': orgId,
          'Content-Type': 'multipart/form-data; boundary=' + boundary },
      });
      requireMatch(verifiedResponse(result, envelope, projectId));
      // Catalyst echoes the project and envelope, not a mailbox message ID.
      return { operationKey, messageKey, status: 'accepted',
        receiptRef: 'mail_' + keyedDigest(keySecret, 'demo-catalyst-acceptance/1',
          [orgId, projectId, operationKey, messageKey]) };
    }, options?.signal, verifyDispatch);
  }

  function readInbox(subject, context, checkAccess) {
    const inbox = origin + inboxAccountId;
    // The narrower visit permission can end between two pages of a scan.
    const reader = { fetch(url, init) {
      checkAccess?.();
      verifyInbox();
      return audit.fetch(url, init);
    } };
    return run(async signal => {
      const { claimed, operationKey, messageKey, payloadDigest } = context;
      validateKeys(subject, operationKey, messageKey, payloadDigest);
      requireMatch(Number.isSafeInteger(claimed) && claimed > 0 && claimed <= now());
      const first = await scan(reader, inbox, inboxFolderId, subject, signal);
      const hit = first.match;
      verifyTarget(hit, mailFrom, qaMailbox, claimed, now());
      // Original MIME uses an account-scoped URL. Both surrounding scans
      // must independently place this exact message in the pinned folder.
      const path = inbox + '/messages/' + hit.messageId + '/originalmessage';
      const data = await request(reader, path, signal, null, 65536);
      requireMatch(data.messageId === hit.messageId && typeof data.content === 'string');
      const content = originalNotification(data.content, mailFrom, qaMailbox, subject);
      validateEnvelope(keySecret, operationKey, messageKey, payloadDigest,
        { from_email: mailFrom, to_email: [qaMailbox], subject, content, html_mode: false });
      const last = await scan(reader, inbox, inboxFolderId, subject, signal);
      verifyTarget(last.match, mailFrom, qaMailbox, claimed, now());
      requireMatch(last.membership === first.membership && last.match.messageId === hit.messageId
        && last.match.receivedTime === hit.receivedTime);
      const inboxRef = 'inbox_' + keyedDigest(keySecret, 'demo-mail-inbox/1',
        [inboxAccountId, inboxFolderId, hit.messageId]);
      return [{ inboxRef, receivedAt: Number(hit.receivedTime), from: mailFrom,
        to: [qaMailbox], cc: [], bcc: [], subject, content }];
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
