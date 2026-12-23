'use strict';

const assert = require('node:assert/strict');
const { runtimeFixture } = require(
  '../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/test/runtime-fixture');
const { keyedDigest } = require('../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/security');
const { canonicalJson } = require(
  '../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/analytics-outbox');
const { assistedPilotScope, createAssistedPilotConnections } =
  require('../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/pilot-connections');
const { createPilotAdmission } = require('../../lib/pilot-admission');
const { trial, proposal, ref } = require('./pilot-coverage');
const { rehearsal } = require('./pilot-activation');

const iso = t => new Date(t).toISOString();
const week = 168 * 3600000;

// An in-process Development adapter. Reuse the actual gateway receipt
// grammar and memory store without installing a route or opening a call.
function journey(input = proposal()) {
  const source = rehearsal(input);
  const { plan, start } = source;
  const activation = source.review();
  const { binding, rowId, reportRef, noticeRef, signedRef, readbackRef, version } = activation;
  const { deploymentId, activationRef } = binding;
  const scope = assistedPilotScope(binding);
  const runtime = runtimeFixture({ now: start });
  const { store, config, clock } = runtime;
  const table = config.tables.EVENT_RECEIPT_TABLE;
  const now = () => clock.value;
  const seal = (kind, ...parts) => keyedDigest(config.eventSecret, 'test/' + kind, [scope, ...parts]);
  const find = key => store.unique(table, 'EVENT_KEY', key);
  const receipt = (entry, kind, key, data, at) => ({
    EVENT_KEY: key, RECEIPT_KIND: 'assisted_v3_' + kind, DEPLOYMENT_ID: deploymentId,
    CALL_KEY: entry.callKey, CORRELATION_ID: entry.correlationId, STATUS: 'Completed',
    EVENT_DATA_JSON: canonicalJson(data), PAYLOAD_FINGERPRINT: seal('evidence', canonicalJson(data)),
    RECEIVED_AT: at, PROCESSED_AT: at,
  });
  const options = { scope, store, table, kind: 'assisted_v3_connection', admissionKind: 'assisted_v3_admission',
    limit: 100, now, keyFor: seal, seal, receipt, find,
    findTerminal: ({ admission }) => find(seal('terminal', admission.admissionRef)),
    immutable: ({ ROWID, ...row }, expected) => assert.deepEqual(row, expected) };
  const open = () => createAssistedPilotConnections(options, binding);
  const deployment = { deploymentId, activation: binding, coverageMode: plan.coverageMode, row: { ROWID: rowId },
    actualStartAt: iso(start), expiresAt: iso(start + week), callLimit: 25, countedCallKeys: [], stoppedAt: null };
  const state = { source: 'independent_readback', deployment, access: 'active', version, reportRef,
    signedRef, noticeRef, readbackRef, permissionRef: ref(37) };
  const calls = new Map();
  const held = { at: null };
  function rows(kind) {
    return store.rows.get(table).filter(row => row.DEPLOYMENT_ID === deploymentId
      && row.RECEIPT_KIND === 'assisted_v3_' + kind);
  }
  function connections() {
    return rows('connection').map(row => {
      const { connectedAt, recordedAt, conversationRef } = JSON.parse(row.EVENT_DATA_JSON);
      return { callRef: row.CALL_KEY.slice(5), connectedAt, recordedAt, conversationRef };
    }).filter(row => row.connectedAt !== null);
  }
  function arrival(index, hour, kind) {
    const callRef = ref(index + 1000);
    const { evidence, now: at } = trial(input.coverageMode, hour, kind, callRef, input);
    assert.ok(at >= now());
    clock.value = at;
    evidence.call.observedAt = at;
    evidence.limit.connections = connections();
    evidence.route.connectedCalls = evidence.limit.connections.length;
    const consent = { source: 'independent_readback', scope: plan.scope, callRef, activationRef, noticeRef,
      consentRef: seal('consent', index), sessionRef: seal('session', index), legRef: seal('leg', index),
      decision: 'accepted', noticeEndedAt: at - 1500, chosenAt: at - 500, observedAt: at, validUntil: at + 3000 };
    const sample = { callRef, offer: evidence, consent };
    calls.set(callRef, sample);
    return sample;
  }
  const readState = async () => structuredClone({ ...state, observedAt: now(), validUntil: now() + 5000,
    stop: { source: 'independent_stop_readback', complete: true, scope: { ...binding.scope },
      deploymentId, activationRef, observedAt: now(), at: held.at, reason: held.at === null ? null : 'client_requested_stop' } });
  async function claim({ expected, entry, deadline, expectedConnections, expectedConsent, expectedOffer, row }, signal) {
    const snapshot = await readState();
    // One synchronous check and insert into the same memory partition.
    // The deployed implementation needs a real conditional transaction.
    assert.deepEqual(expected, snapshot);
    const sample = calls.get(entry.callKey.slice(5));
    assert.deepEqual(expectedConsent, sample.consent);
    assert.deepEqual(expectedOffer, sample.offer);
    assert.equal(expectedConsent.decision, 'accepted');
    assert.equal(connections().length, expectedConnections);
    assert.ok(!signal.aborted && held.at === null && deployment.stoppedAt === null
      && expectedConnections < 25 && now() < deadline && now() < start + week);
    const keys = new Set([entry.admission.admissionRef, entry.admission.sessionRef,
      entry.admission.legRef, entry.admission.consentRef]);
    for (const prior of rows('admission')) {
      if (prior.EVENT_KEY === row.EVENT_KEY) continue;
      const data = JSON.parse(prior.EVENT_DATA_JSON);
      assert.ok(![prior.EVENT_KEY, data.sessionRef, data.legRef, data.consentRef].some(key => keys.has(key)));
    }
    return store.insertUnique(table, 'EVENT_KEY', row, ['PAYLOAD_FINGERPRINT']);
  }
  const readers = { plan, activation, options, readState, claim,
    readOffer: async ({ callRef }) => calls.get(callRef).offer,
    readConsent: async ({ callRef }) => calls.get(callRef).consent };
  const host = (changes = {}) => createPilotAdmission({ ...readers, ...changes });
  async function confirm(entry, connectedAt = now(), conversation = seal('live', entry.admission.sessionRef)) {
    const { admission, admissionDigest } = entry;
    const original = async () => {
      const row = await find(admission.admissionRef);
      return { committedAt: Date.parse(row.PROCESSED_AT),
        admissionSeal: seal('committed', row.ROWID, row.PAYLOAD_FINGERPRINT) };
    };
    const { admissionSeal } = await original();
    return open().confirm(entry, {
      approvedDeployment: async () => structuredClone(deployment), original, maxAgeMs: 5000,
      readHold: async () => held.at === null ? null : { RECEIVED_AT: iso(held.at) },
      observeConnection: async () => ({ scope, status: 'connected', admissionRef: admission.admissionRef,
        admissionDigest, admissionSeal, sessionRef: admission.sessionRef, legRef: admission.legRef,
        conversationRef: conversation, connectedAt, observedAt: now() }),
    });
  }
  return { plan, source, start, runtime, clock, host, open, held, state, deployment, readers,
    arrival, rows, connections, confirm };
}

module.exports = { journey };
