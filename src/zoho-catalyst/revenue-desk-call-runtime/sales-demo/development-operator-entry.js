'use strict';

const { handle } = require('./development-operator');

module.exports = async function operator(req, res) {
  try {
    const binding = require('./operator-binding.json');
    const sdk = require('zcatalyst-sdk-node');
    return await handle(req, res, { binding, env: process.env, initialize: (input, options) => sdk.initialize(input, options) });
  } catch {
    res.statusCode = 503;
    res.end('Operator unavailable.');
  }
};
