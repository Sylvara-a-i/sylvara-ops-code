'use strict';

const { types } = require('node:util');

const disabled = Object.freeze({ billingAuthority: false, postingCapability: false,
  synchronizationAttempted: false, chargeMinor: null });
const reference = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const envelope = ['groupRef', 'startOn', 'endOn', 'product', 'currency', 'sourceRef',
  'observedAtMs', 'complete', 'items'];
const pageFields = [...envelope, 'aggregationPeriod', 'updatedOn', 'pageSize', 'pageRef', 'nextRef'];
const statementFields = [...envelope, 'kind', 'current', 'issuedAtMs', 'voiceSubtotal'];
const itemFields = ['categoryRef', 'product', 'startOn', 'endOn', 'currency', 'unit', 'quantity', 'amount'];
const maxCategories = 10000;
const day = ms => new Date(ms).toISOString().slice(0, 10);

class Hold extends Error {}

function requireEvidence(ok, reason) {
  if (!ok) throw new Hold(reason);
}

function exact(value, fields) {
  if (!value || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).length !== fields.length) return false;
  const entries = Object.getOwnPropertyDescriptors(value);
  return fields.every(key => entries[key]?.enumerable && Object.hasOwn(entries[key], 'value'));
}

function records(rows, max) {
  requireEvidence(Array.isArray(rows) && !types.isProxy(rows) && Object.getPrototypeOf(rows) === Array.prototype
    && rows.length > 0 && rows.length <= max && Reflect.ownKeys(rows).length === rows.length + 1, 'incomplete');
  for (let i = 0; i < rows.length; i++) {
    const field = Object.getOwnPropertyDescriptor(rows, i);
    requireEvidence(field?.enumerable && Object.hasOwn(field, 'value'), 'incomplete');
  }
  return rows;
}

// Preserve both fractional usage and sub-cent estimates. Never round a
// category or convert a parsed JavaScript number back into a decimal.
function decimal(value) {
  requireEvidence(typeof value === 'string' && /^(?:0|[1-9]\d{0,23})(?:\.\d{1,12})?$/.test(value), 'decimal');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(12, '0'));
}

function format(value) {
  const digits = (value < 0n ? -value : value).toString().padStart(13, '0');
  const fraction = digits.slice(-12).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + digits.slice(0, -12) + (fraction ? '.' + fraction : '');
}

/** Compare one complete voice subtotal. Never partition a group by customer or call. */
function reviewCarrierStatement(scope, evidence, now = Date.now) {
  try {
    requireEvidence(exact(scope, ['groupRef', 'month', 'currency', 'maxAgeMs'])
      && reference(scope.groupRef) && typeof scope.month === 'string'
      && /^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/.test(scope.month)
      && typeof scope.currency === 'string' && /^[A-Z]{3}$/.test(scope.currency)
      && Number.isSafeInteger(scope.maxAgeMs) && scope.maxAgeMs > 0, 'scope');
    const { groupRef, month, currency, maxAgeMs } = scope;
    const [year, monthNumber] = month.split('-').map(Number);
    // Date.UTC is zero-based, so the 1-based month selects the following first.
    const closed = Date.UTC(year, monthNumber, 1);
    const startOn = month + '-01';
    const endOn = day(closed - 1);
    const at = now();
    requireEvidence(Number.isSafeInteger(at) && at >= closed, 'open_month');
    requireEvidence(exact(evidence, ['pages', 'statement']), 'incomplete');
    const { pages, statement } = evidence;
    const selected = row => row.product === 'voice' && row.startOn === startOn && row.endOn === endOn
      && row.currency === currency;
    function validate(source, fields) {
      requireEvidence(exact(source, fields) && source.complete === true && reference(source.sourceRef)
        && source.groupRef === groupRef && selected(source), 'source_scope');
      const read = source.observedAtMs;
      requireEvidence(Number.isSafeInteger(read) && read >= closed && read <= at && at - read <= maxAgeMs, 'stale');
    }
    function sum(items, categories) {
      let total = 0n;
      for (const item of items) {
        requireEvidence(exact(item, itemFields) && reference(item.categoryRef) && selected(item)
          && typeof item.unit === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(item.unit), 'detail');
        requireEvidence(!categories.has(item.categoryRef), 'duplicate_category');
        const amount = decimal(item.amount);
        categories.set(item.categoryRef, { unit: item.unit, quantity: decimal(item.quantity), amount });
        total += amount;
      }
      return total;
    }

    const billed = new Map();
    validate(statement, statementFields);
    requireEvidence(['final_invoice', 'final_usage_statement'].includes(statement.kind) && statement.current === true
      && Number.isSafeInteger(statement.issuedAtMs) && statement.issuedAtMs >= closed
      && statement.issuedAtMs <= statement.observedAtMs, 'final_statement');
    const final = sum(records(statement.items, maxCategories), billed);
    requireEvidence(final === decimal(statement.voiceSubtotal), 'statement_subtotal');

    const estimated = new Map();
    const visited = new Set();
    let estimate = 0n, next = null, previous = closed;
    for (const page of records(pages, maxCategories)) {
      validate(page, pageFields);
      const first = pages[0];
      requireEvidence(page.sourceRef !== statement.sourceRef && page.sourceRef === first.sourceRef
        && page.aggregationPeriod === 'MONTHLY' && page.updatedOn === first.updatedOn
        && page.observedAtMs >= previous, 'mixed_report');
      // The refresh date belongs to the whole response, not each detail.
      const updated = page.updatedOn;
      requireEvidence(typeof updated === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(updated)
        && updated >= endOn && updated <= day(page.observedAtMs) && Number.isFinite(Date.parse(updated))
        && day(Date.parse(updated)) === updated, 'lag');
      requireEvidence(page.pageRef === next && !visited.has(next)
        && (page.nextRef === null || reference(page.nextRef)) && page.pageSize === first.pageSize
        && Number.isInteger(page.pageSize) && page.pageSize >= 1 && page.pageSize <= 1000, 'pagination');
      visited.add(next);
      next = page.nextRef;
      previous = page.observedAtMs;
      estimate += sum(records(page.items, Math.min(page.pageSize, maxCategories - estimated.size)), estimated);
    }
    requireEvidence(next === null, 'pagination');
    requireEvidence(estimated.size === billed.size, 'category_scope');
    let quantityDifferences = 0, amountDifferences = 0;
    for (const [category, item] of estimated) {
      const actual = billed.get(category);
      requireEvidence(actual?.unit === item.unit, 'category_scope');
      if (actual.quantity !== item.quantity) quantityDifferences++;
      if (actual.amount !== item.amount) amountDifferences++;
    }
    return Object.freeze({ ...disabled, evidenceStatus: quantityDifferences || amountDifferences ? 'variance' : 'matched',
      month, currency, categories: billed.size, quantityDifferences, amountDifferences,
      usageEstimate: format(estimate), statementSubtotal: format(final), difference: format(final - estimate) });
  } catch (error) {
    return Object.freeze({ ...disabled, evidenceStatus: 'held', reason: error instanceof Hold ? error.message : 'unavailable' });
  }
}

module.exports = { reviewCarrierStatement };
