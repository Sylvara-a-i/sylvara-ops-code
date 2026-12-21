'use strict';

// Preserve the existing plaintext parser and keep the office HTML reader
// outside the demo API.
const { originalNotification, readDemoInbox } = require('../functions/revenue_desk_call_gateway/lib/zoho-inbox');

module.exports = { originalNotification, readDemoInbox };
