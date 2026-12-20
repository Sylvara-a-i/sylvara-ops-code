'use strict';

const https = require('node:https');
const { Readable } = require('node:stream');
const { isDeepStrictEqual } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { bearer } = require('./development-telnyx-header');
const { bindAssignmentReadback, routePaths } = require('./telnyx-route');

const origin = 'https://api.telnyx.com/v2/';

// A fresh socket for each fixed GET. Redirects and retries are forbidden.
// The shared route reader limits and parses the bytes before using any row.
function get(url, authorization, signal) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { agent: false, method: 'GET', signal,
      headers: { Authorization: authorization, Accept: 'application/json' } }, response => {
      try {
        const media = response.headersDistinct?.['content-type'];
        check(!signal.aborted && response.statusCode === 200 && media?.length === 1
          && /^application\/json(?:\s*;|$)/i.test(media[0]));
        resolve({ url, status: 200, redirected: false, headers: new Headers({ 'content-type': media[0] }),
          body: Readable.toWeb(response) });
      } catch {
        response.destroy();
        reject(new Error('Assignment read unavailable.'));
      }
    });
    request.once('error', reject);
    request.end();
  });
}

// Bind the private connection only to assignment. Neither the connection
// nor an authenticated HTTP client is returned to the operator or caller.
function bindAssignmentInventory(settings, insert, ready, validateHost) {
  const { telnyx, selector, now, keySecret, visitKey } = settings;
  const { projectId, operator, revision } = selector;
  const { readback, tablet } = telnyx;
  exact(readback, ['accountRef', 'grant', 'readApproval']);
  const { accountRef, grant, readApproval } = readback;
  exact(grant, ['app', 'connectionId', 'expiresAt', 'grantDigest']);
  const { app, connectionId, expiresAt, grantDigest } = grant;
  const { config, credential, connections } = app;
  check(Object.isFrozen(grant) && Object.isFrozen(readback) && Object.isFrozen(config)
    && config.projectId === projectId && config.environment?.toLowerCase() === 'development'
    && typeof connectionId === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionId)
    && typeof grantDigest === 'string' && /^[a-f0-9]{64}$/.test(grantDigest)
    && Number.isSafeInteger(expiresAt) && typeof connections === 'function'
    && typeof readApproval === 'function' && readApproval !== tablet.readApproval && readApproval !== insert
    && app !== tablet.writer && app !== tablet.auditor);
  const inventory = { projectId, operator, revision, visitKey, accountRef, connectionId, expiresAt,
    grantDigest, providerEnforced: true, readOnly: true, assignmentOnly: true };
  let last = 0;
  function current() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < expiresAt && ready() === true
      && telnyx.readback === readback && readback.readApproval === readApproval && readback.grant === grant
      && grant.app === app && app.config === config && app.connections === connections
      && app.credential === credential && credential.strictScope === true
      && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin');
    last = at;
    return at;
  }
  async function review(ref, signal) {
    signal.throwIfAborted();
    current();
    const rows = structuredClone(await readApproval(ref, signal));
    signal.throwIfAborted();
    check(ref.visitKey === visitKey && Array.isArray(rows) && rows.length === 1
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
    check(grantDigest === keyedDigest(keySecret, 'development-assignment-grant-v1',
      [projectId, accountRef, connectionId, expiresAt, header]));
    check(isDeepStrictEqual(batch.approval, await review(batch.ref, signal)));
    remaining(batch, signal);
    return header;
  }
  const connection = Object.freeze({ enabled: true, environment: 'Development', connectionId,
    accountRef, expiresAt, readOnly: true, retries: 0, async fetch(url, init) {
      const { signal } = init;
      const batch = batches.get(signal);
      check(init.method === 'GET' && init.redirect === 'error' && init.cache === 'no-store'
        && !signal.aborted && batch?.paths.delete(url));
      batch.authorization ??= authorize(batch, signal);
      const header = await batch.authorization;
      const left = remaining(batch, signal);
      return get(url, header, AbortSignal.any([signal, AbortSignal.timeout(left)]));
    } });
  const bound = bindAssignmentReadback({ ...settings, telnyx: { ...telnyx,
    readback: { accountRef, connection, readApproval: approved } } }, insert);
  return Object.freeze({ current() { current(); bound.current(); }, readRoute: bound.readRoute });
}

module.exports = { bindAssignmentInventory };
