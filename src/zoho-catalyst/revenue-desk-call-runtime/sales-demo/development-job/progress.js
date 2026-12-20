'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../../launch-catch-handoff');
const { keyedDigest } = require('../../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('../ledger');
const { hash, HEX, ID, visitTransition } = require('../visit-journal');
const { findLink } = require('../tablet-binding');
const { boundedInsert, developmentSdkReady } = require('../catalyst-insert');
const { insertEffectOnce } = require('../catalyst-effect-insert');
const { createEffectRows, TABLE } = require('../catalyst-effect-records');
const { progressCodec } = require('../telnyx-progress');

const fields = ['projectId', 'poolId', 'operatorDigest', 'revision', 'stopRevision', 'expiresAt'];
const idMatches = (expected, id) => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === expected;

// The namespace is reproducible from the private review packet, not a
// production credential. Only the boolean stop marker can be encrypted here.
// Renewing a build deadline cannot generate a new storage key for this visit.
function marker(binding) {
  const { projectId, poolId, operatorDigest, revision, stopRevision, expiresAt } = binding;
  check(Object.getPrototypeOf(binding) === Object.prototype && Reflect.ownKeys(binding).length === fields.length
    && fields.every(k => Object.hasOwn(binding, k) && typeof binding[k] === 'string')
    && ID.test(projectId) && ID.test(poolId) && [operatorDigest, revision, stopRevision].every(s => HEX.test(s))
    && new Set([operatorDigest, revision, stopRevision]).size === 3
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(expiresAt)
    && new Date(expiresAt).toISOString() === expiresAt.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z'));
  const namespace = hash(JSON.stringify(['stopped-practice/1', projectId, operatorDigest, revision, stopRevision]));
  const { callOperation, progressRow } = createEffectRows(namespace);
  const seal = (...parts) => keyedDigest(namespace, 'telnyx-demo-v1', parts);
  const codec = progressCodec({ projectId, seal, release: namespace });
  const call = codec.address(revision, stopRevision);
  const operation = callOperation(projectId, 'progress/blocked', call);
  function create() {
    const content = codec.encode(call, 'blocked', true);
    return progressRow(operation, { content, command: null }, randomUUID());
  }
  function verify(row) {
    check(typeof row?.ROWID === 'string' && ID.test(row.ROWID) && typeof row.OWNER === 'string'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.OWNER)
      && typeof row.CONTENT === 'string' && row.CONTENT.length <= 256);
    const value = JSON.parse(row.CONTENT);
    check(value.command === null && typeof value.content === 'string');
    const expected = progressRow(operation, { content: value.content, command: null }, row.OWNER);
    check(Object.entries(expected).every(([name, field]) => row[name] === field)
      && codec.open(call, 'blocked', value) === true);
    return true;
  }
  return { operation, create, verify };
}

// A delayed independent audit can verify an expired package. This function
// is deliberately unable to initialize the SDK or perform an insert.
function verifyStoredStop(binding, row) {
  return marker(binding).verify(row);
}

function createProgressJob({ binding, initialize, now = Date.now, ready = developmentSdkReady,
  insert = insertEffectOnce, version = process.versions.node }) {
  let spent = false;
  return async function checkStorage(job, context) {
    try {
      check(!spent);
      spent = true;
      const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
      check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1)) && ready());
      const proof = marker(binding);
      const { projectId, poolId, operatorDigest: operator, revision, stopRevision } = binding;
      const until = Date.parse(binding.expiresAt);
      const budget = () => {
        const left = until - now();
        check(Number.isSafeInteger(left) && left > 0 && left <= 7200000);
        return Math.min(4500, left);
      };
      budget();
      const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
      check(idMatches(projectId, job.getProjectDetails()?.id) && pool?.type === 'Function' && idMatches(poolId, pool.id)
        && isDeepStrictEqual(job.getAllJobParams(), { mode: 'verify_stopped_visit' }));
      const app = initialize(context, { scope: 'admin' });
      const config = Object.freeze(app.config);
      check(config.projectId === projectId && config.environment?.toLowerCase() === 'development'
        && app.credential.strictScope === true && app.credential.getCurrentUser() === 'admin');
      const scope = { operator, projectId, revision };
      const sql = 'SELECT * FROM ' + TABLE + " WHERE OPERATION_KEY = '" + proof.operation + "' LIMIT 2";
      const rows = async () => unwrapRows(await bounded(() => app.zcql().executeZCQLQuery(sql), budget()), TABLE);
      const confirmClosed = async () => {
        const { original, next } = await visitTransition(app, operator, revision, now, budget());
        check(next?.revision === stopRevision && next.visit === null && next.at < original.visit.expiresAt
          && isDeepStrictEqual(original.visit, {
            companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain',
            services: ['Drains', 'Fixtures'], serviceArea: ['00010', '00011'], expiresAt: original.visit.expiresAt,
          }) && await findLink(app, scope, budget()) === null && app.config === config);
      };
      await confirmClosed();
      check((await rows()).length === 0);
      const candidate = proof.create();
      // Never retry on a timeout. Even on a successful transport the operator
      // must confirm the complete table delta with an independent principal.
      const result = await boundedInsert({ bounded, insert, target: Object.freeze({ app, projectId }),
        row: candidate, timeoutMs: budget(), requireCurrent() {
          budget();
          check(app.config === config);
        } });
      check(result === 'success');
      const actual = await rows();
      check(actual.length === 1 && actual[0].SEAL === candidate.SEAL && proof.verify(actual[0]));
      await confirmClosed();
      budget();
    } catch {
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
}

let run;
module.exports = function progressCheck(job, context) {
  try {
    run ??= createProgressJob({ binding: require('./progress-binding.json'),
      initialize: (ctx, options) => require('zcatalyst-sdk-node').initialize(ctx, options) });
  } catch {
    return context.closeWithFailure();
  }
  return run(job, context);
};
module.exports.createProgressJob = createProgressJob;
module.exports.verifyStoredStop = verifyStoredStop;
