'use strict';

const { randomBytes } = require('node:crypto');

// Fresh, unrelated provider identities for each offline worker. Keep the
// original bytes separately so signing tests do not reuse the decoder.
function signingMaterial() {
  const bytes = randomBytes(32);
  return { bytes, openai: 'whsec_' + bytes.toString('base64'), twilio: randomBytes(16).toString('hex') };
}

function hostKeys(apiKey) {
  const credential = () => ({ keySid: 'SK' + randomBytes(16).toString('hex'), secret: randomBytes(24).toString('hex') });
  return { apiKey, reader: credential(), controller: credential() };
}

module.exports = { signingMaterial, hostKeys };
