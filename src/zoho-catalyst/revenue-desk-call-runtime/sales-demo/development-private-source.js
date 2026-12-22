'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { types } = require('node:util');
const { developmentSdkReady } = require('./catalyst-insert');

const targets = new Map([
  ['demo_assign_visit', ['resolveAssignment']],
  ['demo_voice', ['resolveVoice']],
  ['demo_terminal_check', ['resolveVoice']],
  ['demo_direct_settle', ['resolveSettlement']],
  ['demo_direct_probe', ['resolveProbe']],
  ['demo_direct_arrival', ['resolveDirectArrival']],
  ['demo_direct_select', ['resolveLeadAction']],
  ['demo_direct_carrier', ['resolveAuthority']],
  ['demo_direct_control', ['resolveAuthority']],
  ['demo_direct_link', ['resolveAuthority']],
  ['demo_call_watch', ['resolveVoice']],
  ['demo_mail_challenge', ['currentChallenge', 'readCandidate']],
  ['demo_mail_arrival', ['resolveArrival']],
]);

function check(ok) {
  if (!ok) throw new Error('Private Development source unavailable.');
}

// The entry fixes the role. No request, Job parameter, environment string
// or provider response can choose a module. Only the reviewed archive
// supplies these files. Its digest is an integrity check, never a grant.
function loadPrivateSource(target) {
  const methods = targets.get(target);
  check(methods && developmentSdkReady() && !process.env.DEBUG
    && (!process.env.ZC_LOG_LVL || process.env.ZC_LOG_LVL === 'NONE'));
  const binding = require('./private-deployment.json');
  check(binding?.target === target && Object.keys(binding).length === 5
    && ['target', 'hostSha256', 'sourceRevision', 'projectId', 'origin'].every(name =>
      Object.hasOwn(binding, name) && typeof binding[name] === 'string')
    && /^[a-f0-9]{64}$/.test(binding.hostSha256) && /^[a-f0-9]{40}$/.test(binding.sourceRevision)
    && /^[1-9]\d{0,29}$/.test(binding.projectId)
    && /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.development\.catalystserverless\.com$/.test(binding.origin));
  Object.freeze(binding);
  const bytes = readFileSync(join(__dirname, 'private-worker.js'));
  check(bytes.length > 0 && bytes.length <= 65536
    && createHash('sha256').update(bytes).digest('hex') === binding.hostSha256);
  const host = require('./private-worker.js');
  check(host && !types.isProxy(host) && Object.getPrototypeOf(host) === Object.prototype
    && Object.isFrozen(host) && Reflect.ownKeys(host).length === methods.length
    && methods.every(key => {
      const method = Object.getOwnPropertyDescriptor(host, key)?.value;
      return typeof method === 'function' && !types.isProxy(method)
        && (key === 'readCandidate' || !types.isAsyncFunction(method));
    }));
  return Object.freeze({ binding, host });
}

module.exports = { loadPrivateSource };
