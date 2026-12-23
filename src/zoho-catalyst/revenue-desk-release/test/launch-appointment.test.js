'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLaunchAppointment, isVerifiedBooking, isInstalledBooking } = require('../lib/launch-appointment');
const { appointmentFixture, appointmentDatabase: database } = require('./helpers/launch-appointment');

function setup(t, options) {
  const f = appointmentFixture(options);
  t.after(f.close);
  return f;
}

async function select(f, workflow = createLaunchAppointment(f.config)) {
  const offer = await workflow.offer(f.request);
  assert.equal(offer.outcome, 'offered', offer.reason);
  return workflow.select(f.selection(offer));
}

function noPromise(result) {
  assert.equal(isVerifiedBooking(result), false);
  assert.equal(result.crmVerified, false);
  assert.equal(result.startMs, null);
  assert.equal(result.endMs, null);
  assert.equal(result.slotId, null);
  assert.ok(result.ownerId && result.backupOwnerId && result.ownerId !== result.backupOwnerId);
}

const none = { insertClaim: 0, reserve: 0, saveJob: 0 };
const once = { insertClaim: 1, reserve: 1, saveJob: 1 };

for (const origin of ['direct_paid', 'reviewed_free_test']) {
  for (const intent of ['service', 'estimate']) {
    test(origin + ' Thursday request verifies one Friday ' + intent + ' visit and its exact CRM job', async t => {
      const f = setup(t, { origin, intent });
      const workflow = createLaunchAppointment(f.config);
      const offered = await workflow.offer(f.request);
      assert.equal(offered.outcome, 'offered');
      assert.equal(offered.timeZone, 'America/Chicago');
      assert.equal(isVerifiedBooking(offered), false);
      assert.deepEqual(f.calls, none);
      const choice = f.selection(offered);
      const receipt = await workflow.select(choice);
      assert.ok(isVerifiedBooking(receipt) && Object.isFrozen(receipt));
      assert.equal(isVerifiedBooking({ ...receipt }), false);
      assert.equal(receipt.runtimeAuthority, false);
      assert.equal(receipt.outcome, 'booked');
      assert.equal(receipt.startMs, offered.startMs);
      assert.equal(receipt.endMs, offered.startMs + (intent === 'estimate' ? 30 : 60) * 60_000);
      assert.equal(receipt.appointmentId, f.visit().data.appointmentId);
      assert.equal(receipt.appointmentVerified && receipt.crmVerified, true);
      assert.equal(receipt.selectedAtMs, f.clock.now);
      assert.equal(f.job().data.booking.selectedAtMs, receipt.selectedAtMs);
      assert.equal(f.visit().data.selectedAtMs, receipt.selectedAtMs);
      for (const field of ['callId', 'contactRef', 'sourceRevision', 'issueRef', 'serviceCode', 'intent']) {
        assert.equal(receipt[field], f.review[field]);
        assert.equal(receipt[field], f.job().data.booking[field]);
        assert.equal(receipt[field], f.visit().data[field]);
      }
      const { data } = f.job();
      assert.equal(data.status, intent + '_visit_booked');
      assert.equal(data.booking.appointmentId, receipt.appointmentId);
      assert.equal(data.crmRecordId, receipt.crmRecordId);
      assert.deepEqual(data.booking.intake, f.review.intake);
      assert.equal(f.visit().data.fromMs, offered.startMs - 30 * 60_000);
      assert.equal(f.visit().data.untilMs, receipt.endMs + 10 * 60_000);
      for (const value of Object.values(f.review.intake)) {
        assert.equal(JSON.stringify([offered, receipt, f.visit()]).includes(value), false);
      }
      assert.deepEqual(await workflow.select(choice), receipt);
      assert.deepEqual(await workflow.reconcile(f.request), receipt);
      assert.deepEqual(f.calls, once);
    });
  }
}

test('the caller cannot enable a free, demo, staging or incorrectly paired setup', async t => {
  const f = setup(t);
  const { config } = f;
  for (const drift of [{ profile: 'sales_demo_v04' }, { profile: 'free_test' }, { environment: 'production' }]) {
    assert.throws(() => createLaunchAppointment({ ...config, binding: { ...config.binding, ...drift } }));
  }
  assert.throws(() => createLaunchAppointment({ ...config, origin: 'free' }));
  assert.throws(() => createLaunchAppointment({ ...config, backupOwnerId: config.ownerId }));
  assert.throws(() => createLaunchAppointment({ ...config, adapter: { ...config.adapter,
    readAppointment: config.adapter.reserve } }));
  for (const field of ['termsVersion', 'integrationVersion', 'activationReference', 'policyVersion',
    'locationId', 'entryEvidenceKey', 'paidAcceptanceId', 'pairingId']) {
    const other = createLaunchAppointment({ ...config, [field]: 'not-authorized' });
    noPromise(await other.offer(f.request));
  }
  const w = createLaunchAppointment(config);
  for (const drift of [{ companyId: 'other' }, { activationVerified: true }, { admin: true }]) {
    assert.equal((await w.offer({ ...f.request, ...drift })).outcome, 'held');
  }
  for (const drift of [{ permission: 'expired' }, { consentVerified: false }]) {
    const original = { ...f.review };
    Object.assign(f.review, drift);
    assert.equal((await w.offer(f.request)).outcome, 'held');
    Object.assign(f.review, original);
  }
  assert.deepEqual(f.calls, none);
});

test('the original entry, separate Launch acceptance and active service must belong to the same paid location', async t => {
  for (const origin of ['direct_paid', 'reviewed_free_test']) {
    const f = setup(t, { origin });
    const w = createLaunchAppointment(f.config);
    const { entry, acceptance, service } = f.paid;
    const changes = [
      [entry, { evidenceKey: 'wrong-key' }],
      [entry, { scope: { ...entry.scope, crmDealId: 'other' } }],
      [acceptance, { status: 'pending' }], [acceptance, { acceptedAtMs: 0 }],
      [acceptance, { plan: 'Growth' }], [acceptance, { termsVersion: 'earlier' }],
      [acceptance, { paidAcceptanceId: 'unrelated' }],
      [acceptance, { scope: { ...acceptance.scope, crmAccountId: 'other' } }],
      [service, { engagementType: 'free_test' }], [service, { status: 'staged' }],
      [service, { activationReference: 'other' }], [service, { startedAtMs: f.clock.now + 1 }],
      [service, { entryEvidenceKey: 'another' }], [service, { acceptedAtMs: acceptance.acceptedAtMs - 1 }],
      [service, { scope: { ...service.scope, billingOrganizationId: 'other' } }],
    ];
    if (origin === 'direct_paid') changes.push([entry, { approvedAtMs: 0 }],
      [entry, { approvedAtMs: acceptance.acceptedAtMs + 1 }]);
    else changes.push([entry, { reviewedAtMs: null }], [entry, { testStatus: 'cancelled' }],
      [entry, { completedAtMs: 0 }], [entry, { completedAtMs: entry.reviewedAtMs + 1 }]);
    for (const [subject, edit] of changes) {
      const prior = { ...subject };
      Object.assign(subject, edit);
      const held = await w.offer(f.request);
      assert.equal(held.reason, 'activation_unverified');
      noPromise(held);
      Object.assign(subject, prior);
    }
    for (const edit of [{ locationKey: 'other' }, { clientId: 'other' }, { configurationVersion: 'other' },
      { billingMode: 'live' }, { environment: 'production' }]) {
      const owner = { ...f.config.paidOwner, ...edit };
      const mismatched = createLaunchAppointment({ ...f.config, paidOwner: owner });
      const scopes = [entry.scope, acceptance.scope, service.scope];
      entry.scope = acceptance.scope = service.scope = owner;
      noPromise(await mismatched.offer(f.request));
      [entry.scope, acceptance.scope, service.scope] = scopes;
    }
    assert.deepEqual(f.calls, none);
  }
});

test('a corrected commercial source or cancellation cannot carry a previous choice into the claim', async t => {
  for (const change of ['corrected', 'revoked', 'expired', 'duplicate']) {
    const f = setup(t);
    const { readSelection, readPaid } = f.config.adapter;
    let selected = false;
    f.config.adapter.readSelection = key => {
      selected = true;
      return readSelection(key);
    };
    f.config.adapter.readPaid = key => {
      const rows = readPaid(key);
      if (selected && change === 'revoked') rows[0].service.status = 'cancelled';
      if (selected && change === 'expired') rows[0].validUntil = f.clock.now;
      if (selected && change === 'duplicate') rows.push(rows[0]);
      return rows;
    };
    const w = createLaunchAppointment(f.config);
    const choice = f.selection(await w.offer(f.request));
    if (change === 'corrected') f.paid.entry.approvedAtMs--;
    noPromise(await w.select(choice));
    assert.deepEqual(f.calls, none);
  }
});

test('private owner references stay with the paid reader and uninstalled claims cannot become office receipts', async t => {
  const { locationFixture } = require('./helpers/launch-setup');
  const site = locationFixture();
  const installation = await site.verify();
  const source = { lineRef: installation.coverage.mainRef, scheduleRef: installation.coverage.routeRef };
  const f = setup(t, installation.appointments);
  const operations = [];
  for (const [name, original] of Object.entries(f.config.adapter)) {
    f.config.adapter[name] = (...args) => {
      operations.push(args[0]);
      return original(...args);
    };
  }
  const receipt = await select(f);
  assert.equal(isVerifiedBooking(receipt), true);
  assert.equal(isInstalledBooking(receipt, source), false);
  const bound = createLaunchAppointment({ ...f.config, setup: installation });
  noPromise(await bound.reconcile(f.request));
  assert.deepEqual(f.calls, once);
  assert.doesNotMatch(JSON.stringify([operations, receipt, f.job(), f.visit()]),
    /crmAccountId|crmDealId|billingOrganizationId|fixture-billing|fixture-account|fixture-deal/);

  const g = setup(t, { ...installation.appointments, coverage: installation.coverage });
  const installed = createLaunchAppointment({ ...g.config, setup: installation });
  const accepted = await select(g, installed);
  assert.equal(isInstalledBooking(accepted, source), true);
  assert.equal(isInstalledBooking(accepted, { ...source, scheduleRef: 'other' }), false);
  assert.equal(isInstalledBooking(accepted, { ...source, lineRef: 'other' }), false);
  noPromise(await createLaunchAppointment(g.config).reconcile(g.request));
  g.paid.service.status = 'cancelled';
  noPromise(await installed.reconcile(g.request));
  assert.deepEqual(g.calls, once);
});

test('incomplete, existing, repeated, sensitive, out-of-area and unsafe calls never become new visits', async t => {
  const f = setup(t);
  const w = createLaunchAppointment(f.config);
  const { confirmation, intake } = f.review;
  for (const [change, reason] of [
    [{ relationship: 'repeat' }, 'repeat_request'],
    [{ relationship: 'existing_appointment' }, 'existing_appointment'],
    [{ customer: 'unresolved' }, 'identity_uncertain'],
    [{ urgency: 'urgent' }, 'human_review'],
    [{ sensitive: true }, 'human_review'],
    [{ intake: { ...intake, issue: 'Gate code 1234' } }, 'human_review'],
    [{ urgency: 'immediate_danger' }, 'safety_escalation'],
    [{ revision: 2 }, 'incomplete'],
    [{ postalCode: '99999' }, 'out_of_area'],
    [{ serviceCode: 'heater' }, 'unsupported_service'],
    ...['callId', 'sourceRevision', 'contactRef', 'issueRef', 'issue', 'location', 'timing', 'intent', 'callbackNumber'].map(field =>
      [{ confirmation: { ...confirmation, [field]: false } }, 'incomplete']),
  ]) {
    const before = { ...f.review };
    Object.assign(f.review, change);
    const result = await w.offer(f.request);
    assert.equal(result.reason, reason);
    noPromise(result);
    Object.assign(f.review, before);
  }
  assert.deepEqual(f.calls, none);
});

test('a revised callback requires a new confirmed revision and new choice, then only the correction reaches CRM', async t => {
  const f = setup(t), w = createLaunchAppointment(f.config);
  const older = f.selection(await w.offer(f.request));
  f.review.revision++;
  f.review.contactRef = 'contact-two';
  f.review.sourceRevision = 'revision-two';
  f.review.intake.callbackNumber = '+12025550182';
  assert.equal((await w.offer(f.request)).reason, 'incomplete');
  f.review.confirmation.revision++;
  f.review.confirmation.callbackNumber = f.review.intake.callbackNumber;
  assert.equal((await w.offer(f.request)).reason, 'incomplete');
  f.review.confirmation.contactRef = f.review.contactRef;
  f.review.confirmation.sourceRevision = f.review.sourceRevision;
  assert.equal((await w.select(older)).reason, 'selection_unverified');
  assert.deepEqual(f.calls, none);
  const current = await select(f, w);
  assert.ok(isVerifiedBooking(current));
  assert.equal(current.contactRef, 'contact-two');
  assert.equal(current.sourceRevision, 'revision-two');
  assert.equal(f.job().data.booking.intake.callbackNumber, f.review.intake.callbackNumber);
  assert.deepEqual(f.calls, once);
});

test('an existing operation cannot move to a different issue, contact or source revision', async t => {
  for (const field of ['issueRef', 'contactRef', 'sourceRevision']) {
    const f = setup(t);
    const original = await select(f);
    assert.ok(isVerifiedBooking(original));
    f.review[field] = 'replacement';
    f.review.confirmation[field] = f.review[field];
    const reread = await createLaunchAppointment(f.config).reconcile(f.request);
    assert.equal(reread.operationKey, original.operationKey);
    noPromise(reread);
    assert.equal(reread.reason, 'original_changed');
    assert.deepEqual(f.calls, once);
  }
});

test('an earlier job for a different service or intent blocks a new reservation', async t => {
  for (const field of ['serviceCode', 'intent', 'issueRef']) {
    const f = setup(t);
    const { readJob } = f.config.adapter;
    f.config.adapter.readJob = key => {
      const rows = readJob(key);
      rows[0].data[field] = 'another';
      return rows;
    };
    const result = await createLaunchAppointment(f.config).offer(f.request);
    assert.equal(result.reason, 'job_changed');
    noPromise(result);
    assert.deepEqual(f.calls, none);
  }
});

test('only a canonical regional IANA time zone can define staffed hours', t => {
  const { config } = setup(t);
  for (const timeZone of ['+04:00', '-06', 'UTC', 'CST', 'Etc/GMT+6', 'US/Central', 'america/chicago', 'undisclosed']) {
    assert.throws(() => createLaunchAppointment({ ...config, policy: { ...config.policy, timeZone } }));
  }
});

test('one local staffed window must contain travel, service and buffers, excluding holidays and clock changes', async t => {
  for (const [startMs, overrides, eligible] of [
    [Date.UTC(2027, 0, 8, 14, 29), {}, false],
    [Date.UTC(2027, 0, 8, 14, 30), {}, true],
    [Date.UTC(2027, 0, 8, 21, 50), {}, true],
    [Date.UTC(2027, 0, 8, 21, 51), {}, false],
    [Date.UTC(2027, 0, 9, 16), {}, false],
    [Date.UTC(2027, 0, 8, 16), { holidays: ['2027-01-08'] }, false],
    [Date.UTC(2027, 6, 9, 13, 30), {}, true],
    [Date.UTC(2027, 2, 14, 7, 30), { weekdays: [0], openMinute: 0 }, false],
    [Date.UTC(2027, 10, 7, 7, 30), { weekdays: [0], openMinute: 0 }, false],
  ]) {
    const f = setup(t, { startMs });
    Object.assign(f.config.policy, overrides);
    const result = await createLaunchAppointment(f.config).offer(f.request);
    assert.equal(result.outcome, eligible ? 'offered' : 'office_review');
    assert.deepEqual(f.calls, none);
  }
});

test('selection requires a live explicit choice for the signed offer and a matching, available window', async t => {
  for (const change of ['decline', 'missing', 'different', 'expired', 'duration', 'version', 'full', 'closed']) {
    const f = setup(t), w = createLaunchAppointment(f.config);
    const offer = await w.offer(f.request);
    const choice = change === 'missing' ? { ...f.request, accepted: true, offerId: offer.offerId, slotId: offer.slotId }
      : f.selection(offer, change !== 'decline');
    if (change === 'different') choice.offerId += '-other';
    if (change === 'expired') f.clock.now = offer.validUntil;
    if (change === 'duration') f.slots[0].endMs += 60_000;
    if (change === 'version') f.slots[0].version = 'changed';
    if (change === 'full') f.slots.length = 0;
    if (change === 'closed') f.review.latestMs = offer.startMs;
    noPromise(await w.select(choice));
    assert.deepEqual(f.calls, none);
  }
});

test('travel start ends a live offer or reservation even when the permission and clock budget remain valid', async t => {
  const startMs = Date.UTC(2027, 0, 8, 16);
  const depart = startMs - 30 * 60_000;
  for (const phase of ['offer', 'select', 'reserve', 'reconcile']) {
    const f = setup(t, { startMs, nowMs: depart - 1000 });
    const { readReview, reserve } = f.config.adapter;
    let reviews = 0;
    f.config.adapter.readReview = key => {
      const rows = readReview(key);
      reviews++;
      if ((phase === 'offer' && reviews === 2) || (phase === 'select' && f.calls.insertClaim)) {
        f.clock.now = depart;
      }
      return rows;
    };
    f.config.adapter.reserve = payload => {
      if (phase === 'reserve') f.clock.now = depart;
      return reserve(payload);
    };
    const workflow = createLaunchAppointment(f.config);
    const offered = await workflow.offer(f.request);
    if (phase === 'offer') {
      noPromise(offered);
      assert.deepEqual(f.calls, none);
      continue;
    }
    assert.equal(offered.validUntil, depart);
    const result = await workflow.select(f.selection(offered));
    if (phase === 'reconcile') {
      assert.ok(isVerifiedBooking(result));
      f.clock.now = depart + 1;
      assert.ok(isVerifiedBooking(await workflow.reconcile(f.request)));
      assert.deepEqual(f.calls, once);
    } else {
      noPromise(result);
      assert.equal(f.visit(), null);
      assert.equal(f.calls.reserve, phase === 'select' ? 0 : 1);
      assert.equal(f.calls.saveJob, 0);
    }
  }
});

test('simultaneous workers and repeat calls for one logical request never dispatch twice', async t => {
  const open = database(t);
  const a = open(), b = open();
  const outcomes = await Promise.all([select(a), select(b)]);
  assert.ok(outcomes.some(isVerifiedBooking));
  const later = createLaunchAppointment(b.config);
  assert.equal((await later.offer(b.request)).outcome, 'booked');
  assert.equal(a.calls.reserve + b.calls.reserve, 1);
  assert.equal(a.calls.saveJob + b.calls.saveJob, 1);
});

test('only the independently active original call can receive an offer or supply its choice', async t => {
  for (const change of ['missing', 'reassigned', 'later_start', 'uncertain', 'ended', 'handoff', 'callback']) {
    const f = setup(t);
    const { readCall, readAvailability } = f.config.adapter;
    f.config.adapter.readCall = key => {
      const rows = readCall(key);
      if (change === 'missing') return [];
      if (change === 'reassigned') rows[0].data.callId = 'second';
      if (change === 'later_start') rows[0].data.connectedAtMs++;
      if (change === 'uncertain') rows[0].data.state = 'unknown';
      return rows;
    };
    f.config.adapter.readAvailability = key => {
      if (change === 'ended') f.endCall();
      if (change === 'handoff' || change === 'callback') f.recordEffect(change);
      return readAvailability(key);
    };
    const held = await createLaunchAppointment(f.config).offer(f.request);
    assert.equal(held.outcome, 'office_review', change);
    assert.equal(held.offerId, undefined);
    assert.deepEqual(f.calls, none);
  }
  const open = database(t);
  const original = open(), second = open({ callId: 'second' });
  const first = createLaunchAppointment(original.config);
  const offer = await first.offer(original.request);
  assert.equal(offer.outcome, 'offered');
  const mismatched = await first.select(second.selection(offer));
  assert.equal(mismatched.reason, 'selection_unverified');
  assert.equal((await createLaunchAppointment(second.config).offer(second.request)).reason, 'call_unverified');
  const differentCall = setup(t, { callId: 'second' });
  const other = createLaunchAppointment(differentCall.config);
  assert.notEqual((await other.offer(differentCall.request)).offerId, offer.offerId);
  assert.equal((await other.select(differentCall.selection(offer))).reason, 'selection_unverified');
  for (const f of [original, second, differentCall]) assert.deepEqual(f.calls, none);
});

test('a competing handoff, callback or hang-up blocks each actual write on separate SQLite connections', async t => {
  for (const effect of ['handoff', 'callback', 'uncertain', 'ended']) {
    for (const stage of ['insertClaim', 'reserve', 'saveJob']) {
      const open = database(t);
      const a = open(), b = open();
      let recorded;
      const write = a.config.adapter[stage];
      a.config.adapter[stage] = payload => {
        a.clock.now++;
        recorded = effect === 'ended' ? b.endCall(a.clock.now) : b.recordEffect(effect);
        return write(payload);
      };
      const result = await select(a);
      assert.equal(recorded, true);
      assert.equal(result.outcome, 'reconcile');
      noPromise(result);
      assert.equal(Boolean(a.visit()), stage === 'saveJob');
      assert.equal(a.job().data.booking, null);
      assert.deepEqual(a.calls, { insertClaim: 1, reserve: stage === 'insertClaim' ? 0 : 1,
        saveJob: stage === 'saveJob' ? 1 : 0 });
      b.clock.now = a.clock.now;
      const other = createLaunchAppointment(b.config);
      noPromise(await other.reconcile(b.request));
      noPromise(await other.offer(b.request));
      assert.deepEqual(b.calls, none);
    }
  }
});

test('only read-only reconciliation can verify an original choice after a normal call end', async t => {
  for (const change of ['ended', 'same_instant', 'handoff', 'uncertain']) {
    const open = database(t);
    const a = open(), b = open();
    const { readJob } = a.config.adapter;
    a.config.adapter.readJob = key => {
      const rows = readJob(key);
      if (rows[0].data.booking) {
        a.clock.now++;
        if (change === 'ended') b.endCall(a.clock.now);
        else if (change === 'same_instant') b.endCall(a.clock.now - 1);
        else b.recordEffect(change);
      }
      return rows;
    };
    const first = createLaunchAppointment(a.config);
    const offer = await first.offer(a.request);
    const selectedAtMs = ++a.clock.now;
    const input = a.selection(offer);
    const result = await first.select(input);
    noPromise(result);
    assert.equal(result.reason, 'call_unverified');
    assert.deepEqual(a.calls, once);
    a.close();
    b.close();
    const restart = open();
    restart.clock.now += 120000;
    const flow = createLaunchAppointment(restart.config);
    noPromise(await flow.offer(restart.request));
    noPromise(await flow.select(input));
    const proof = await flow.reconcile(restart.request);
    if (change === 'ended') {
      assert.ok(isVerifiedBooking(proof));
      assert.equal(proof.callId, 'first');
      assert.equal(proof.selectedAtMs, selectedAtMs);
      assert.equal(proof.appointmentId, restart.visit().data.appointmentId);
    } else noPromise(proof);
    assert.deepEqual(restart.calls, none);
  }
});

test('a competing worker can withdraw the choice during the final pre-reservation permission read', async t => {
  const { locationFixture } = require('./helpers/launch-setup');
  const setup = await locationFixture().verify();
  const open = database(t);
  const options = { ...setup.appointments, coverage: setup.coverage };
  const a = open(options), b = open(options);
  const other = createLaunchAppointment({ ...b.config, setup });
  const { readPaid, readSelection } = a.config.adapter;
  let offer, refusal, checks = 0;
  a.config.adapter.readSelection = key => {
    checks++;
    return readSelection(key);
  };
  a.config.adapter.readPaid = async key => {
    if (checks === 2 && !refusal) refusal = await other.select(b.selection(offer, false));
    return readPaid(key);
  };
  const first = createLaunchAppointment({ ...a.config, setup });
  offer = await first.offer(a.request);
  const result = await first.select(a.selection(offer));
  assert.equal(refusal.outcome, 'reconcile');
  assert.equal(result.reason, 'selection_changed');
  assert.equal(result.outcome, 'reconcile');
  noPromise(result);
  noPromise(await other.reconcile(b.request));
  assert.equal(readSelection()[0].data.accepted, false);
  assert.equal(a.visit(), null);
  assert.deepEqual(a.calls, { ...none, insertClaim: 1 });
  assert.deepEqual(b.calls, none);
});

test('a newer choice fences the actual SQLite claim, reservation and CRM update across connections', async t => {
  for (const stage of ['insertClaim', 'reserve', 'saveJob']) {
    const open = database(t);
    const a = open(), b = open();
    const write = a.config.adapter[stage];
    let offer;
    a.config.adapter[stage] = payload => {
      b.selection(offer, false);
      return write(payload);
    };
    const first = createLaunchAppointment(a.config);
    offer = await first.offer(a.request);
    const result = await first.select(a.selection(offer));
    noPromise(result);
    assert.equal(result.outcome, 'reconcile');
    assert.equal(Boolean(a.visit()), stage === 'saveJob');
    assert.equal(a.job().data.booking, null);
    assert.deepEqual(a.calls, { insertClaim: 1, reserve: stage === 'insertClaim' ? 0 : 1,
      saveJob: stage === 'saveJob' ? 1 : 0 });
    noPromise(await createLaunchAppointment(b.config).reconcile(b.request));
    assert.deepEqual(b.calls, none);
  }
});

test('withdrawal after a successful write preserves the originals without confirming or repeating either write', async t => {
  for (const stage of ['after_reserve', 'after_save', 'during_confirmation', 'during_reconciliation']) {
    const open = database(t);
    const a = open(), b = open();
    const { reserve, saveJob, readJob } = a.config.adapter;
    let offer, withdrawOnRead = stage === 'during_confirmation';
    a.config.adapter.reserve = payload => {
      const ok = reserve(payload);
      if (stage === 'after_reserve') b.selection(offer, false);
      return ok;
    };
    a.config.adapter.saveJob = payload => {
      const ok = saveJob(payload);
      if (stage === 'after_save') b.selection(offer, false);
      return ok;
    };
    a.config.adapter.readJob = key => {
      const rows = readJob(key);
      if (rows[0].data.booking && withdrawOnRead) b.selection(offer, false);
      return rows;
    };
    const workflow = createLaunchAppointment(a.config);
    offer = await workflow.offer(a.request);
    const input = a.selection(offer);
    const originalChoice = a.config.adapter.readSelection()[0].data.selectionId;
    const first = await workflow.select(input);
    if (stage === 'during_reconciliation') {
      assert.ok(isVerifiedBooking(first));
      withdrawOnRead = true;
      noPromise(await workflow.reconcile(a.request));
    } else noPromise(first);
    assert.equal(a.visit().data.selectionId, originalChoice);
    if (stage === 'after_reserve') assert.equal(a.job().data.booking, null);
    else assert.equal(a.job().data.booking.selectionId, originalChoice);
    assert.deepEqual(a.calls, { ...once, saveJob: stage === 'after_reserve' ? 0 : 1 });
    a.close();
    b.close();
    const restart = open();
    const next = createLaunchAppointment(restart.config);
    assert.equal(restart.config.adapter.readSelection()[0].data.accepted, false);
    noPromise(await next.reconcile(restart.request));
    // The same answer at the same timestamp after a refusal is a different
    // decision. It cannot bless a save executed under the old one.
    restart.selection(offer);
    assert.notEqual(restart.config.adapter.readSelection()[0].data.selectionId, originalChoice);
    noPromise(await next.select(input));
    noPromise(await next.reconcile(restart.request));
    assert.deepEqual(restart.calls, none);
  }
});

test('different slot IDs with overlapping protected intervals compete atomically, with isolated companies', async t => {
  const open = database(t);
  const a = open();
  const b = open({ logicalRequestId: 'other-request',
    slotId: 'other-opening', startMs: a.slots[0].endMs + 15 * 60_000 });
  // Both see free capacity even in the last read. Only storage can arbitrate.
  let arrived = 0, release;
  const waiting = new Promise(resolve => { release = resolve; });
  for (const f of [a, b]) {
    const { reserve } = f.config.adapter;
    f.config.adapter.reserve = async (...args) => {
      if (++arrived === 2) release();
      await waiting;
      return reserve(...args);
    };
  }
  const outcomes = await Promise.all([select(a), select(b)]);
  assert.equal(outcomes.filter(isVerifiedBooking).length, 1);
  assert.equal(a.calls.saveJob + b.calls.saveJob, 1);
  noPromise(outcomes.find(r => !isVerifiedBooking(r)));
  const other = open({ companyId: 'fixture-company-b' });
  assert.ok(isVerifiedBooking(await select(other)));
  assert.notEqual(other.visit().operationKey, outcomes[0].operationKey);
  const foreign = createLaunchAppointment({ ...other.config, adapter: a.config.adapter });
  noPromise(await foreign.reconcile(other.request));
});

test('an ambiguous negative lookup or an unrelated CRM job cannot authorize a fresh reservation', async t => {
  for (const method of ['readClaim', 'readAppointment', 'readJob']) {
    const f = setup(t);
    const { readJob } = f.config.adapter;
    f.config.adapter[method] = key => {
      const [row] = readJob(key);
      if (method === 'readJob') row.data.customerId = 'other-customer';
      else row.data = false;
      return [row];
    };
    noPromise(await createLaunchAppointment(f.config).offer(f.request));
    assert.deepEqual(f.calls, none);
  }
});

test('a delayed claim, reservation or CRM patch cannot commit at the exclusive deadline', async t => {
  for (const stage of ['insertClaim', 'reserve', 'saveJob']) {
    for (const cause of ['budget', 'permission']) {
      const f = setup(t);
      const { adapter } = f.config;
      const write = adapter[stage], read = adapter.readPaid;
      const end = f.clock.now + 100;
      if (cause === 'budget') f.config.timeoutMs = 100;
      else adapter.readPaid = key => read(key).map(row => ({ ...row, validUntil: end }));
      let received, committed;
      adapter[stage] = command => {
        received = command.notAfterMs;
        f.clock.now = end;
        committed = write(command);
        return committed;
      };
      const result = await select(f);
      noPromise(result);
      assert.equal(received, end);
      assert.equal(committed, false);
      assert.equal(result.outcome, 'reconcile');
      assert.equal(!!f.visit(), stage === 'saveJob');
      assert.equal(f.job().data.status, 'open');
      const calls = { ...f.calls };
      noPromise(await createLaunchAppointment(f.config).reconcile(f.request));
      assert.deepEqual(f.calls, calls);
    }
  }
});

test('an edited calendar cannot publish a new booked status to the job during or after the last check', async t => {
  for (const phase of ['permission', 'write']) {
    for (const patch of [{ status: 'cancelled' }, { appointmentId: 'another-visit' }, { startMs: 0 }]) {
      const open = database(t);
      const f = open(), office = open();
      const { readPaid, saveJob } = f.config.adapter;
      f.config.adapter.readPaid = key => {
        if (phase === 'permission' && f.calls.reserve && !f.calls.saveJob) office.editAppointment(patch);
        return readPaid(key);
      };
      f.config.adapter.saveJob = command => {
        if (phase === 'write') office.editAppointment(patch);
        return saveJob(command);
      };
      const result = await select(f);
      noPromise(result);
      assert.equal(result.outcome, 'reconcile');
      assert.equal(result.appointmentVerified, false);
      assert.equal(f.job().data.status, 'open');
      assert.equal(f.calls.saveJob, phase === 'permission' ? 0 : 1);
      noPromise(await createLaunchAppointment(office.config).reconcile(office.request));
      assert.deepEqual(office.calls, none);
    }
  }
});

test('a staff edit after the last check blocks the conditional CRM patch and keeps the appointment for review', async t => {
  const f = setup(t);
  const { saveJob } = f.config.adapter;
  f.config.adapter.saveJob = (...args) => {
    f.editJob({ status: 'assigned_by_staff' });
    return saveJob(...args);
  };
  const result = await select(f);
  noPromise(result);
  assert.equal(result.reason, 'crm_conflict');
  assert.equal(result.appointmentVerified, true);
  assert.equal(f.job().data.status, 'assigned_by_staff');
  assert.ok(f.visit());
  noPromise(await createLaunchAppointment(f.config).reconcile(f.request));
  assert.deepEqual(f.calls, once);
});

for (const interrupted of ['insertClaim', 'reserve', 'saveJob']) {
  test('lost ' + interrupted + ' response is reconciled after restart without retrying either create', async t => {
    const open = database(t);
    const first = open();
    const write = first.config.adapter[interrupted];
    first.config.adapter[interrupted] = (...args) => {
      assert.equal(write(...args), true);
      throw new Error('Synthetic response loss');
    };
    try {
      const result = await select(first);
      noPromise(result);
      assert.equal(result.outcome, 'reconcile');
    } finally { first.close(); }
    const f = open();
    f.clock.now += 120_000;
    const restarted = createLaunchAppointment(f.config);
    const reread = await restarted.reconcile(f.request);
    if (interrupted === 'saveJob') assert.ok(isVerifiedBooking(reread));
    else noPromise(reread);
    assert.equal(Boolean(f.visit()), interrupted !== 'insertClaim');
    assert.equal(f.job().data.status, interrupted === 'saveJob' ? 'service_visit_booked' : 'open');
    await restarted.offer(f.request);
    assert.deepEqual(f.calls, none);
  });
}

test('revoked service, staff edits, wrong identity and ambiguous or stale reads invalidate earlier confirmation', async t => {
  for (const change of ['revoked', 'moved', 'staff', 'wrong_job', 'wrong_company', 'duplicate', 'stale', 'outage']) {
    const f = setup(t);
    assert.ok(isVerifiedBooking(await select(f)));
    const { adapter } = f.config, { readAppointment, readJob } = adapter;
    if (change === 'revoked') f.review.permission = 'revoked';
    if (change === 'moved') f.editAppointment({ startMs: f.slots[0].startMs + 1000 });
    if (change === 'staff') f.editJob({});
    if (change === 'wrong_job') adapter.readJob = key => {
      const rows = readJob(key);
      rows[0].data.propertyId = 'other-property';
      return rows;
    };
    if (change === 'wrong_company') adapter.readAppointment = key => {
      const rows = readAppointment(key);
      rows[0].scope.binding.companyId = 'other-company';
      return rows;
    };
    if (change === 'duplicate') adapter.readAppointment = key => [...readAppointment(key), ...readAppointment(key)];
    if (change === 'stale') adapter.readAppointment = key => {
      const rows = readAppointment(key);
      rows[0].observedAt--;
      return rows;
    };
    if (change === 'outage') adapter.readJob = () => { throw new Error('Synthetic outage'); };
    noPromise(await createLaunchAppointment(f.config).reconcile(f.request));
    assert.deepEqual(f.calls, once);
  }
});

test('a correction in flight preserves the original appointment and prevents an obsolete CRM save', async t => {
  for (const change of ['contact', 'timing']) {
    const f = setup(t);
    const { readAppointment } = f.config.adapter;
    f.config.adapter.readAppointment = key => {
      const rows = readAppointment(key);
      if (rows.length) {
        f.review.revision++;
        f.review.confirmation.revision++;
        if (change === 'timing') f.review.earliestMs = f.slots[0].endMs;
        else f.review.confirmation.callbackNumber = f.review.intake.callbackNumber = '+12025550188';
      }
      return rows;
    };
    const result = await select(f);
    noPromise(result);
    assert.equal(result.reason, 'review_changed');
    assert.ok(f.visit());
    assert.equal(f.job().data.booking, null);
    assert.deepEqual(f.calls, { insertClaim: 1, reserve: 1, saveJob: 0 });
  }
});

test('a calendar replacement with matching fields cannot certify the earlier appointment', async t => {
  const f = setup(t);
  const { saveJob } = f.config.adapter;
  f.config.adapter.saveJob = payload => {
    const saved = saveJob(payload);
    f.editAppointment({ appointmentId: 'replacement' });
    return saved;
  };
  const result = await select(f);
  noPromise(result);
  assert.equal(result.appointmentId, null);
  assert.equal(result.appointmentVerified, false);
  assert.equal(result.reason, 'appointment_unverified');
  assert.deepEqual(f.calls, once);
});

test('calendar edits during CRM read cannot certify a cancelled, moved or replaced appointment', async t => {
  for (const patch of [{ status: 'cancelled' }, { appointmentId: 'replacement' }, { startMs: 0 }]) {
    for (const phase of ['select', 'reconcile']) {
      const f = setup(t);
      if (phase === 'reconcile') assert.ok(isVerifiedBooking(await select(f)));
      const { readJob } = f.config.adapter;
      f.config.adapter.readJob = key => {
        const rows = readJob(key);
        if (rows[0].data.booking) f.editAppointment(patch);
        return rows;
      };
      const workflow = createLaunchAppointment(f.config);
      const result = phase === 'select' ? await select(f, workflow) : await workflow.reconcile(f.request);
      noPromise(result);
      assert.equal(result.outcome, 'reconcile');
      assert.equal(result.reason, 'appointment_unverified');
      assert.equal(result.appointmentId, null);
      assert.equal(result.appointmentVerified, false);
      assert.deepEqual(f.calls, once);
    }
  }
});

test('permission lost during final CRM read prevents confirmation even when both records persisted', async t => {
  const f = setup(t);
  const { readJob } = f.config.adapter;
  f.config.adapter.readJob = key => {
    const rows = readJob(key);
    if (rows[0].data.booking) f.review.permission = 'revoked';
    return rows;
  };
  const result = await select(f);
  noPromise(result);
  assert.equal(result.reason, 'activation_unverified');
  assert.equal(f.job().data.booking.appointmentId, f.visit().data.appointmentId);
  assert.deepEqual(f.calls, once);
});

test('a spent claim cannot reach the calendar once review, slot or deadline changes', async t => {
  for (const change of ['withdrawn', 'danger', 'sold', 'timeout']) {
    const f = setup(t);
    const { insertClaim } = f.config.adapter;
    f.config.adapter.insertClaim = data => {
      const inserted = insertClaim(data);
      if (change === 'danger') f.review.urgency = 'immediate_danger';
      if (change === 'withdrawn') f.review.permission = 'revoked';
      if (change === 'sold') f.slots.length = 0;
      if (change === 'timeout') f.clock.now += f.config.timeoutMs;
      return inserted;
    };
    f.config.timeoutMs = 100;
    const result = await select(f);
    noPromise(result);
    assert.equal(result.outcome, change === 'danger' ? 'safety_escalation' : 'reconcile');
    assert.deepEqual(f.calls, { ...none, insertClaim: 1 });
  }
});
