'use strict';

const { createHash, createPublicKey, randomUUID } = require('node:crypto');
const { readRawBody, json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { developmentSdkReady, tableInsert } = require('./catalyst-insert');
const { wrapRegistration } = require('./alias-event');
const { callbackHost, callbackReader, invocationAdmin } = require('./development-invocation');

const TABLE = 'DemoMailEnrollmentV1';
const ID = /^[1-9]\d{0,29}$/;
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FIELDS = ['projectId', 'origin', 'enrollmentId', 'ruleDigest', 'opensAt', 'expiresAt', 'wrappingKey'];
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const write = tableInsert(TABLE, ['OPERATION_KEY', 'OWNER', 'CONTENT'], row =>
  HEX.test(row.OPERATION_KEY) && UUID.test(row.OWNER) && /^[A-Za-z0-9_-]{512}$/.test(row.CONTENT));

function check(ok) {
  if (!ok) throw new Error('Mail enrollment unavailable.');
}

function registration(binding) {
  check(binding && Object.getPrototypeOf(binding) === Object.prototype
    && Reflect.ownKeys(binding).length === FIELDS.length && FIELDS.every(k => Object.hasOwn(binding, k)));
  const { projectId, origin, enrollmentId, ruleDigest, opensAt, expiresAt, wrappingKey } = binding;
  check([projectId, origin, enrollmentId, ruleDigest, wrappingKey].every(v => typeof v === 'string')
    && ID.test(projectId) && HEX.test(enrollmentId) && HEX.test(ruleDigest) && enrollmentId !== ruleDigest
    && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.development\.catalystserverless\.com$/.test(origin)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && opensAt > 0
    && expiresAt > opensAt && expiresAt - opensAt <= 300000 && wrappingKey.length <= 640);
  const key = createPublicKey({ key: Buffer.from(wrappingKey, 'base64'), format: 'der', type: 'spki' });
  check(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === 3072
    && key.asymmetricKeyDetails.publicExponent === 65537n
    && key.export({ format: 'der', type: 'spki' }).toString('base64') === wrappingKey);
  // Changing the clock, rule or encryption key must not create a fresh slot.
  const operation = digest('demo-mail-registration/1', projectId, enrollmentId);
  return { operation, projectId, host: new URL(origin).host, key, opensAt, expiresAt,
    label(owner) {
      check(typeof owner === 'string' && UUID.test(owner));
      return Buffer.from(digest('demo-mail-wrap/1', operation, owner, origin, ruleDigest, opensAt, expiresAt,
        wrappingKey), 'hex');
    } };
}

// A separate, short-lived build for the same URL used by the delivery
// function. A self-signed setup packet can occupy a slot, never promote it.
function createEnrollment({ binding, initialize, now = Date.now, ready = developmentSdkReady,
  insert = write, version = process.versions.node }) {
  const { operation, host, projectId, key, opensAt, expiresAt, label } = registration(binding);
  const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
  check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1)));
  const query = 'SELECT * FROM ' + TABLE + " WHERE OPERATION_KEY = '" + operation + "' LIMIT 2";
  const snapshot = { ...binding };
  let spent = false;
  return async function enroll(req, res) {
    let accepted = false, closed = false, timer;
    const start = now();
    const remaining = () => {
      const at = now();
      check(!closed && !req.aborted && ready() && Number.isSafeInteger(start) && start >= opensAt && at >= start
        && Number.isSafeInteger(at) && at < expiresAt && at - start < 4500
        && FIELDS.every(k => snapshot[k] === binding[k]));
      return Math.min(expiresAt - at, 4500 - (at - start));
    };
    async function run() {
      check(!spent && req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(req.url)
        && req.body === undefined && req.rawBody === undefined && !req.readableEncoding);
      const headers = [...req.rawHeaders];
      const fields = new Map();
      for (let i = 0; i < headers.length; i += 2) {
        const name = headers[i].toLowerCase();
        check(!fields.has(name) && !['cookie', 'authorization', 'content-encoding'].includes(name));
        fields.set(name, headers[i + 1]);
      }
      check(fields.get('host').toLowerCase().replace(/:443$/, '') === host
        && fields.get('x-zc-projectid') === projectId && fields.get('x-zc-environment').toLowerCase() === 'development'
        && fields.has('x-hook-secret') && fields.has('x-hook-signature'));
      const invocation = callbackHost(req, snapshot.origin, projectId);
      const raw = await readRawBody(req, { maximumBytes: 8192, timeoutMs: remaining() });
      check(!req.aborted && !req.rawTrailers?.length);
      const owner = randomUUID();
      const content = wrapRegistration(raw, headers, key, label(owner));
      const row = Object.freeze({ OPERATION_KEY: operation, OWNER: owner, CONTENT: content });
      remaining();
      // The raw enrollment includes the one-time signing secret. Only the
      // frozen platform headers can reach SDK initialization or storage.
      const app = invocationAdmin(invocation, projectId, initialize);
      const confirmHost = callbackReader(req, snapshot.origin, projectId, invocation, app);
      const config = app.config;
      const active = () => {
        remaining();
        check(confirmHost(req) === app && app.config === config && config.projectId === projectId
          && config.environment?.toLowerCase() === 'development' && app.credential.strictScope === true
          && app.credential.getCurrentUser() === 'admin' && app.credential.getCurrentUserType() === 'admin');
      };
      const read = async () => {
        active();
        const result = await app.zcql().executeZCQLQuery(query);
        active();
        return unwrapRows(result, TABLE);
      };
      check((await read()).length === 0 && !spent);
      active();
      spent = true;
      let outcome = 'unknown';
      try {
        outcome = await insert(Object.freeze({ app, projectId }), row, () => { active(); return true; });
      }
      catch { /* No retry. Only the complete persisted candidate can reconcile a lost response. */ }
      const saved = await read();
      check(['success', 'unknown'].includes(outcome) && saved.length === 1
        && typeof saved[0].ROWID === 'string' && ID.test(saved[0].ROWID)
        && Object.entries(row).every(([name, value]) => saved[0][name] === value));
    }
    try {
      const budget = remaining();
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { closed = true; reject(new Error('Enrollment timed out.')); }, budget);
      });
      await Promise.race([run(), timeout]);
      remaining();
      accepted = true;
    } catch { /* Keep all request, SDK and verification details private. */ }
    finally { closed = true; clearTimeout(timer); }
    json(res, accepted ? 200 : 409, { accepted });
  };
}

let enroll;
module.exports = async function entry(req, res) {
  try {
    enroll ??= createEnrollment({ binding: require('./enrollment-binding.json'),
      initialize: (request, options) => require('zcatalyst-sdk-node').initialize(request, options) });
    await enroll(req, res);
  } catch { if (!res.headersSent) json(res, 409, { accepted: false }); }
};
module.exports.createEnrollment = createEnrollment;
module.exports.registration = registration;
