'use strict';

const { Readable } = require('node:stream');
const { types } = require('node:util');
const { TABLE } = require('./catalyst-effect-records');

const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const OWNER = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hashes = ['OPERATION_KEY', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY', 'BINDING', 'SEAL'];
const columns = [...hashes, 'OWNER', 'KIND', 'CONTENT'];
const kinds = new Set(['admission', 'reservation', 'request', 'notification', 'submission', 'inbox',
  'office', 'answer', 'answer_receipt', 'call_stop', 'call_progress', 'playback_start', 'gather', 'ai_assistant_start']);

// The caller constructs and seals the effect. Take an immutable wire snapshot
// of exactly its nine values before any asynchronous authentication work.
function snapshot(row) {
  if (!row || types.isProxy(row) || Reflect.ownKeys(row).length !== columns.length) return;
  const copy = Object.create(null);
  for (const name of columns) {
    const value = Object.getOwnPropertyDescriptor(row, name)?.value;
    if (typeof value !== 'string' || !value) return;
    copy[name] = value;
  }
  if (hashes.every(key => HEX.test(copy[key])) && OWNER.test(copy.OWNER) && kinds.has(copy.KIND)
    && Buffer.byteLength(copy.CONTENT) <= 8000) return copy;
}

// The host supplies an independently pinned projectId and freezes app.config
// before sharing the app. SDK 3.4.0 reads this object after awaiting auth.
function client({ app, projectId }) {
  if (process.env.X_ZOHO_CATALYST_ENVIRONMENT !== 'Development'
    || process.env.ZC_SECURE?.toLowerCase() === 'override'
    || Object.hasOwn(process.env, 'X_ZOHO_CATALYST_REQ_RETRY')
    || typeof projectId !== 'string' || !ID.test(projectId)
    || require('zcatalyst-sdk-node/package.json').version !== '3.4.0') return;
  const constants = require('zcatalyst-sdk-node/lib/utils/constants').default;
  const { CatalystApp } = require('zcatalyst-sdk-node/lib/catalyst-app');
  const { CatalystCredential } = require('zcatalyst-sdk-node/lib/utils/credential');
  const { AuthorizedHttpClient } = require('zcatalyst-sdk-node/lib/utils/api-request');
  if (constants.IS_LOCAL !== 'false' || constants.CATALYST_ORIGIN !== 'https://api.catalyst.zoho.com'
    || constants.REQ_RETRY_THRESHOLD !== 2 || types.isProxy(app) || !(app instanceof CatalystApp)
    || !(app.credential instanceof CatalystCredential) || !Object.isFrozen(app.config)
    || app.config.projectId !== projectId
    || app.config.environment?.toLowerCase() !== 'development'
    || typeof app.config.projectKey !== 'string' || !app.config.projectKey
    || app.authenticateRequest !== CatalystApp.prototype.authenticateRequest
    || app.datastore !== CatalystApp.prototype.datastore) return;
  const table = app.datastore().table(TABLE);
  const { requester } = table;
  if (table.identifier === TABLE && !types.isProxy(requester) && requester instanceof AuthorizedHttpClient
    && requester.app === app && requester.send === AuthorizedHttpClient.prototype.send) return requester;
}

// These are transport outcomes only. The independent reader must verify the
// complete sealed winner and any companion reservation before acting.
async function insertEffectOnce(writer, row) {
  try {
    const effect = snapshot(row);
    if (!effect) return 'unknown';
    const requester = client(writer);
    if (!requester) return 'unknown';
    const bytes = Buffer.from(JSON.stringify([effect]));
    const data = Readable.from([bytes]);
    let response;
    try {
      // SDK 3.4.0 retries JSON inserts after socket errors. Only a raw request
      // stream bypasses that retry. Keep normal JSON response decoding.
      response = await requester.send({
        method: 'POST', path: '/table/' + TABLE + '/row', catalyst: true, user: 'user',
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
      && columns.every(name => !Object.hasOwn(saved, name) || saved[name] === effect[name])) return 'success';
  } catch {
    // No provider error objects or payloads cross this boundary. Never replay.
  }
  return 'unknown';
}

module.exports = { insertEffectOnce };
