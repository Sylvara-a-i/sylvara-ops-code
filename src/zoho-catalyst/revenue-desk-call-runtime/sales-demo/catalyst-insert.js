'use strict';

const { Readable } = require('node:stream');
const { types, debuglog } = require('node:util');
const { createHash } = require('node:crypto');

const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const OWNER = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Capture only own string fields before asynchronous SDK authentication.
function snapshot(row, columns) {
  if (!row || types.isProxy(row) || Reflect.ownKeys(row).length !== columns.length) return;
  const copy = Object.create(null);
  for (const name of columns) {
    const value = Object.getOwnPropertyDescriptor(row, name)?.value;
    if (typeof value !== 'string' || !value) return;
    copy[name] = value;
  }
  return copy;
}

// A node24 manifest and a patched build machine do not establish the
// running Function's patch. Previously deployed workers can be older.
function supportedRuntime() {
  const version = process.versions?.node;
  const parts = typeof version === 'string' && /^24\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!parts) return false;
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  return Number.isSafeInteger(minor) && Number.isSafeInteger(patch)
    && (minor > 22 || (minor === 22 && patch >= 1));
}

// Apply the same transport checks before authenticating a tablet GET and
// immediately before a write. The SDK caches its effective origin on load.
function developmentSdkReady() {
  if (!supportedRuntime() || process.env.X_ZOHO_CATALYST_ENVIRONMENT !== 'Development'
    || process.env.ZC_SECURE?.toLowerCase() === 'override'
    || Object.hasOwn(process.env, 'X_ZOHO_CATALYST_REQ_RETRY')
    || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_DEBUG
    || debuglog('http').enabled || debuglog('https').enabled || debuglog('net').enabled
    || require('zcatalyst-sdk-node/package.json').version !== '3.4.0') return false;
  const constants = require('zcatalyst-sdk-node/lib/utils/constants').default;
  const { logOptions } = require('zcatalyst-sdk-node/lib/utils/logger').LOGGER;
  return logOptions.enable_debug === false && logOptions.enable_fine === false
    && constants.IS_LOCAL === 'false' && constants.CATALYST_ORIGIN === 'https://api.catalyst.zoho.com'
    && constants.REQ_RETRY_THRESHOLD === 2;
}

// The host supplies an independently pinned projectId and freezes app.config
// before sharing the app. SDK 3.4.0 reads this object after awaiting auth.
function client({ app, projectId }, name) {
  if (typeof projectId !== 'string' || !ID.test(projectId) || !developmentSdkReady()) return;
  const { CatalystApp } = require('zcatalyst-sdk-node/lib/catalyst-app');
  const { CatalystCredential } = require('zcatalyst-sdk-node/lib/utils/credential');
  const { AuthorizedHttpClient } = require('zcatalyst-sdk-node/lib/utils/api-request');
  if (types.isProxy(app) || !(app instanceof CatalystApp)
    || !(app.credential instanceof CatalystCredential) || !Object.isFrozen(app.config)
    || app.config.projectId !== projectId
    || app.config.environment?.toLowerCase() !== 'development'
    || typeof app.config.projectKey !== 'string' || !app.config.projectKey
    || app.authenticateRequest !== CatalystApp.prototype.authenticateRequest
    || app.datastore !== CatalystApp.prototype.datastore) return;
  const table = app.datastore().table(name);
  const { requester } = table;
  if (table.identifier === name && !types.isProxy(requester) && requester instanceof AuthorizedHttpClient
    && requester.app === app && requester.send === AuthorizedHttpClient.prototype.send) return requester;
}

// A timeout does not cancel a pending SDK login. Close the attempt before
// independent readback, even if that login completes after an empty lookup.
// Hosts supply their existing timer and synchronous, throw-on-failure guard.
async function boundedInsert({ bounded, insert, target, row, timeoutMs, requireCurrent, confirmAlias }) {
  const deadline = performance.now() + timeoutMs;
  let open = true;
  let attempted = false;
  function beforeWrite() {
    if (requireCurrent() !== undefined || !open || !(performance.now() < deadline)) {
      throw new Error('Development insert unavailable.');
    }
    return true;
  }
  try {
    return await bounded(() => {
      beforeWrite();
      attempted = true;
      if (confirmAlias !== undefined) return insert(target, row, beforeWrite, confirmAlias);
      return insert(target, row, beforeWrite);
    }, timeoutMs);
  } catch (error) {
    if (!attempted) throw error;
    // After dispatch, a lost reply requires independent reconciliation.
    return 'unknown';
  } finally {
    open = false;
  }
}

// Both private writers and the operator pin their table and exact row shape
// at module load. No caller input can select the destination or columns.
function tableInsert(name, columns, accepts) {
  if (!['DemoOperatorEventsV1', 'DemoDirectVisitsV1', 'DemoVoiceEffectsV1', 'DemoMailEnrollmentV1'].includes(name)) {
    throw new Error('Invalid Development table.');
  }
  const fields = Object.freeze([...columns]);
  return async (writer, row, beforeWrite, confirmAlias) => {
    try {
      const copy = snapshot(row, fields);
      const { app, projectId } = writer;
      if (!copy || !accepts(copy, app)) return 'unknown';
      if (confirmAlias !== undefined && (name !== 'DemoVoiceEffectsV1' || copy.KIND !== 'alias_arrival'
        || typeof beforeWrite !== 'function' || typeof confirmAlias !== 'function')) return 'unknown';
      const { config, credential } = app;
      const requester = client(writer, name);
      if (requester) return await send(requester, name, copy, () =>
        writer.app === app && writer.projectId === projectId && app.config === config
        && app.credential === credential && client(writer, name) === requester && accepts(copy, app)
        && (beforeWrite === undefined || beforeWrite() === true), confirmAlias);
    } catch {
      // No provider error objects or payloads cross this boundary. Never replay.
    }
    return 'unknown';
  };
}

// SDK 3.4.0 authenticates before consuming the body. A different worker
// can Stop the direct visit during login. Keep the proof inside the same
// insert deadline, with a synchronous final check immediately before push.
function insertBody(bytes, beforeWrite, confirmAlias) {
  if (confirmAlias) return new Readable({
    async read() {
      try {
        if (!beforeWrite() || await confirmAlias() !== true || this.destroyed || !beforeWrite()) {
          throw new Error('Development insert unavailable.');
        }
        this.push(bytes);
        this.push(null);
      } catch { this.destroy(new Error('Development insert unavailable.')); }
    },
  });
  return Readable.from((function* () {
    if (beforeWrite() !== true) throw new Error('Development insert unavailable.');
    yield bytes;
  })());
}

// These are transport outcomes only. The independent reader must verify
// the complete winner before the caller acts on any saved record.
async function send(requester, name, row, beforeWrite, confirmAlias) {
  const bytes = Buffer.from(JSON.stringify([row]));
  const data = insertBody(bytes, beforeWrite, confirmAlias);
  // On a body error the SDK ends the request with a nonzero Content-Length.
  // Cancel that socket first so the peer cannot wait for the missing bytes.
  const pipe = data.pipe;
  data.pipe = function (request, ...args) {
    this.prependOnceListener('error', () => request.destroy());
    return pipe.call(this, request, ...args);
  };
  let response;
  try {
    // SDK 3.4.0 retries JSON inserts after socket errors. Only a raw request
    // stream bypasses that retry. Keep normal JSON response decoding.
    response = await requester.send({
      method: 'POST', path: '/table/' + name + '/row', catalyst: true, user: 'user',
      type: 'raw', data, headers: { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) },
    });
  } catch (error) {
    if (data.readableEnded && error && !types.isProxy(error)
      && Object.getOwnPropertyDescriptor(error, 'statusCode')?.value === 409
      && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'DUPLICATE_VALUE') return 'duplicate';
    return 'unknown';
  }
  const result = response.data;
  const saved = result?.data?.[0];
  if (data.readableEnded && [200, 201].includes(response.statusCode)
    && result.status === 'success' && Array.isArray(result.data) && result.data.length === 1
    && typeof saved?.ROWID === 'string' && ID.test(saved.ROWID)
    && Object.keys(row).every(key => !Object.hasOwn(saved, key) || saved[key] === row[key])) return 'success';
  return 'unknown';
}

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const journalColumns = ['OPERATION_KEY', 'REVISION_KEY', 'EVENT_KIND', 'CONTENT'];
function journalRow(row, app) {
  // Catalyst 3.4.0 ignores request-level scope switches for the strict
  // admin app. Never let a default, switchable or end-user app write here.
  if (app.credential?.strictScope !== true || app.credential.getCurrentUser() !== 'admin'
    || !HEX.test(row.OPERATION_KEY) || !HEX.test(row.REVISION_KEY)
    || Buffer.byteLength(row.CONTENT) > 10000) return false;
  const data = JSON.parse(row.CONTENT);
  if (row.EVENT_KIND === 'telephone_visit') {
    const { visitKey, seal } = data;
    return typeof visitKey === 'string' && HEX.test(visitKey) && typeof seal === 'string' && HEX.test(seal)
      && row.CONTENT === JSON.stringify({ visitKey, seal })
      && row.REVISION_KEY === digest(['telephone-visit-v1', visitKey]);
  }
  if (row.EVENT_KIND === 'failure_review') {
    const { id, at, seal } = data;
    return typeof id === 'string' && OWNER.test(id) && Number.isSafeInteger(at) && at > 0
      && typeof seal === 'string' && HEX.test(seal) && row.CONTENT === JSON.stringify({ id, at, seal })
      && row.REVISION_KEY === digest(['failure-review-v1', row.OPERATION_KEY, row.CONTENT]);
  }
  const { operator, at, id, visit, setupMs, source } = data;
  return row.EVENT_KIND === 'visit' && typeof operator === 'string' && HEX.test(operator)
    && Number.isSafeInteger(at) && at > 0 && typeof id === 'string' && OWNER.test(id)
    && (visit === null ? setupMs === undefined
      : visit && visit.expiresAt === at + 900000 && Number.isSafeInteger(setupMs) && setupMs >= 0 && setupMs < at)
    && (source === undefined || (visit && ['isolated', 'selected'].includes(source)))
    && row.CONTENT === JSON.stringify({ operator, at, id, visit, setupMs, source })
    && row.REVISION_KEY === digest(['visit', row.OPERATION_KEY, row.CONTENT]);
}

const insertOperatorOnce = tableInsert('DemoOperatorEventsV1', journalColumns, journalRow);
const insertDirectVisitOnce = tableInsert('DemoDirectVisitsV1', journalColumns, journalRow);

module.exports = { boundedInsert, developmentSdkReady, insertOperatorOnce, insertDirectVisitOnce, tableInsert };
