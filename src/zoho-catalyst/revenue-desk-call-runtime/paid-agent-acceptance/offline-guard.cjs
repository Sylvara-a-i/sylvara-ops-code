'use strict';

const assert = require('node:assert/strict');
const { after } = require('node:test');
const { installOfflineGuard } = require('../../revenue-desk-release/test/helpers/offline-guard');

// Load before any selected regression. Reuse the reviewed network, SDK,
// subprocess and credential-read denial boundary without changing release code.
const guard = installOfflineGuard();
after(() => {
  guard.restore();
  assert.deepEqual(guard.blocked, [], 'No outbound or credential boundary may be attempted');
});
