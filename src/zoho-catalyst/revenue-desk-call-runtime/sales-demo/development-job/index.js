'use strict';

const { createHash } = require('node:crypto');
const { bounded } = require('../../launch-catch-handoff');
const { intake } = require('../telnyx-intake');
const { createEffectRows, TABLE } = require('../catalyst-effects');
const { check } = require('../ledger');

const MAX_WINDOW_MS = 2 * 60 * 60 * 1000;

function exact(value, names) {
  check(value && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function matchesId(configured, actual) {
  return typeof configured === 'string' && /^[1-9][0-9]{0,29}$/.test(configured)
    && (typeof actual === 'string' || Number.isSafeInteger(actual)) && String(actual) === configured;
}

function remaining(until, now) {
  const at = now();
  check(Number.isSafeInteger(at) && at < until && until - at <= MAX_WINDOW_MS);
  return Math.min(5000, until - at);
}

// The package pins a public synthetic namespace, never a secret or proof of
// consent. No admission, conversation, confirmed-at or delivery event exists.
function requestRow({ projectId, poolId, expiresAt }) {
  const report = JSON.stringify(intake({ services: ['Drains'], serviceArea: ['00010'] }, {
    caller_name: 'Alex Sample', customer_type: 'new', callback_number: '+12025550109',
    callback_confirmed: true, issue: 'Fictional slow drain', summary: 'Corrected from (202) 555-0107',
    service_address: '12 Example Lane 00010', zip: '00010', service: 'Drains', urgency: 'routine',
    requested_action: 'callback', sensitive_data_detected: false,
  }));
  const namespace = createHash('sha256').update(JSON.stringify([
    'synthetic-request-proof-v1', projectId, poolId, expiresAt,
  ])).digest('hex');
  const { effect, digest } = createEffectRows(namespace);
  return effect('request', digest('synthetic-request'), digest('synthetic-content', report), report);
}

function createProofJob({ binding, env, initialize, now = Date.now, nodeVersion = process.versions.node }) {
  let attempted = false;
  return async function proveRequest(job, context) {
    try {
      const version = /^24\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(nodeVersion);
      check(version && (+version[1] > 22 || (+version[1] === 22 && +version[2] >= 1)));
      check(!attempted && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
        && env.ZC_SECURE?.toLowerCase() !== 'override'
        && !Object.hasOwn(env, 'X_ZOHO_CATALYST_REQ_RETRY'));
      exact(binding, ['projectId', 'poolId', 'expiresAt']);
      const { projectId, poolId, expiresAt } = binding;
      check(typeof expiresAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiresAt));
      const until = Date.parse(expiresAt);
      check(Number.isFinite(until) && new Date(until).toISOString() === (expiresAt.includes('.') ? expiresAt : expiresAt.replace('Z', '.000Z')));
      remaining(until, now);
      const params = job.getAllJobParams();
      exact(params, ['mode']);
      const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
      check(params.mode === 'request_proof' && matchesId(projectId, job.getProjectDetails()?.id)
        && matchesId(poolId, pool?.id) && pool.type === 'Function');

      const row = requestRow(binding);
      const table = initialize(context).datastore().table(TABLE);
      // One application call. A cold start or SDK transport retry can reach
      // the table again. Its unique keys must reject repeats of this package.
      attempted = true;
      const result = await bounded(() => {
        remaining(until, now);
        return table.insertRow(row);
      }, remaining(until, now));
      remaining(until, now);
      check(typeof result?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(result.ROWID));
    } catch {
      // A timeout cannot establish absence. Inspect independently, never retry.
      return context.closeWithFailure();
    }
    // This acknowledges the insert response only. A different principal must
    // read back the encrypted request and constraints before accepting proof.
    return context.closeWithSuccess();
  };
}

let handler;
module.exports = function requestProof(job, context) {
  try {
    handler ??= createProofJob({ binding: require('./binding.json'), env: process.env,
      initialize: ctx => require('zcatalyst-sdk-node').initialize(ctx) });
  } catch {
    return context.closeWithFailure();
  }
  return handler(job, context);
};
module.exports.createProofJob = createProofJob;
