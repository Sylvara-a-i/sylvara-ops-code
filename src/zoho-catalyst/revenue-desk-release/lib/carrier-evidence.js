'use strict';

const { types } = require('node:util');

const disabled = Object.freeze({ billingAuthority: false, postingCapability: false,
  synchronizationAttempted: false, chargeMinor: null });
const reference = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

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

function records(rows, max, min = 1) {
  requireEvidence(Array.isArray(rows) && !types.isProxy(rows) && Object.getPrototypeOf(rows) === Array.prototype
    && rows.length >= min && rows.length <= max && Reflect.ownKeys(rows).length === rows.length + 1, 'incomplete');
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

module.exports = { disabled, reference, Hold, requireEvidence, exact, records, decimal, format };
