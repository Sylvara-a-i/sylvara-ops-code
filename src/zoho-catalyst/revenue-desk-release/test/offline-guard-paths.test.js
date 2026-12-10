'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { installOfflineGuard } = require('./helpers/offline-guard');

test('managed checkout sources remain readable while credential paths stay denied', () => {
  const root = path.resolve(__dirname, '../../../..');
  const guard = installOfflineGuard();
  try {
    assert.ok(fs.readFileSync(__filename, 'utf8').includes('installOfflineGuard'));
    assert.equal(fs.readFileSync(pathToFileURL(__filename), 'utf8'), fs.readFileSync(__filename, 'utf8'));
    for (const candidate of [
      path.join(root, '.env'), path.join(root, '.codex', 'auth.json'),
      path.join(root, 'credentials', 'example.json'),
      path.join(path.parse(root).root, 'outside-synthetic', '.codex', 'auth.json'),
    ]) {
      for (const form of [candidate, pathToFileURL(candidate)]) {
        assert.throws(() => fs.readFileSync(form), { code: 'OFFLINE_ONLY' });
      }
    }
    assert.deepEqual(guard.blocked, Array(8).fill('credential file read'));
  } finally { guard.restore(); }
});
