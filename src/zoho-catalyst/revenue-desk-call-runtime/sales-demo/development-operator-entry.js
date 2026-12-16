'use strict';

const { handle } = require('./development-operator');
const { developmentSdkReady } = require('./catalyst-insert');

module.exports = async function operator(req, res) {
  try {
    if (!developmentSdkReady()) throw new Error('Unexpected Development transport.');
    const binding = require('./operator-binding.json');
    const sdk = require('zcatalyst-sdk-node');
    return await handle(req, res, { binding, env: process.env, initialize: (input, options) => sdk.initialize(input, options) });
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 503;
    res.end('Operator unavailable.');
  }
};
