'use strict';

// Keep the demo and Launch QA surface limited to one plaintext recipient.
const { catalystBody, verifiedResponse, parseResponse } = require('./functions/revenue_desk_call_gateway/lib/catalyst-mail-wire');

module.exports = { catalystBody, verifiedResponse, parseResponse };
