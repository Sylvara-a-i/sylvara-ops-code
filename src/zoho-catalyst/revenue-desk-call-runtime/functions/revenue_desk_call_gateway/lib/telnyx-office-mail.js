'use strict';

const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual, types } = require('node:util');
const { canonicalJson, sha256 } = require('./analytics-outbox');
const { officeBody, verifiedOfficeResponse, parseResponse } = require('./catalyst-mail-wire');
const { invariant } = require('./errors');

const accepted = Object.freeze({ status: 'OfficeMailAccepted' });
const held = Object.freeze({ status: 'OfficeMailReconciliationRequired' });
const origin = 'https://api.catalyst.zoho.com';
// Bound the complete private operation separately from the shorter connection
// and request timeouts. Neither limit can extend the approved send window.
const MAX_ATTEMPT_MS = 25000;

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Private office delivery unavailable.', { httpStatus: 409 });
}

function fields(record, names) {
  check(record && !types.isProxy(record) && Object.getPrototypeOf(record) === Object.prototype
    && Reflect.ownKeys(record).length === names.length && names.every(name =>
      Object.getOwnPropertyDescriptor(record, name)?.value !== undefined));
}

function credentials(result) {
  fields(result, ['headers', 'parameters']);
  fields(result.parameters, []);
  const [name] = Reflect.ownKeys(result.headers);
  fields(result.headers, [name]);
  const value = result.headers[name];
  check(typeof name === 'string' && name.toLowerCase() === 'authorization'
    && typeof value === 'string' && /^Zoho-oauthtoken [A-Za-z0-9._-]{16,4096}$/.test(value));
  return value;
}

// No SDK retry, pooled request replay, redirect or user-selected origin.
// Once started, any incomplete response leaves the same claim spent.
async function postOnce({ projectId, orgId }, message, body, boundary, authorization, signal) {
  const response = await new Promise((resolve, reject) => {
    const request = https.request(origin + '/baas/v1/project/' + projectId + '/email/send', {
      agent: false, method: 'POST', signal,
      headers: { Environment: 'Development', 'CATALYST-ORG': orgId, Authorization: authorization,
        Accept: 'application/json', 'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': body.byteLength },
    }, resolve);
    request.once('error', reject);
    request.end(body);
  });
  try {
    const types = response.headersDistinct?.['content-type'];
    check([200, 201].includes(response.statusCode) && types?.length === 1
      && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(types[0]));
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      signal.throwIfAborted();
      size += chunk.byteLength;
      check(size <= 32768);
      chunks.push(chunk);
    }
    check(response.complete && verifiedOfficeResponse(parseResponse(Buffer.concat(chunks)), message, projectId));
  } finally { response.destroy(); }
}

// A reviewed Development host supplies the exact stored approval. The
// independent signer receives only the draft reference and a fresh challenge.
async function deliver(context, settings, signal) {
  fields(settings, ['approval', 'key', 'readApproval', 'auditor', 'app', 'ready']);
  const { approval, key, readApproval, auditor, app, ready } = settings;
  fields(approval, ['mailMode', 'environment', 'projectId', 'sourceRevision', 'orgId', 'connectionLinkName',
    'scope', 'sender', 'recipient', 'draftRow', 'draftFingerprint', 'opensAt', 'expiresAt',
    'senderVerified', 'domainVerified', 'controlledRecipient', 'retries']);
  const { opensAt, expiresAt, connectionLinkName, sender, recipient } = approval;
  const { draft, message, now, keys, read, verify, reserve, verifyDraft } = context;
  check(Object.isFrozen(settings) && Object.isFrozen(approval) && approval.mailMode === 'send_development'
    && approval.environment === 'Development' && approval.projectId === context.projectId
    && approval.sourceRevision === context.sourceRevision && approval.scope === 'ZohoCatalyst.email.CREATE'
    && approval.draftRow === context.draftRow && approval.draftFingerprint === context.draftFingerprint
    && approval.retries === 0 && approval.domainVerified === true && approval.senderVerified === true
    && approval.controlledRecipient === true && sender === context.sender && recipient === message.recipient
    && sender.toLowerCase() !== recipient.toLowerCase()
    && [approval.orgId, approval.projectId].every(v => typeof v === 'string' && /^[1-9][0-9]{0,29}$/.test(v))
    && typeof connectionLinkName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt)
    && expiresAt > opensAt && expiresAt - opensAt <= 900000);
  const { config, credential, connections } = app;
  const permit = sha256(canonicalJson({ approval, signer: sha256(key.export({ format: 'der', type: 'spki' })) }));
  const authority = () => context.authorization(readApproval, key, { draft, permit, status: 'approved_once' });
  const subject = 'Sylvara Development Free Test ' + keys.claim;
  const envelope = { from_email: sender, to_email: [recipient], subject, content: message.content, html_mode: true };
  const boundary = 'office-' + randomUUID();
  const body = officeBody(envelope, boundary);
  let previous = opensAt;
  const deadline = performance.now() + Math.min(MAX_ATTEMPT_MS, expiresAt - now());
  function active() {
    signal.throwIfAborted();
    const at = now();
    check(Number.isSafeInteger(at) && at >= previous && at < expiresAt && performance.now() < deadline
      && ready() === true && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && process.env.REVENUE_DESK_OFFICE_APPROVAL_SHA256 === permit
      && (!process.env.X_ZOHO_CATALYST_CONSOLE_URL || process.env.X_ZOHO_CATALYST_CONSOLE_URL === origin)
      && (!process.env.ZC_LOG_LVL || process.env.ZC_LOG_LVL === 'NONE')
      && process.env.ZC_SECURE?.toLowerCase() !== 'override' && !process.env.DEBUG && !process.env.NODE_DEBUG
      && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && process.env.X_ZOHO_CATALYST_IS_LOCAL !== 'true'
      && app.config === config && Object.isFrozen(config) && config.environment.toLowerCase() === 'development'
      && config.projectId === approval.projectId && app.connections === connections && app.credential === credential
      && credential.strictScope === true && credential.getCurrentUser() === 'admin');
    previous = at;
    return new Date(at).toISOString();
  }

  active();
  await authority();
  await verifyDraft();
  const original = await read('claim', auditor);
  const prior = await read('accepted', auditor);
  active();
  if (original) {
    const { attempt } = JSON.parse(original.EVENT_DATA_JSON);
    check(typeof attempt === 'string' && /^[a-f0-9]{64}$/.test(attempt));
    verify('claim', original, { attempt, permit });
    if (!prior) return held;
    verify('accepted', prior, { attempt, permit, claimRow: String(original.ROWID) });
    check(prior.RECEIVED_AT >= original.RECEIVED_AT);
    return accepted;
  }
  check(prior === null);
  // This random identity never comes from an invocation or a replay.
  // Only the worker that finds its own immutable attempt can submit.
  const attempt = sha256(randomUUID());
  const owner = await reserve('claim', { attempt, permit }, active());
  verify('claim', owner, { attempt, permit });
  const confirm = async () => {
    check(isDeepStrictEqual(await read('claim', auditor), owner) && await read('accepted', auditor) === null);
  };
  await confirm();
  active();
  const loginDeadline = performance.now() + context.timeoutMs;
  const token = credentials(await app.connections().getConnectionCredentials(connectionLinkName));
  check(performance.now() < loginDeadline);
  active();
  await confirm();
  await authority();
  await verifyDraft();
  // Re-check independent permission and ownership after the protected
  // source reads. The last joint selector is a veto, not a transaction
  // with the provider. Never send again after this point.
  await authority();
  await confirm();
  await context.requireClear();
  active();
  const postSignal = AbortSignal.any([signal, AbortSignal.timeout(context.timeoutMs)]);
  await postOnce(approval, envelope, body, boundary, token, postSignal);
  postSignal.throwIfAborted();
  const data = { attempt, permit, claimRow: String(owner.ROWID) };
  const result = await reserve('accepted', data, active());
  verify('accepted', result, data);
  check(isDeepStrictEqual(await read('accepted', auditor), result)
    && isDeepStrictEqual(await read('claim', auditor), owner));
  return accepted;
}

async function dispatch(context, settings) {
  require('./telnyx-terminal').consumeOfficeSend(context);
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([deliver(context, settings, controller.signal), new Promise(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(held); }, MAX_ATTEMPT_MS);
    })]);
  } catch {
    return held;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

module.exports = { dispatch };
