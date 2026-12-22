'use strict';

const { createHash } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');

const EVENTS = 'DemoOperatorEventsV1';
// Practice and direct sessions can be open in the same browser. Each needs
// its own head and unique predecessor keys, including the first Start.
const DIRECT_EVENTS = 'DemoDirectVisitsV1';
const TTL = 15 * 60 * 1000;
const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const hash = value => createHash('sha256').update(value).digest('hex');

class Refusal extends Error {}
function requireState(condition, code = 503) {
  if (!condition) throw new Refusal(String(code));
}

function configuration({ companyName, hours, preset, services, serviceArea }) {
  const list = (value, pattern, max) => {
    const items = value.split(',').map(x => x.trim());
    requireState(items.length <= max && items.every(x => pattern.test(x))
      && new Set(items).size === items.length, 400);
    return items;
  };
  requireState(/^[\p{L}\d][\p{L}\p{M}\d .,&'’()-]{0,95}$/u.test(companyName)
    && /^[\p{L}\d][\p{L}\d .,:/()–-]{0,119}$/u.test(hours)
    && ['drain', 'heater', 'cooling', 'garage'].includes(preset), 400);
  return { companyName, hours, preset,
    services: list(services, /^(Drains|Water heaters|Fixtures|Cooling|Heating|Garage doors|Springs)$/, 7),
    serviceArea: list(serviceArea, /^\d{5}$/, 32) };
}

function visitRecord(row, operator, now) {
  requireState(ID.test(row.ROWID) && row.EVENT_KIND === 'visit'
    && HEX.test(row.OPERATION_KEY) && row.REVISION_KEY === hash(JSON.stringify(['visit', row.OPERATION_KEY, row.CONTENT])));
  const { operator: owner, at, visit, setupMs, source } = JSON.parse(row.CONTENT);
  requireState(operator === owner && Number.isSafeInteger(at) && at > 0 && at <= now());
  requireState(setupMs === undefined || (visit && Number.isSafeInteger(setupMs) && setupMs >= 0 && setupMs < at));
  requireState(source === undefined || (visit && ['isolated', 'selected'].includes(source)));
  if (visit !== null) {
    const checked = configuration({ ...visit, services: visit.services.join(','), serviceArea: visit.serviceArea.join(',') });
    requireState(JSON.stringify({ ...checked, expiresAt: at + TTL }) === JSON.stringify(visit));
  }
  return { revision: row.REVISION_KEY, at, visit, setupMs, ...(source && { source }) };
}

// The two unique columns identify both sides of one transition. Reading
// them directly also works after the line has moved to another business.
async function visitTransition(app, operator, revision, now, timeoutMs, table = EVENTS) {
  requireState(table === EVENTS || table === DIRECT_EVENTS);
  requireState(HEX.test(revision) && app.config.environment?.toLowerCase() === 'development');
  async function lookup(column) {
    const sql = "SELECT * FROM " + table + " WHERE " + column + " = '" + revision + "' LIMIT 2";
    const rows = unwrapRows(await bounded(() => app.zcql().executeZCQLQuery(sql), timeoutMs), table);
    if (!rows.length) return null;
    requireState(rows.length === 1 && rows[0][column] === revision);
    return visitRecord(rows[0], operator, now);
  }
  const [original, next] = await Promise.all([lookup('REVISION_KEY'), lookup('OPERATION_KEY')]);
  requireState(original?.visit);
  // A replacement can directly follow an expired visit without an explicit Stop.
  if (next) requireState(next.at >= original.at && (!next.visit || next.at >= original.visit.expiresAt));
  return { original, next };
}

module.exports = { EVENTS, DIRECT_EVENTS, TTL, HEX, ID, hash, Refusal, requireState, configuration, visitRecord, visitTransition };
