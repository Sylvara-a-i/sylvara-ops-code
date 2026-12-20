'use strict';

const https = require('node:https');
const { types } = require('node:util');
const { developmentSdkReady } = require('./catalyst-insert');
const { createZohoMailAdapter } = require('./zoho-mail');

const origin = 'https://api.catalyst.zoho.com';
const approvalKeys = ['environment', 'dataCenter', 'projectId', 'orgId', 'connectionLinkName', 'scope',
  'mailFrom', 'qaMailbox', 'senderVerified', 'domainVerified', 'builtIn', 'retries', 'opensAt', 'expiresAt'];

function requireSafe(condition) {
  if (!condition) throw new Error('Development Mail unavailable.');
}

function exact(value, keys) {
  requireSafe(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

// Same singleton SDK 3.4.0 response as the private no-send Job. Never merge
// SDK-supplied headers or query parameters into the outgoing request.
function authorization(result) {
  exact(result, ['headers', 'parameters']);
  exact(result.parameters, []);
  requireSafe(result.headers && !types.isProxy(result.headers));
  const [key] = Reflect.ownKeys(result.headers);
  requireSafe(typeof key === 'string' && key.toLowerCase() === 'authorization');
  exact(result.headers, [key]);
  const value = result.headers[key];
  requireSafe(typeof value === 'string' && /^Zoho-oauthtoken [A-Za-z0-9._-]{16,4096}$/.test(value));
  return value;
}

// A fresh HTTPS request has no redirect, connection-pool replay or SDK
// write retry. The adapter owns multipart encoding, response limits and echo.
function sendOnce(url, { headers, body, signal }, value) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method: 'POST', agent: false, signal,
      headers: { ...headers, Authorization: value, 'Content-Length': body.byteLength } }, response => {
      // A rejected status or media type skips the body iterator. Closing
      // it on adapter exit also covers a stalled or late response.
      const close = () => response.destroy();
      if (signal.aborted) close();
      else {
        signal.addEventListener('abort', close, { once: true });
        response.once('close', () => signal.removeEventListener('abort', close));
      }
      const contentTypes = response.headersDistinct?.['content-type'];
      resolve({ status: response.statusCode, body: response,
        headers: { get: name => name === 'content-type' && contentTypes?.length === 1 ? contentTypes[0] : null } });
    });
    request.once('error', reject);
    request.end(body);
  });
}

// Private transport only. Each caller must consume its own authorization
// before passing the final ownership check. Never export a generic sender.
function transport(settings, { env = process.env, ready = developmentSdkReady } = {}) {
  const { app, approval, keySecret, now, timeoutMs } = settings;
  const { projectId, orgId, connectionLinkName, environment, dataCenter, scope, retries, mailFrom, qaMailbox,
    senderVerified, domainVerified, builtIn, opensAt, expiresAt } = approval;
  requireSafe(settings.aliasOnly === true && Object.isFrozen(approval)
    && typeof connectionLinkName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)
    && Number.isSafeInteger(opensAt) && opensAt > 0 && Number.isSafeInteger(expiresAt)
    && expiresAt > opensAt && expiresAt - opensAt <= 900_000);
  requireSafe(typeof now === 'function' && app && !types.isProxy(app) && typeof app.connections === 'function');
  const { config, credential, connections } = app;
  let previous = opensAt;
  function active() {
    const at = now();
    requireSafe(Number.isSafeInteger(at) && at >= previous && at < expiresAt
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && (!env.X_ZOHO_CATALYST_CONSOLE_URL || env.X_ZOHO_CATALYST_CONSOLE_URL === origin)
      && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
      && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && ready() === true
      && app.config === config && Object.isFrozen(config) && config.projectId === projectId
      && ['Development', 'development'].includes(config.environment) && app.connections === connections
      && app.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
    previous = at;
    return at;
  }

  let recheck;
  const url = origin + '/baas/v1/project/' + projectId + '/email/send';
  const outbound = Object.freeze({ environment, dataCenter, projectId, orgId, scope, retries,
    connectionId: connectionLinkName, address: mailFrom, soleRecipient: qaMailbox,
    senderVerified, domainVerified, builtIn, expiresAt,
    async fetch(target, init) {
      requireSafe(target === url && init.method === 'POST' && init.redirect === 'error');
      const signal = AbortSignal.any([init.signal, AbortSignal.timeout(expiresAt - active())]);
      signal.throwIfAborted();
      // The SDK may finish this read after timeout. Never continue to a
      // send on a late result, changed winner, expired visit or tablet stop.
      const result = await app.connections().getConnectionCredentials(connectionLinkName);
      signal.throwIfAborted();
      active();
      const value = authorization(result);
      await recheck(signal);
      active();
      signal.throwIfAborted();
      return sendOnce(url, { ...init, signal }, value);
    } });
  const adapter = createZohoMailAdapter({ enabled: true, aliasOnly: true, projectId, orgId, environment,
    dataCenter, mailFrom, qaMailbox, keySecret, now: active, timeoutMs, outbound });
  return { active, async submit(packet, options, guard) {
    requireSafe(recheck === undefined && typeof guard === 'function');
    recheck = guard;
    try { return await adapter.submit(packet, options); }
    finally { recheck = null; } // Spent even on timeout. Release the private worker closure.
  } };
}

const settingsKeys = ['enabled', 'aliasOnly', 'app', 'approval', 'keySecret', 'now', 'timeoutMs'];

function createDevelopmentMailSender(settings = {}, dependencies) {
  if (settings.enabled !== true) return createZohoMailAdapter({ aliasOnly: true });
  exact(settings, settingsKeys);
  exact(settings.approval, [...approvalKeys, 'visitKey']);
  const { visitKey, projectId } = settings.approval;
  requireSafe(typeof visitKey === 'string' && /^[a-f0-9]{64}$/.test(visitKey));
  const { takeAliasDispatch } = require('./notifications');
  const sender = transport(settings, dependencies);
  return Object.freeze({ mailAliasOnly: true, mailProjectId: projectId, async submit(packet, options) {
    return sender.submit(packet, options, takeAliasDispatch(packet, options, visitKey));
  } });
}

function createDevelopmentChallengeSender(settings = {}, dependencies) {
  if (settings.enabled !== true) return undefined;
  exact(settings, [...settingsKeys, 'binding', 'auditor']);
  exact(settings.approval, [...approvalKeys, 'intent']);
  const { challengeSender } = require('./alias-challenge-send');
  return challengeSender(settings, transport(settings, dependencies), dependencies);
}

module.exports = { createDevelopmentMailSender, createDevelopmentChallengeSender };
