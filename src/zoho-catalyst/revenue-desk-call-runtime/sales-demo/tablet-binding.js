'use strict';

const { createHash } = require('node:crypto');
const { scenarios, validateScenario } = require('./visit-scenarios');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');

const TABLE = 'DemoOperatorEventsV1';
const DIGEST = /^[a-f0-9]{64}$/;
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function selector({ projectId, operator, revision }) {
  check(typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId)
    && typeof operator === 'string' && DIGEST.test(operator) && typeof revision === 'string' && DIGEST.test(revision));
  return digest('operator-visit-v1', projectId, operator, revision);
}

// Catalog selection normalizes order. Compare the exact distinct selections
// here and keep the original order in the sealed visit below.
function sameSelection(values, approved) {
  return Array.isArray(values) && Array.isArray(approved) && values.length > 0
    && values.length === approved.length && new Set(values).size === values.length
    && values.every(value => approved.includes(value));
}

// Only the approval host knows the telephone journal key. Neither the tablet
// nor the caller can choose a telephone assignment or sign a new association.
function linkFor(scope, plan, secret) {
  const { visit, revision, operator } = scope;
  const { route } = plan;
  check(validateScenario(visit) && scenarios[visit.preset].trade === (plan.trade || 'plumbing')
    && visit.companyName === plan.companyName && visit.hours === plan.hours
    && sameSelection(visit.services, plan.services) && sameSelection(visit.serviceArea, plan.serviceArea)
    && Number.isSafeInteger(visit.expiresAt) && route.expiresAt <= visit.expiresAt
    && route.opensAt >= visit.expiresAt - 900000 && route.expiresAt > route.opensAt
    && route.purpose === 'synthetic_demo_qa' && route.binding.environment === 'development'
    && route.binding.profile === 'sales_demo_v04' && DIGEST.test(route.visitKey));
  // Unique on both sides. Two otherwise identical business visits cannot
  // consume one telephone permit, or attach a second permit to one revision.
  const key = selector(scope);
  const reverse = digest('telephone-visit-v1', route.visitKey);
  const seal = keyedDigest(secret, 'tablet-assignment/1', [operator, revision, key, reverse,
    plan.owner, route.authorizationId, route.journeyId, route.visitKey, route.expiresAt, JSON.stringify(visit)]);
  return Object.freeze({ OPERATION_KEY: key, REVISION_KEY: reverse, EVENT_KIND: 'telephone_visit',
    CONTENT: JSON.stringify({ visitKey: route.visitKey, seal }) });
}

async function findLink(reader, scope, timeoutMs) {
  const key = selector(scope);
  check(reader.config.projectId === scope.projectId && reader.config.environment?.toLowerCase() === 'development');
  const sql = "SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '" + key + "' LIMIT 2";
  const rows = unwrapRows(await bounded(() => reader.zcql().executeZCQLQuery(sql), timeoutMs), TABLE);
  return decodeLink(rows, key);
}

// The successor and assignment have different unique operation keys. Keep
// the third slot to detect duplicates, and never use provider row order.
async function linkAndSuccessor(reader, scope, timeoutMs) {
  const key = selector(scope);
  const { revision, projectId } = scope;
  const { config } = reader;
  function requireTarget() {
    check(reader.config === config && config.projectId === projectId
      && config.environment?.toLowerCase() === 'development');
  }
  requireTarget();
  check(key !== revision);
  const sql = "SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '" + revision
    + "' OR OPERATION_KEY = '" + key + "' LIMIT 3";
  const rows = unwrapRows(await bounded(() => reader.zcql().executeZCQLQuery(sql), timeoutMs), TABLE);
  requireTarget();
  check(rows.length <= 2 && new Set(rows.map(row => row.ROWID)).size === rows.length
    && new Set(rows.map(row => row.OPERATION_KEY)).size === rows.length
    && rows.every(row => row.OPERATION_KEY === revision || row.OPERATION_KEY === key));
  const successor = rows.find(row => row.OPERATION_KEY === revision);
  return { successor, link: decodeLink(rows.filter(row => row.OPERATION_KEY === key), key) };
}

function decodeLink(rows, key) {
  if (!rows.length) return null;
  const [row] = rows;
  check(rows.length === 1 && row.EVENT_KIND === 'telephone_visit' && row.OPERATION_KEY === key
    && typeof row.ROWID === 'string' && /^[1-9]\d{0,29}$/.test(row.ROWID)
    && typeof row.CONTENT === 'string' && row.CONTENT.length <= 200);
  const { visitKey, seal } = JSON.parse(row.CONTENT);
  check(typeof visitKey === 'string' && DIGEST.test(visitKey) && typeof seal === 'string' && DIGEST.test(seal)
    && row.REVISION_KEY === digest('telephone-visit-v1', visitKey)
    && row.CONTENT === JSON.stringify({ visitKey, seal }));
  return Object.freeze({ visitKey, seal });
}

module.exports = { findLink, linkAndSuccessor, linkFor };
