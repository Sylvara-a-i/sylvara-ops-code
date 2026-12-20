'use strict';

// Produce candidates only. The three exports are unusable for this profile
// until the separate seven-function manifest and coordinated readback pass.
const path = require('node:path');
const crm = require('../../crm-billing-orchestrator/scripts/build-development-artifact');
const analytics = require('../../revenue-desk-analytics/tools/build-release-artifact');
const runtime = require('../../revenue-desk-call-runtime/scripts/build-release');
const { PROFILE, verifyArtifactPins } = require('../lib/development-outbox');

function build({ environment = process.env, outputValue } = {}) {
  const revision = environment.APPROVED_SOURCE_REVISION;
  if (!/^[a-f0-9]{40}$/.test(revision) || !outputValue || !path.isAbsolute(outputValue)) {
    throw new Error('An exact source revision and absolute runtime destination are required.');
  }
  // CRM owns proof handling and removes the private inputs before any child
  // process. Do not start the other builders before that boundary.
  const billing = crm.build({ environment, successor: true });
  const sync = analytics.build({ environment, successor: true });
  const calls = runtime.build({ revision, outputValue, successor: true });
  const artifacts = {
    revenue_desk_call_gateway: calls, revenue_desk_call_worker: calls, revenue_desk_route_control: calls,
    crm_billing_orchestrator: billing.projectRoot, analytics_sync: sync.projectRoot,
  };
  for (const [name, root] of Object.entries(artifacts)) verifyArtifactPins(root, name, revision, true);
  return { profile: PROFILE, revision, artifacts, deployed: false, installationAuthorized: false };
}

if (require.main === module) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--runtime-output') throw new Error();
    process.stdout.write(JSON.stringify(build({ outputValue: process.argv[3] })) + '\n');
  } catch {
    process.stderr.write('Development outbox build held. Do not use partial exports.\n');
    process.exitCode = 1;
  }
}

module.exports = { build };
