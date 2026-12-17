'use strict';

const { developmentSdkReady } = require('./catalyst-insert');
const { handle } = require('./development-operator');
const { createDevelopmentReceiptReader } = require('./development-receipt-reader');
const { exact } = require('./evidence');
const { check } = require('./ledger');

const sdk = Object.freeze({
  ready: developmentSdkReady,
  initialize: (input, options) => require('zcatalyst-sdk-node').initialize(input, options),
});

// The private host supplies a reader once. Neither a request nor a visit can
// select a provider, approval, sender or recipient. The existing operator
// retains authenticated Start and Stop and owns the linked lookup deadline.
function createDevelopmentLinkedOperator(reader, transport = sdk) {
  if (reader?.enabled !== true) return undefined;
  exact(transport, ['ready', 'initialize']);
  const { ready, initialize } = transport;
  check(typeof ready === 'function' && typeof initialize === 'function' && reader.mail?.aliasOnly === true);
  // The receipt factory verifies the branded writer-free alias store. No
  // listener, inbox credentials or office actions belong to the operator.
  const readResult = createDevelopmentReceiptReader(reader);
  check(typeof readResult === 'function');
  const { env, now } = reader;
  const binding = Object.freeze({ ...reader.binding, job: Object.freeze({ ...reader.binding.job }) });
  return async function linkedOperator(req, res) {
    try {
      check(reader.enabled === true && ready() === true);
      return await handle(req, res, { initialize, env, binding, now, readResult });
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 503;
      return res.end('Operator unavailable.');
    }
  };
}

module.exports = { createDevelopmentLinkedOperator };
