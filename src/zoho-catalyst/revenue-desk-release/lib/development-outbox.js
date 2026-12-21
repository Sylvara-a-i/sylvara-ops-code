'use strict';

// One physical destination per release. A runtime override or a fallback on a
// missing table could let two queues independently win the same provider key.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const PROFILE = 'development-outbox-v2';
const KIND = 'revenue_desk_development_outbox_v2';
const PREVIOUS = 'AnalyticsSyncOutbox';
const TARGET = 'AnalyticsSyncOutboxV2';
const GATEWAY = 'revenue_desk_call_gateway';
const WORKER = 'revenue_desk_call_worker';
const CONTROL = 'revenue_desk_route_control';
const CRM = 'crm_billing_orchestrator';
const ANALYTICS = 'analytics_sync';
const runtime = [GATEWAY, WORKER, CONTROL];
const groups = { runtime, analytics: [ANALYTICS], crm: [CRM] };
const participants = [...runtime, CRM, ANALYTICS];
const analyticsStamp = 'functions/analytics_sync/lib/source-revision.js';

function check(ok) {
  if (!ok) throw new Error('Development outbox release is incomplete or inconsistent.');
}

function stamps(component) {
  if (component === 'analytics') return [analyticsStamp];
  if (component === 'crm') return ['functions/' + CRM + '/lib/source-revision.js'];
  check(component === 'runtime');
  return ['functions/' + GATEWAY + '/lib/source-revision.js',
    ...[WORKER, CONTROL].map(name => 'functions/' + name + '/reporting/revenue-desk-analytics/' + analyticsStamp)];
}

function checkPin(file, revision, target, store) {
  const text = fs.readFileSync(file, 'utf8');
  if (!store) {
    const versions = [...text.matchAll(/\bconst ARTIFACT_SOURCE_REVISION = (['"])([0-9a-f]{40})\1;/g)];
    check(versions.length === 1 && versions[0][2] === revision);
  }
  const anchor = store ? 'const OUTBOX_TABLE = ' : 'const ARTIFACT_OUTBOX_TABLE = ';
  check(text.split(anchor).length === 2);
  const quote = text.split(anchor)[1][0];
  check((quote === "'" || quote === '"') && text.includes(anchor + quote + target + quote + ';'));
  return { text, token: anchor + quote + target + quote + ';' };
}

// Called only on the owner's clean Git export before its file hashes are
// recorded. The generic store also ships in standalone demo packages. Keep
// its private constant local so those packages need no new dependency.
function filesFor(component) {
  const files = stamps(component);
  if (component === 'runtime') files.push('functions/' + GATEWAY + '/lib/catalyst-store.js');
  return files;
}

function pins(root, component, revision, target) {
  check(/^[a-f0-9]{40}$/.test(revision));
  return filesFor(component).map(relative => {
    const file = path.join(root, relative);
    return { file, ...checkPin(file, revision, target, relative.endsWith('/catalyst-store.js')) };
  });
}

function stampSuccessor(root, component, revision) {
  for (const { file, text, token } of pins(root, component, revision, PREVIOUS)) {
    fs.writeFileSync(file, text.replace(token, token.replace(PREVIOUS, TARGET)), 'utf8');
  }
  pins(root, component, revision, TARGET);
}

function verifyArtifactPins(root, name, revision, successor) {
  const component = Object.keys(groups).find(key => groups[key].includes(name));
  if (!successor) {
    if (!component) return;
    // Older accepted releases predate the explicit pin. Reject any successor
    // copy, including one hidden in the worker or controller report package.
    for (const file of filesFor(component)) {
      const candidate = path.join(root, file);
      if (fs.existsSync(candidate)) check(!fs.readFileSync(candidate, 'utf8').includes(TARGET));
    }
    return;
  }
  if (component) pins(root, component, revision, TARGET);
  const targets = JSON.parse(fs.readFileSync(path.join(root, 'catalyst.json'), 'utf8')).functions.targets;
  const expected = component ? groups[component] : [name];
  check(isDeepStrictEqual([...targets].sort(), [...expected].sort()));
}

function successorContract(base) {
  const schema = require('../../revenue-desk-analytics/config/datastore-schema.json');
  const outbox = schema.tables.find(table => table.api_name === PREVIOUS);
  check(base.tables.includes(PREVIOUS) && !base.tables.includes(TARGET)
    && new Set(outbox.columns.map(column => column.api_name.toUpperCase())).size === 39
    && outbox.columns.length === 39 && outbox.columns.every(column => column.mandatory === false
      && column.unique === (column.api_name === 'OUTBOX_KEY'))
    && outbox.columns.some(column => column.api_name === 'PAYLOAD_JSON'
      && column.type === 'encrypted_text' && column.audit_consent === true));
  // Match the native checks in all three writers. An unknown index or
  // default must not look like a safe observation in the release review.
  const columns = outbox.columns.map(({ api_name, type, max_length, mandatory, unique, audit_consent = false }) => ({
    api_name, type, max_length: type === 'bigint' ? 19 : max_length, mandatory, unique, audit_consent,
    default_value: null, ...(api_name === 'PAYLOAD_JSON' ? { search_index_enabled: false } : {}),
  }));
  return { ...base, release_kind: KIND, environment_modes: { Development: 'synthetic-only' },
    // Both tables must still exist. Only the new one can receive this release's work.
    tables: [...base.tables, TARGET],
    contract_files: [...base.contract_files, 'src/zoho-catalyst/revenue-desk-release/lib/development-outbox.js'],
    installation_scope: { retained: PREVIOUS, destination: TARGET, columns,
      functions: [...participants], installation_authorized: false } };
}

function checkRuntimeDigests(functions) {
  const entries = functions.filter(entry => runtime.includes(entry.name));
  check(entries.length === runtime.length && new Set(entries.map(entry => entry.artifact_sha256)).size === 1);
}

// Only normalized independent table metadata and observed per-function settings
// belong here. This is package parity, not migration or authorization evidence.
function verifyOutboxReadback(manifest, readback, contract) {
  check(manifest.environment === 'Development' && manifest.release_kind === KIND
    && isDeepStrictEqual(manifest.tables, contract.tables));
  checkRuntimeDigests(manifest.functions);
  const actual = readback.outbox;
  check(actual?.table === TARGET && Array.isArray(actual.columns)
    && actual.columns.length === contract.installation_scope.columns.length
    && isDeepStrictEqual(actual.bindings, Object.fromEntries(participants.map(name => [name, TARGET]))));
  const columns = new Map(actual.columns.map(column => [column.api_name, column]));
  check(contract.installation_scope.columns.every(entry => isDeepStrictEqual(entry, columns.get(entry.api_name))));
}

module.exports = { PROFILE, KIND, TARGET, stampSuccessor, verifyArtifactPins, successorContract,
  checkRuntimeDigests, verifyOutboxReadback };
