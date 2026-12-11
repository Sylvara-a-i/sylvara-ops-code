'use strict';

const { createReadJob } = require('./read-job');

// Loading the SDK is deferred until all server-owned runtime checks pass.
module.exports = createReadJob(process.env, context => require('zcatalyst-sdk-node').initialize(context));
