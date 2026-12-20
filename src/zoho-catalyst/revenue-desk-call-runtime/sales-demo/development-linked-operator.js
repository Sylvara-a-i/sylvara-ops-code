'use strict';

const { developmentSdkReady } = require('./catalyst-insert');
const { handle } = require('./development-operator');
const { createDevelopmentReceiptReader } = require('./development-receipt-reader');
const { createSavedLeadVisit } = require('./lead-saved-visit');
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
  check(reader.mail?.aliasOnly === true);
  // The receipt factory verifies the branded writer-free alias store. No
  // listener, inbox credentials or office actions belong to the operator.
  const readResult = createDevelopmentReceiptReader(reader);
  check(typeof readResult === 'function');
  return operator(reader, transport, { readResult });
}

// A saved CRM review can run without a telephone or a mailbox. If a private
// result reader is also supplied it must belong to this very same operator.
function createDevelopmentSavedLeadOperator(lead, transport = sdk, reader) {
  if (lead?.enabled !== true) return undefined;
  const custom = ['insertClaim', 'insertVisit'].filter(name => Object.hasOwn(transport, name));
  exact(transport, ['ready', 'initialize', ...custom]);
  check(custom.every(name => typeof transport[name] === 'function'));
  const leadVisit = createSavedLeadVisit(lead, { ready: transport.ready, insert: transport.insertClaim });
  let readResult;
  if (reader !== undefined) {
    check(reader?.enabled === true && reader.mail?.aliasOnly === true && reader.env === lead.env
      && reader.now === lead.now && reader.binding.origin === lead.binding.origin
      && reader.binding.job.projectId === lead.binding.job.projectId
      && reader.binding.operatorDigest === lead.binding.operatorDigest
      && ![lead.keySecret, lead.claims.keySecret].some(key => [reader.keySecret, reader.eventSecret].includes(key)));
    readResult = createDevelopmentReceiptReader(reader);
    check(typeof readResult === 'function');
  }
  return operator(lead, transport, { leadVisit, readResult, insertVisit: transport.insertVisit });
}

function operator(host, { ready, initialize }, capabilities) {
  check(typeof ready === 'function' && typeof initialize === 'function');
  const { env, now } = host;
  const binding = Object.freeze({ ...host.binding, job: Object.freeze({ ...host.binding.job }) });
  return async function linkedOperator(req, res) {
    try {
      check(host.enabled === true && ready() === true);
      return await handle(req, res, { initialize, env, binding, now, ...capabilities });
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 503;
      return res.end('Operator unavailable.');
    }
  };
}

module.exports = { createDevelopmentLinkedOperator, createDevelopmentSavedLeadOperator };
