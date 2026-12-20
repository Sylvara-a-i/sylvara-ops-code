'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');

function fields(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name => {
      const own = Object.getOwnPropertyDescriptor(value, name);
      return own?.enumerable && Object.hasOwn(own, 'value');
    }));
}

// The private Connection must supply the entire bearer header. Never forward
// extra headers, query parameters or a raw API key from a different service.
function bearer(result) {
  fields(result, ['headers', 'parameters']);
  fields(result.parameters, []);
  check(result.headers && !types.isProxy(result.headers));
  const [key] = Reflect.ownKeys(result.headers);
  check(typeof key === 'string' && key.toLowerCase() === 'authorization');
  fields(result.headers, [key]);
  const value = result.headers[key];
  check(typeof value === 'string' && /^Bearer [A-Za-z0-9._~+\/-]{16,4096}={0,2}$/.test(value));
  return value;
}

module.exports = { bearer };
