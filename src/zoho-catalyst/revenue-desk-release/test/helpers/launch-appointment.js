'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { coverageEvidence } = require('./launch-coverage');
const { mkdtempSync, rmdirSync, unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { launchOperationKey } = require('../../../revenue-desk-call-runtime/launch-catch-handoff');
const { reviewReference, serviceReference } = require('../../lib/launch-appointment');

// Synthetic, local-only pairing. A second connection or a new process can
// inspect the same claims and records without retaining a workflow instance.
function appointmentFixture({
  companyId = 'fixture-company', locationId = 'fixture-shop', logicalRequestId = 'fixture-request',
  ownerId = 'office-primary', backupOwnerId = 'office-backup', origin = 'direct_paid', intent = 'service',
  policyVersion = 'policy-one',
  sourceRevision = 'revision-one', contactRef = 'contact-one',
  issueRef = intent === 'estimate' ? 'heater-issue' : 'drain-issue',
  binding = { companyId, environment: 'development', profile: 'launch_v1', agentId: 'agent-one',
    configurationVersion: 'rules-one', destinationId: 'office-one' },
  nowMs = Date.UTC(2027, 0, 7, 23), startMs = Date.UTC(2027, 0, 8, 16),
  callId = 'first', connectedAtMs = nowMs, coverage, paidProof,
  slotId = 'friday-opening', jobId = logicalRequestId, databasePath = ':memory:',
} = {}) {
  if (databasePath !== ':memory:') {
    const rel = path.relative(tmpdir(), databasePath);
    assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  }
  const db = new DatabaseSync(databasePath);
  db.exec('CREATE TABLE IF NOT EXISTS claims (op TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;'
    + 'CREATE TABLE IF NOT EXISTS origin_calls (op TEXT PRIMARY KEY, body TEXT NOT NULL, callId TEXT NOT NULL,'
    + ' connectedAtMs INTEGER NOT NULL, endedAtMs INTEGER, state TEXT NOT NULL, competingEffect TEXT NOT NULL) STRICT;'
    + 'CREATE TABLE IF NOT EXISTS selections (revision INTEGER PRIMARY KEY, op TEXT NOT NULL,'
    + ' accepted INTEGER NOT NULL, body TEXT NOT NULL) STRICT;'
    + 'CREATE INDEX IF NOT EXISTS selection_history ON selections(op, revision DESC);'
    + "CREATE UNIQUE INDEX IF NOT EXISTS selection_events ON selections(op, json_extract(body, '$.eventId'));"
    + 'CREATE TABLE IF NOT EXISTS review_versions (op TEXT, callId TEXT, ref TEXT NOT NULL,'
    + ' PRIMARY KEY(op, callId)) STRICT;'
    + 'CREATE TABLE IF NOT EXISTS service_versions (shop TEXT PRIMARY KEY, ref TEXT NOT NULL) STRICT;'
    + 'CREATE TABLE IF NOT EXISTS visits (op TEXT PRIMARY KEY, shop TEXT, resource TEXT, job TEXT,'
    + ' begins INTEGER, ends INTEGER, body TEXT NOT NULL, UNIQUE(shop, job)) STRICT;'
    + 'CREATE TABLE IF NOT EXISTS jobs (shop TEXT, job TEXT, version TEXT, body TEXT NOT NULL,'
    + ' PRIMARY KEY(shop, job)) STRICT;');
  const clock = { now: nowMs };
  const keySecret = 'synthetic-appointment-fixture-only'.repeat(2);
  const { termsVersion, activationReference, paidAcceptanceId, entryEvidenceKey } = paidProof?.service ?? {
    termsVersion: 'terms-one', activationReference: 'active-one', paidAcceptanceId: 'accepted-one',
    entryEvidenceKey: 'entry-one' };
  const scope = { binding, locationId, ownerId, backupOwnerId, origin, termsVersion, policyVersion,
    integrationVersion: 'pair-v1', pairingId: 'fixture-pair', activationReference, paidAcceptanceId, entryEvidenceKey };
  const shop = JSON.stringify([binding.companyId, locationId, scope.pairingId]);
  const operationKey = launchOperationKey(keySecret, binding, logicalRequestId);
  const identity = { scope, operationKey, logicalRequestId };
  const callRef = createHash('sha256').update(JSON.stringify([operationKey, callId])).digest('hex');
  const admission = coverage && { callId, status: 'admitted', admittedAtMs: connectedAtMs,
    evidence: coverageEvidence(coverage, connectedAtMs) };
  if (admission) {
    admission.evidence.callRef = callRef;
    admission.evidence.call.callRef = callRef;
    admission.evidence.route.activeSince = connectedAtMs - 2000;
  }
  db.prepare('INSERT OR IGNORE INTO origin_calls VALUES (?, ?, ?, ?, NULL, ?, ?)')
    .run(operationKey, JSON.stringify(identity), callId, connectedAtMs, 'active', 'none');
  const paidOwner = paidProof?.service.scope ?? { environment: 'development', billingMode: 'test', clientId: binding.companyId,
    locationKey: locationId, configurationVersion: binding.configurationVersion, configurationVersionId: 'fixture-version',
    deploymentId: 'fixture-deployment', crmAccountId: 'fixture-account', crmDealId: 'fixture-deal',
    billingOrganizationId: 'fixture-billing' };
  const paidRecord = { scope: paidOwner, engagementType: 'paid_service', entryEvidenceKey: scope.entryEvidenceKey,
    termsVersion: scope.termsVersion, paidAcceptanceId: scope.paidAcceptanceId, acceptedAtMs: connectedAtMs - 3000 };
  const paid = structuredClone(paidProof ?? {
    entry: { scope: paidOwner, kind: origin, evidenceKey: scope.entryEvidenceKey,
      ...(origin === 'direct_paid' ? { approvedAtMs: connectedAtMs - 5000 }
        : { testStatus: 'completed', completedAtMs: connectedAtMs - 5000, reviewedAtMs: connectedAtMs - 4000 }) },
    acceptance: { ...paidRecord, status: 'accepted', plan: 'Launch', entryKind: origin },
    service: { ...paidRecord, status: 'active', origin, activationReference: scope.activationReference,
      startedAtMs: connectedAtMs - 2000 },
  });
  const subject = { customerId: 'customer-one', propertyId: 'property-one', crmRecordId: jobId, jobId };
  const serviceCode = intent === 'estimate' ? 'heater' : 'drain';
  const initial = { ...subject, serviceCode, intent, issueRef, status: 'open', version: 'baseline', booking: null };
  db.prepare('INSERT OR IGNORE INTO jobs VALUES (?, ?, ?, ?)').run(shop, jobId, initial.version,
    JSON.stringify({ ...identity, data: initial }));

  const policy = { timeZone: 'America/Chicago', weekdays: [1, 2, 3, 4, 5], holidays: [], openMinute: 480,
    closeMinute: 1020, postalCodes: ['66002'], resourceId: 'fixture-crew', capacity: 1,
    beforeMinutes: 10, afterMinutes: 10, travelMinutes: 20,
    services: [{ code: 'drain', intent: 'service', minutes: 60 },
      { code: 'heater', intent: 'estimate', minutes: 30 }] };
  const intake = { issue: intent === 'estimate' ? 'Synthetic heater estimate' : 'Synthetic slow drain',
    serviceAddress: '15 Fixture Avenue', callbackNumber: '+12025550137' };
  const review = { callId, permission: 'current', consentVerified: true,
    subject: { ...subject, crmVersion: 'baseline' }, customer: 'new', relationship: 'new_request',
    urgency: 'routine', sensitive: false, revision: 1, intake, postalCode: policy.postalCodes[0],
    confirmation: { callId, revision: 1, sourceRevision, contactRef, issueRef, issue: true, location: true, timing: true, intent,
      callbackNumber: intake.callbackNumber },
    sourceRevision, contactRef, issueRef, intent, serviceCode,
    earliestMs: startMs - 3_600_000, latestMs: startMs + 7_200_000 };
  const slots = [{ slotId, startMs, endMs: startMs + (intent === 'estimate' ? 30 : 60) * 60_000,
    resourceId: policy.resourceId, version: 'opening-one' }];
  const calls = { insertClaim: 0, reserve: 0, saveJob: 0 };
  const reviewRef = () => reviewReference(keySecret, operationKey, review);
  const serviceRef = () => serviceReference(keySecret, paid);
  let observedService = serviceRef();
  db.prepare('INSERT OR IGNORE INTO service_versions VALUES (?, ?)').run(shop, observedService);
  function publishService() {
    const next = serviceRef();
    assert.equal(db.prepare('UPDATE service_versions SET ref=? WHERE shop=? AND ref=?')
      .run(next, shop, observedService).changes, 1);
    observedService = next;
  }
  let observedReview = reviewRef();
  db.prepare('INSERT OR IGNORE INTO review_versions VALUES (?, ?, ?)').run(operationKey, callId, observedReview);
  // A separate fictional intake worker can publish a correction at any
  // write boundary. Stale workers cannot replace the current revision.
  function publishReview() {
    const next = reviewRef();
    assert.equal(db.prepare('UPDATE review_versions SET ref=? WHERE op=? AND callId=? AND ref=?')
      .run(next, operationKey, callId, observedReview).changes, 1);
    observedReview = next;
  }
  const read = record => record ? [{ ...structuredClone(record), observedAt: clock.now, validUntil: clock.now + 60_000 }] : [];
  const stored = row => row ? JSON.parse(row.body) : null;
  const job = () => stored(db.prepare('SELECT body FROM jobs WHERE shop=? AND job=?').get(shop, jobId));
  const visit = () => stored(db.prepare('SELECT body FROM visits WHERE op=?').get(operationKey));
  const overlapping = 'SELECT count(*) AS n FROM visits WHERE shop=? AND resource=? AND begins<? AND ends>?';
  // Append decisions so a reopened reader can distinguish the original
  // acceptance from a withdrawal, even when both have the same timestamp.
  const latest = ' FROM selections WHERE op=? ORDER BY revision DESC LIMIT 1';
  const currentChoice = "(SELECT CASE WHEN accepted=1 THEN 'selection-' || revision END" + latest + ') = ?'
    + ' AND EXISTS (SELECT 1 FROM origin_calls WHERE op=? AND callId=? AND endedAtMs IS NULL'
    + " AND state='active' AND competingEffect='none')"
    + ' AND EXISTS (SELECT 1 FROM review_versions WHERE op=? AND callId=? AND ref=?)'
    + ' AND EXISTS (SELECT 1 FROM service_versions WHERE shop=? AND ref=?)';
  function writeConditions(op, decision, expectedReviewRef, expectedServiceRef) {
    return [op, decision.selectionId, op, decision.callId, op, decision.callId,
      expectedReviewRef === reviewRef() ? expectedReviewRef : null,
      shop, expectedServiceRef === serviceRef() ? expectedServiceRef : null];
  }
  function readCall(key) {
    const row = db.prepare('SELECT body, callId, connectedAtMs, endedAtMs, state, competingEffect'
      + ' FROM origin_calls WHERE op=?').get(key.operationKey);
    if (!row) return [];
    const { body, ...data } = row;
    return read({ ...JSON.parse(body), data: { ...data, callRef } });
  }
  function endCall(at = clock.now) {
    return db.prepare("UPDATE origin_calls SET state='ended', endedAtMs=? WHERE op=? AND callId=? AND state='active'")
      .run(at, operationKey, callId).changes === 1;
  }
  function recordEffect(kind) {
    return db.prepare("UPDATE origin_calls SET competingEffect=? WHERE op=? AND callId=? AND competingEffect='none'")
      .run(kind, operationKey, callId).changes === 1;
  }
  function readSelection() {
    const row = db.prepare('SELECT revision, body' + latest).get(operationKey);
    if (!row) return [];
    const record = stored(row);
    delete record.eventId;
    record.data.selectionId = 'selection-' + row.revision;
    return read(record);
  }
  const adapter = {
    readPaid: () => db.prepare('SELECT 1 FROM service_versions WHERE shop=? AND ref=?')
      .get(shop, observedService) ? read(paid) : [],
    readReview: () => db.prepare('SELECT 1 FROM review_versions WHERE op=? AND callId=? AND ref=?')
      .get(operationKey, callId, observedReview)
      ? read({ ...identity, data: review }) : [],
    readCall,
    readAdmission: () => admission ? read({ ...identity, data: admission }) : [],
    readClaim: key => read(stored(db.prepare('SELECT body FROM claims WHERE op=?').get(key.operationKey))),
    readSelection,
    readAvailability: key => read({ ...identity, data: slots.map(slot => ({ ...slot,
      occupied: db.prepare(overlapping).get(shop, key.resourceId, slot.endMs + key.afterMinutes * 60_000,
        slot.startMs - (key.beforeMinutes + key.travelMinutes) * 60_000).n })) }),
    readJob: () => read(job()),
    readAppointment: () => read(visit()),
    insertClaim({ notAfterMs, expectedReviewRef, expectedServiceRef, ...record }) {
      calls.insertClaim++;
      if (!Number.isSafeInteger(notAfterMs) || clock.now >= notAfterMs) return false;
      const choice = record.data.consent;
      return db.prepare('INSERT INTO claims SELECT ?, ? WHERE ' + currentChoice + ' ON CONFLICT DO NOTHING')
        .run(record.operationKey, JSON.stringify(record),
          ...writeConditions(record.operationKey, choice, expectedReviewRef, expectedServiceRef)).changes === 1;
    },
    reserve({ expectedVersion, capacity, data, notAfterMs, expectedReviewRef, expectedServiceRef, ...key }) {
      calls.reserve++;
      if (!Number.isSafeInteger(notAfterMs) || clock.now >= notAfterMs || clock.now >= data.fromMs) return false;
      if (!slots.some(slot => slot.slotId === data.slotId && slot.version === expectedVersion
        && slot.startMs === data.startMs && slot.endMs === data.endMs && slot.resourceId === data.resourceId)) return false;
      const appointmentId = 'visit-' + key.operationKey.slice(-24);
      const record = { ...key, data: { ...data, status: 'scheduled', appointmentId } };
      // A different worker can withdraw consent or reserve an overlapping
      // window during dispatch. Both checks belong in the actual statement.
      return db.prepare('INSERT INTO visits SELECT ?, ?, ?, ?, ?, ?, ? WHERE ('
        + overlapping + ') < ? AND ' + currentChoice + ' ON CONFLICT DO NOTHING')
        .run(key.operationKey, shop, data.resourceId, data.jobId, data.fromMs, data.untilMs, JSON.stringify(record),
          shop, data.resourceId, data.untilMs, data.fromMs, capacity,
          ...writeConditions(key.operationKey, data, expectedReviewRef, expectedServiceRef)).changes === 1;
    },
    saveJob({ job: expected, expectedVersion, patch, notAfterMs, expectedReviewRef, expectedServiceRef, ...key }) {
      calls.saveJob++;
      if (!Number.isSafeInteger(notAfterMs) || clock.now >= notAfterMs) return false;
      const { intake, ...chosen } = patch.booking;
      const current = visit();
      if (!isDeepStrictEqual(current, { ...key, data: { ...chosen, status: 'scheduled' } })) return false;
      const record = { ...key, data: { ...expected, ...patch, version: 'saved',
        lastChange: { operationKey: key.operationKey, previousVersion: expectedVersion } } };
      // Compare the exact visit again under the job write lock. A concurrent
      // cancellation cannot leave a new booked status on the original job.
      return db.prepare('UPDATE jobs SET body=?, version=? WHERE shop=? AND job=? AND version=?'
        + ' AND EXISTS (SELECT 1 FROM visits WHERE op=? AND body=?) AND ' + currentChoice)
        .run(JSON.stringify(record), record.data.version, shop, expected.jobId, expectedVersion,
          key.operationKey, JSON.stringify(current),
          ...writeConditions(key.operationKey, chosen, expectedReviewRef, expectedServiceRef)).changes === 1;
    },
  };

  function selection(offer, accepted = true, eventId) {
    const input = { logicalRequestId, slotId: offer.slotId, offerId: offer.offerId, accepted };
    // A delivery timestamp is not a decision identity. Replays keep the
    // original ID across restarts. A genuine new answer on the same offer
    // must have a separate source ID, even in the same millisecond.
    eventId ??= createHash('sha256').update(JSON.stringify([callId, input])).digest('hex');
    assert.match(eventId, /^[A-Za-z0-9_.:-]{1,96}$/);
    const body = JSON.stringify({ ...identity, eventId, data: { callId, slotId: input.slotId,
      offerId: input.offerId, accepted, selectedAtMs: clock.now } });
    const inserted = db.prepare('INSERT INTO selections(op, accepted, body) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(operationKey, accepted === true ? 1 : 0, body);
    if (!inserted.changes) {
      const prior = stored(db.prepare("SELECT body FROM selections WHERE op=? AND json_extract(body, '$.eventId')=?")
        .get(operationKey, eventId));
      const replay = JSON.parse(body);
      replay.data.selectedAtMs = prior.data.selectedAtMs;
      assert.ok(isDeepStrictEqual(replay, prior), 'Conflicting answer requires review.');
    }
    return input;
  }
  function editJob(changes) {
    const record = job();
    Object.assign(record.data, changes, { version: 'staff-edit', lastChange: 'staff' });
    db.prepare('UPDATE jobs SET version=?, body=? WHERE shop=? AND job=?')
      .run(record.data.version, JSON.stringify(record), shop, jobId);
  }
  function editAppointment(changes) {
    const record = visit();
    Object.assign(record.data, changes);
    db.prepare('UPDATE visits SET body=? WHERE op=?').run(JSON.stringify(record), operationKey);
  }
  return { config: { ...scope, keySecret, policy, adapter, paidOwner, now: () => clock.now }, request: { logicalRequestId },
    selection, calls, review, publishReview, paid, publishService, slots, clock, job, visit, editJob, editAppointment,
    endCall, recordEffect, admission,
    close: () => db.close() };
}

function appointmentDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'launch-appointment-'));
  const databasePath = path.join(directory, 'fixture.sqlite');
  const close = new Set();
  t.after(() => {
    for (const release of close) release();
    unlinkSync(databasePath);
    rmdirSync(directory);
  });
  return options => {
    const f = appointmentFixture({ ...options, databasePath });
    close.add(f.close);
    return { ...f, close: () => {
      if (close.delete(f.close)) f.close();
    } };
  };
}

module.exports = { appointmentFixture, appointmentDatabase };
