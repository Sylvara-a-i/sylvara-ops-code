'use strict';

const https = require('node:https');
const { Readable } = require('node:stream');
const { isDeepStrictEqual } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { bearer } = require('./development-telnyx-header');
const { routePaths } = require('./telnyx-route');

const origin = 'https://api.telnyx.com/v2/';

// A fresh socket for each fixed GET. Redirects and retries are forbidden.
// The shared route reader limits and parses the bytes before using any row.
function get(url, authorization, signal, finish) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { agent: false, method: 'GET', signal,
      headers: { Authorization: authorization, Accept: 'application/json' } }, response => {
      try {
        const media = response.headersDistinct?.['content-type'];
        check(!signal.aborted && response.statusCode === 200 && media?.length === 1
          && /^application\/json(?:\s*;|$)/i.test(media[0]));
        // Never let a truncated HTTP response or a withdrawn grant
        // complete the JSON read, even when the prefix parses.
        async function* checkedBody() {
          try {
            yield* response;
            signal.throwIfAborted();
            check(response.complete === true);
            await finish();
            signal.throwIfAborted();
          } finally { response.destroy(); }
        }
        resolve({ url, status: 200, redirected: false, headers: new Headers({ 'content-type': media[0] }),
          body: Readable.toWeb(Readable.from(checkedBody(), { objectMode: false })) });
      } catch {
        response.destroy();
        reject(new Error('Carrier read unavailable.'));
      }
    });
    request.once('error', reject);
    request.end();
  });
}

// The private caller supplies a fixed purpose and selector. Only the eight
// reviewed route paths can share a login. Call and conversation evidence
// each require a separate, current permission and an independent lookup.
function bindInventory(settings, selector, mode, ready, validateHost, independent) {
  const { telnyx, now, keySecret, timeoutMs } = settings;
  const { projectId, operator, revision, visitKey } = selector;
  const { readback, tablet } = telnyx;
  const assignment = mode === 'development_assignment_v04';
  const voice = mode === 'development_voice_v04';
  check(assignment || voice || mode === 'development_receipt_v04' || mode === 'development_alias_v04');
  exact(readback, ['accountRef', 'grant', 'readApproval', ...(assignment ? [] : ['selector', 'readAccess'])]);
  const { accountRef, grant, readApproval, readAccess } = readback;
  const { connectionId: applicationId, assistantId, assistantVersionId } = telnyx;
  const roles = [readApproval, ...(assignment ? [] : [readAccess]), tablet.readApproval, ...independent];
  check(roles.every(fn => typeof fn === 'function') && new Set(roles).size === roles.length);
  if (!assignment) {
    exact(selector, ['projectId', 'operator', 'revision', 'visitKey']);
    check(Object.isFrozen(selector) && selector === readback.selector
      && [operator, revision, visitKey].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)));
  }
  exact(grant, ['app', 'connectionId', 'expiresAt', 'grantDigest']);
  const { app, connectionId, expiresAt, grantDigest } = grant;
  const { config, credential, connections } = app;
  check(Object.isFrozen(grant) && Object.isFrozen(readback) && Object.isFrozen(config)
    && config.projectId === projectId && config.environment?.toLowerCase() === 'development'
    && typeof connectionId === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionId)
    && typeof grantDigest === 'string' && /^[a-f0-9]{64}$/.test(grantDigest)
    && Number.isSafeInteger(expiresAt) && typeof connections === 'function'
    && app !== tablet.writer && app !== tablet.auditor);
  const inventory = { projectId, operator, revision, visitKey, accountRef, connectionId, expiresAt,
    grantDigest, providerEnforced: true, readOnly: true, ...(assignment
      ? { assignmentOnly: true } : { mode, applicationId }) };
  let last = 0;
  function current() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < expiresAt && ready() === true
      && settings.telnyx === telnyx && settings.now === now && settings.keySecret === keySecret
      && settings.timeoutMs === timeoutMs && telnyx.readback === readback
      && telnyx.connectionId === applicationId && telnyx.assistantId === assistantId
      && telnyx.assistantVersionId === assistantVersionId
      && readback.readApproval === readApproval && readback.grant === grant
      && (assignment || (readback.readAccess === readAccess && readback.selector === selector))
      && grant.app === app && app.config === config && app.connections === connections
      && app.credential === credential && credential.strictScope === true
      && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin');
    last = at;
    return at;
  }
  async function review(ref, signal) {
    signal.throwIfAborted();
    current();
    check(ref.visitKey === visitKey);
    const rows = structuredClone(await readApproval(ref, signal));
    signal.throwIfAborted();
    check(Array.isArray(rows) && rows.length === 1 && rows[0].mode === mode
      && isDeepStrictEqual(rows[0].inventory, inventory) && current() < rows[0].expiresAt);
    return rows[0];
  }

  // Each parallel group gets one lookup. A new route check must reread
  // the credential. Never reuse it on another visit, worker or signal.
  const batches = new WeakMap();
  async function approved(ref, signal, end) {
    // Authentication and the eight requests share the original route
    // deadline, including any time already spent checking the host.
    check(Number.isFinite(end) && performance.now() < end);
    const approval = await review(ref, signal);
    check(performance.now() < end);
    if (!batches.has(signal)) {
      const paths = new Set(routePaths(approval).map(path => origin + path));
      batches.set(signal, { ref, approval, paths, end });
      signal.addEventListener('abort', () => batches.delete(signal), { once: true });
    }
    return [approval];
  }
  function remaining(batch, signal) {
    signal.throwIfAborted();
    validateHost();
    const left = Math.min(Math.min(expiresAt, batch.approval.expiresAt) - current(),
      Math.floor(batch.end - performance.now()));
    check(left > 0);
    return left;
  }
  async function authorize(batch, signal) {
    remaining(batch, signal);
    const header = bearer(await app.connections().getConnectionCredentials(connectionId));
    remaining(batch, signal);
    const purpose = assignment ? 'development-assignment-grant-v1' : mode + '/inventory-v1';
    check(grantDigest === keyedDigest(keySecret, purpose, [projectId, accountRef, connectionId, expiresAt, header]));
    if (voice) {
      // Different link names may still point to the same command credential.
      const c = telnyx.commands;
      check(c.grantDigest !== keyedDigest(keySecret, 'development-voice-grant-v1',
        [projectId, accountRef, c.connectionId, c.expiresAt, header]));
    }
    const refreshed = batch.resource ? await access(batch.resource, signal) : await review(batch.ref, signal);
    check(isDeepStrictEqual(batch.approval, refreshed));
    remaining(batch, signal);
    return header;
  }
  async function access(resource, signal) {
    signal.throwIfAborted();
    current();
    const rows = structuredClone(await readAccess(Object.freeze({ mode, visitKey, resource }), signal));
    signal.throwIfAborted();
    check(Array.isArray(rows) && rows.length === 1 && rows[0]?.status === 'verified_active'
      && rows[0].resource === resource && isDeepStrictEqual(rows[0].inventory, inventory)
      && Number.isSafeInteger(rows[0].expiresAt) && current() < rows[0].expiresAt);
    return rows[0];
  }
  async function single(url, signal, end) {
    // A monitor must retain its own narrow read permission after the
    // route is withdrawn. The display and arrival roles never inspect legs.
    check(!assignment && url.startsWith(origin) && Number.isFinite(end) && performance.now() < end);
    const path = url.slice(origin.length);
    check(/^ai\/conversations\/[a-zA-Z0-9_-]{1,128}$/.test(path) || (voice &&
      (path === 'connections/' + inventory.applicationId + '/active_calls'
        || /^calls\/(?:[a-zA-Z0-9_-]|%3A){1,512}$/.test(path))));
    const resource = keyedDigest(keySecret, mode + '/read-v1', [visitKey, path]);
    return { resource, approval: await access(resource, signal), end };
  }
  const connection = Object.freeze({ enabled: true, environment: 'Development', connectionId,
    accountRef, expiresAt, readOnly: true, retries: 0, async fetch(url, init) {
      const { signal } = init;
      check(init.method === 'GET' && init.redirect === 'error' && init.cache === 'no-store' && !signal.aborted);
      const batch = batches.get(signal) ?? await single(url, signal, init.end);
      if (!batch.resource) check(batch.paths.delete(url));
      batch.authorization ??= authorize(batch, signal);
      const header = await batch.authorization;
      const left = remaining(batch, signal);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(left)]);
      return get(url, header, deadline, async () => {
        remaining(batch, deadline);
        if (batch.resource) {
          check(isDeepStrictEqual(batch.approval, await access(batch.resource, deadline)));
          remaining(batch, deadline);
        }
      });
    } });
  return Object.freeze({ current, readback: Object.freeze({ accountRef, connection, readApproval: approved }) });
}

module.exports = { bindInventory };
