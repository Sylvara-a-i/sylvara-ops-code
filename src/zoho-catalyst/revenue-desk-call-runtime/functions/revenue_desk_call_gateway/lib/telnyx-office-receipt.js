'use strict';

const { KeyObject, randomUUID } = require('node:crypto');
const https = require('node:https');
const { canonicalJson, sha256 } = require('./analytics-outbox');
const { credentials, pinDevelopmentApp } = require('./telnyx-office-connection');
const { readOfficeInbox } = require('./zoho-inbox');
const { assertNotificationHandoffReady } = require('./validation');
const { invariant } = require('./errors');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Office delivery evidence unavailable.', { httpStatus: 409 });
}

// The inbox scanner owns the URL sequence. Do not pass a grant to an
// arbitrary URL, or associate an ID-less original with a synthetic URL.
function readOnce(url, authorization, signal, active) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { agent: false, method: 'GET', signal,
      headers: { Authorization: authorization, Accept: 'application/json', 'Cache-Control': 'no-store' } }, response => {
      try {
        active();
        const media = response.headersDistinct?.['content-type'];
        const finalUrl = request.protocol + '//' + request.getHeader('host') + request.path;
        check(response.req === request && request.method === 'GET' && finalUrl === url
          && response.statusCode === 200 && media?.length === 1
          && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(media[0]));
        // Let the shared decoder apply its per-endpoint byte limits. A
        // parseable prefix is not evidence of a complete HTTP response.
        async function* body() {
          try {
            yield* response;
            active();
            check(response.complete === true);
          } finally { response.destroy(); }
        }
        resolve({ url: finalUrl, status: 200, redirected: false,
          headers: new Headers({ 'content-type': media[0] }), body: body() });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.once('error', reject);
    request.end();
  });
}

function managedClient(app, access, signal, active, timeout) {
  const deadline = performance.now() + timeout;
  const root = 'https://mail.zoho.com/api/accounts/' + access.accountId;
  const folder = '/folders/' + access.folderId + '/messages/';
  const listing = '/messages/view?folderId=' + access.folderId + '&start=';
  const options = '&limit=50&sortBy=messageId&sortorder=false&includeto=true&includesent=false&includearchive=true&status=all';
  let authorization;
  function current() {
    signal.throwIfAborted();
    active();
    check(performance.now() < deadline);
  }
  return Object.freeze({ async fetch(url, init) {
    current();
    check(init.signal === signal && init.method === 'GET' && init.redirect === 'error'
      && init.cache === 'no-store' && url.startsWith(root + '/'));
    const path = url.slice(root.length);
    check([1, 51, 101, 151].some(start => path === listing + start + options)
      || /^\/messages\/[1-9]\d{0,29}\/originalmessage$/.test(path)
      || (path.startsWith(folder) && /^[1-9]\d{0,29}\/header\?raw=true$/.test(path.slice(folder.length))));
    if (!authorization) {
      const result = await app.connections().getConnectionCredentials(access.connectionId);
      current();
      authorization = credentials(result);
    }
    return readOnce(url, authorization, signal, current);
  } });
}

// This host can inspect one original message. It has neither a sender nor
// the protected request source. The digest covers the approved reader and
// pinned human-action verifier, separately from the original send approval.
function officeReader(settings, context) {
  const { fields, pin, now, seal, signedRead, boundedRead, timeout, signers, readers } = context;
  const wantsAck = Object.hasOwn(settings, 'readAcknowledgment');
  const managed = Object.hasOwn(settings, 'app');
  fields(settings, ['access', 'auditor', managed ? 'app' : 'fetch', 'ready', ...(wantsAck ? ['readAcknowledgment', 'key'] : [])]);
  const { access, auditor, app, fetch, ready, readAcknowledgment, key } = settings;
  fields(access, ['projectId', 'sourceRevision', 'deploymentId', 'claimRow', 'claimFingerprint',
    'accountId', 'folderId', 'recipient', 'sender', 'connectionId', 'scope', 'dataCenter', 'dedicated',
    'forwardingDisabled', 'retries', 'opensAt', 'expiresAt']);
  const { accountId, folderId, recipient, sender, opensAt, expiresAt } = access;
  check(Object.isFrozen(settings) && Object.isFrozen(access) && typeof ready === 'function'
    && (managed ? app?.credential && fetch === undefined : typeof fetch === 'function' && fetch !== globalThis.fetch)
    && typeof auditor?.unique === 'function'
    && access.projectId === pin.projectId && access.sourceRevision === pin.sourceRevision
    && access.deploymentId === pin.deploymentId && sender === context.sender
    && access.dataCenter === 'US' && access.scope === 'ZohoMail.messages.READ' && access.retries === 0
    && access.dedicated === true && access.forwardingDisabled === true
    && [accountId, folderId, access.claimRow].every(id => typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id))
    && typeof access.connectionId === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,99}$/.test(access.connectionId)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt)
    && expiresAt > opensAt && expiresAt - opensAt <= 900000);
  if (wantsAck) check(key instanceof KeyObject && key.type === 'public' && key.asymmetricKeyType === 'ed25519'
    && signers.every(signer => !key.equals(signer))
    && typeof readAcknowledgment === 'function' && ![...readers, fetch, ready].includes(readAcknowledgment));
  const signer = wantsAck ? sha256(key.export({ format: 'der', type: 'spki' })) : null;
  const checkApp = managed && pinDevelopmentApp(app, access.projectId);
  const principal = managed && app.credential.getCurrentUserType;
  const grant = sha256(canonicalJson({ access, signer, ...(managed ? { transport: 'catalyst-mail-read/1' } : {}) }));
  let last = opensAt;
  const deadline = performance.now() + Math.min(25000, expiresAt - now());
  function active() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < expiresAt && performance.now() < deadline && ready() === true
      && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && process.env.REVENUE_DESK_OFFICE_READER_SHA256 === grant && !process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256);
    if (managed) {
      checkApp();
      check(!Object.hasOwn(process.env, 'X_ZOHO_CATALYST_REQ_RETRY')
        && typeof principal === 'function' && principal === app.credential.getCurrentUserType
        && principal.call(app.credential) === 'admin');
    }
    last = at;
    return at;
  }
  const client = !managed && Object.freeze({ fetch(url, init) {
    active();
    check(init.method === 'GET' && init.redirect === 'error' && !init.signal.aborted);
    return fetch(url, init);
  } });
  async function observe(claim, configuration, contentDigest) {
    active();
    check(String(claim.ROWID) === access.claimRow && claim.PAYLOAD_FINGERPRINT === access.claimFingerprint
      && recipient === configuration.notificationRecipient.email);
    const claimed = Date.parse(claim.RECEIVED_AT);
    const handoff = assertNotificationHandoffReady(configuration, { now: claimed });
    const subject = 'Sylvara Development Free Test ' + claim.EVENT_KEY;
    const { content, receivedAt, messageId } = await boundedRead(signal => readOfficeInbox({
      client: managed ? managedClient(app, access, signal, active, timeout) : client,
      accountId, folderId, sender, recipient, subject, claimed, now, signal,
    }), timeout);
    check(active() >= receivedAt && seal('office-draft/1', canonicalJson(handoff), recipient, content) === contentDigest);
    return { receivedAt, message: seal('office-mail/1', accountId, folderId, messageId, recipient, subject) };
  }
  async function acknowledge(arrival) {
    const challenge = sha256(randomUUID());
    const ref = { arrival, challenge };
    active();
    const facts = await signedRead(readAcknowledgment, key, 'office_ack',
      ['arrival', 'challenge', 'action', 'acknowledgedAt', 'status'], ref, timeout);
    check(facts.arrival === arrival && facts.challenge === challenge && facts.status === 'human_acknowledged'
      && typeof facts.action === 'string' && /^[a-f0-9]{64}$/.test(facts.action)
      && Number.isSafeInteger(facts.acknowledgedAt) && facts.acknowledgedAt <= active());
    return { acknowledgedAt: facts.acknowledgedAt, action: seal('office-action/1', signer, facts.action) };
  }
  active();
  return Object.freeze({ auditor, active, observe, ...(wantsAck ? { acknowledge } : {}) });
}

module.exports = { officeReader };
