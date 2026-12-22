'use strict';

const { createHash } = require('node:crypto');
const { scenarios, validateScenario } = require('./visit-scenarios');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { hash, visitRecord } = require('./visit-journal');
const { boundedInsert, insertOperatorOnce } = require('./catalyst-insert');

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

// This is a private preparation step. Successful readback conveys no right
// to issue a provider command. On ambiguity inspect both keys, never reclaim.
async function persistLink({ scope, plan, secret, writer, auditor, timeoutMs, insertAssignment = insertOperatorOnce,
  beforeInsert, requireCurrent }) {
  check(writer && auditor && writer !== auditor && typeof writer.datastore === 'function'
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const row = linkFor(scope, plan, secret);
  const prior = await findLink(auditor, scope, timeoutMs);
  // An earlier empty read cannot authorize repairing another host's
  // partial reservation. Reopen with fresh evidence of both records.
  if (beforeInsert) check(!prior);
  if (!prior) {
    // A lookup can outlive the permit. A failed guard is not a lost insert.
    if (beforeInsert) await beforeInsert();
    check(writer.config?.projectId === scope.projectId && writer.config.environment?.toLowerCase() === 'development');
    const target = Object.freeze({ app: writer, projectId: scope.projectId });
    const outcome = await boundedInsert({ bounded, insert: insertAssignment, target, row, timeoutMs, requireCurrent });
    // A definitive loser may see the winner's identical link before its
    // preparation time is stored. Only the winner may finish that pair.
    if (beforeInsert) check(outcome !== 'duplicate');
  }
  const observed = prior || await findLink(auditor, scope, timeoutMs);
  check(observed && JSON.stringify(observed) === row.CONTENT);
  return observed;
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

// Compare Catalyst calendar values on the same clock. Do not let a
// workstation timezone or a lexical fractional-second suffix break ties.
function creationTime(value) {
  const parts = typeof value === 'string'
    && /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,3})|:(\d{3}))?$/.exec(value);
  check(parts);
  // ZCQL returns :SSS in Development. Only decimal fractions can omit
  // trailing zeroes without changing their meaning.
  const millis = parts[4] ?? (parts[3] || '').padEnd(3, '0');
  const iso = parts[1] + 'T' + parts[2] + '.' + millis + 'Z';
  const time = Date.parse(iso);
  check(Number.isSafeInteger(time) && new Date(time).toISOString() === iso);
  return time;
}

// An assignment or signed arrival can be delayed until the next business
// starts. Never use that business as a fallback, even temporarily.
async function selectedJournal(reader, selection, now, timeoutMs, requireAccess, linked) {
  const { operator, projectId, revision, visitKey } = selection;
  const key = selector(selection);
  const { config } = reader;
  function current() {
    requireAccess();
    check(reader.config === config && config.projectId === projectId
      && config.environment?.toLowerCase() === 'development');
  }
  async function lookup(fields, where) {
    const sql = 'SELECT ' + fields.join(', ') + ' FROM ' + TABLE + ' WHERE ' + where;
    const result = await bounded(() => {
      // The deadline wrapper schedules work on a later microtask. Recheck
      // the grant here, including before the final ownership query.
      current();
      return reader.zcql().executeZCQLQuery(sql);
    }, timeoutMs);
    current();
    const rows = unwrapRows(result, TABLE);
    // The SDK can return flat rows or one table wrapper. Reject renamed
    // columns and unexpected payloads instead of guessing a field alias.
    check(result.every(entry => !Object.hasOwn(entry, TABLE) || Object.keys(entry).length === 1)
      && rows.every(row => Object.keys(row).length === fields.length && fields.every(k => Object.hasOwn(row, k))));
    return rows;
  }
  // A tied, missing or different head is insufficient evidence. Do not
  // follow an unknown chain. Only the approved Start and link need content.
  const [head, rows] = await Promise.all([
    lookup(['REVISION_KEY', 'CREATEDTIME'], "EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 2"),
    lookup(['ROWID', 'OPERATION_KEY', 'REVISION_KEY', 'EVENT_KIND', 'CONTENT'], "REVISION_KEY = '" + revision
      + (linked ? "' OR OPERATION_KEY = '" + key + "' LIMIT 3" : "' LIMIT 2")),
  ]);
  check((head.length === 1 || head.length === 2) && head[0].REVISION_KEY === revision
    && rows.length === (linked ? 2 : 1) && rows.every(row => typeof row.ROWID === 'string')
    && new Set(rows.map(row => row.ROWID)).size === rows.length);
  const start = rows.find(row => row.REVISION_KEY === revision);
  const newest = creationTime(head[0].CREATEDTIME);
  check(start && typeof start.OPERATION_KEY === 'string' && start.OPERATION_KEY !== revision && start.OPERATION_KEY !== key
    && (head.length === 1 ? start.OPERATION_KEY === hash('visit-v1:' + operator)
      : start.OPERATION_KEY === head[1].REVISION_KEY && newest > creationTime(head[1].CREATEDTIME)));
  const { visit } = visitRecord(start, operator, now);
  const link = linked ? decodeLink(rows.filter(row => row !== start), key) : null;
  check(visit && visit.expiresAt > now() && (!linked || (link && link.visitKey === visitKey)));
  // A successor (including Stop) or a second claimant on the predecessor
  // closes this read. Ask for identifiers only, even if the successor
  // belongs to a different company. Do not rely on ROWID sorting.
  const owners = await lookup(['ROWID'], "OPERATION_KEY = '" + start.OPERATION_KEY
    + "' OR OPERATION_KEY = '" + revision + "' LIMIT 2");
  check(owners.length === 1 && owners[0].ROWID === start.ROWID && visit.expiresAt > now());
  return { scope: { operator, projectId, revision, visit }, link };
}

// Before assignment there is no link to follow. Its own preimage and
// readback stay separate so a concurrent claimant cannot authorize a repair.
async function selectedStart(reader, selection, now, timeoutMs, requireAccess) {
  const { scope } = await selectedJournal(reader, selection, now, timeoutMs, requireAccess, false);
  return scope;
}

function selectedVisit(reader, selection, now, timeoutMs, signal, requireAccess) {
  return selectedJournal(reader, selection, now, timeoutMs, () => {
    signal.throwIfAborted();
    requireAccess();
  }, true);
}

module.exports = { findLink, linkAndSuccessor, linkFor, persistLink, selectedStart, selectedVisit };
