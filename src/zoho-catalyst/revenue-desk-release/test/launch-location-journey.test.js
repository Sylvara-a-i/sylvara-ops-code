'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchAppointment, createPairingExercise, isVerifiedBooking,
  isInstalledCalendarOnly } = require('../lib/launch-appointment');
const { DatabaseSync } = require('node:sqlite');
const { createLaunchAgreementReview } = require('../lib/launch-agreement');
const { launchFixture } = require('./helpers/launch-agreement');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { summarizeOffice } = require('../lib/pilot-results-review');
const { reviewOfficeShift } = require('../lib/managed-office-review');
const { appointmentFixture, appointmentDatabase } = require('./helpers/launch-appointment');
const { locationFixture } = require('./helpers/launch-setup');
const { officeFixture, THURSDAY } = require('./helpers/office-follow-through');

async function location(t, companyId, origin, intent, open = appointmentFixture, decisionAt = THURSDAY + 60000) {
  let at = decisionAt;
  const site = locationFixture({ companyId, now: () => at });
  const setup = await site.verify();
  const connectedAt = at - 44000;
  const pair = open({ ...setup.appointments, coverage: setup.coverage, origin, intent, nowMs: at, connectedAtMs: connectedAt });
  if (open === appointmentFixture) t.after(pair.close);
  const make = (plan = setup) => createLaunchAppointment({ ...pair.config, setup: plan });
  const flow = make();
  const office = officeFixture({ scope: setup.scope, requestId: pair.request.logicalRequestId, now: () => at });
  Object.assign(office.source, { lineRef: setup.coverage.mainRef, scheduleRef: setup.coverage.routeRef });
  const bookingReader = reader => async () => {
    const current = await reader.reconcile(pair.request);
    return { scope: setup.scope, periodId: office.source.periodId, access: 'approved',
      observedAt: at, validUntil: at + 30000,
      bookings: current.outcome === 'booked' || current.calendarOnlyRef || current.reversal ? [current] : [] };
  };
  const readBookings = bookingReader(flow);
  const view = createOfficeFollowThrough({ ...office.config, readBookings });
  function link(result) {
    at += 100;
    pair.clock.now = at;
    pair.endCall();
    const [call] = office.source.calls;
    Object.assign(call, { connectedAt, connectedMs: at - connectedAt });
    Object.assign(call.details, { intent, issueRef: pair.review.issueRef, reason: pair.review.serviceCode,
      bookingOperationKey: result.operationKey, saveStatus: 'pending_readback',
      dueAt: connectedAt + setup.dueMinutes * 60000, backupAt: connectedAt + setup.backupMinutes * 60000 });
    const job = pair.job().data;
    if (job.booking) office.adjust({ action: 'appointment_link', source: 'customer_crm',
      appointmentRef: job.booking.appointmentId, callId: job.booking.callId,
      operationKey: job.lastChange.operationKey, sourceRevision: job.booking.sourceRevision });
  }
  return { site, setup, pair, make, flow, view, office, link, readBookings, bookingReader,
    advance(ms) { at += ms; pair.clock.now = at; } };
}

test('an installed booking and its first renewal retain the same acceptance and activation for each origin', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const firstPeriod = { startMs: Date.UTC(2027, 0, 1), endMs: Date.UTC(2027, 1, 1) };
  const renewal = { startMs: firstPeriod.endMs, endMs: Date.UTC(2027, 2, 1) };
  for (const origin of ['reviewed_free_test', 'direct_paid']) {
    let now = firstPeriod.startMs;
    const site = locationFixture({ companyId: 'shop-' + origin, now: () => now });
    const { binding, locationId, pairingId, mainRef } = site.site;
    const scope = { clientId: binding.companyId, locationKey: locationId,
      environment: 'development', billingMode: 'test', billingOrganizationId: 'fixture-billing',
      configurationVersion: binding.configurationVersion, configurationVersionId: 'version-' + origin,
      crmAccountId: 'account-' + origin, crmDealId: 'deal-' + origin, deploymentId: 'deployment-' + origin };
    const f = launchFixture({ tag: origin, entryKind: origin, firstPeriod, scope,
      setup: { lineRef: mainRef, pairRef: pairingId } });
    const terms = createLaunchAgreementReview({ db, scope, ...f.policy });
    f.batch.observedAtMs = now;
    const saved = terms.accept(f.batch, f.acceptance, f.setup);
    assert.equal(saved.status, 'verified');
    assert.equal(saved.billingAuthority, false);
    const { service, entry } = f.batch.snapshot;
    site.accept(site.rows[0], now);
    site.release.activationReference = service.activationReference;
    now = THURSDAY + 60000;
    const setup = await site.verify();
    const { termsVersion, paidAcceptanceId, acceptedAtMs, entryEvidenceKey, engagementType, plan } = f.acceptance;
    const record = { scope, termsVersion, paidAcceptanceId, acceptedAtMs, entryEvidenceKey, engagementType };
    // Project the independently accepted service onto the smaller call read.
    // No price, subscription, customer detail or invoice belongs on the call.
    const paidProof = { entry, acceptance: { ...record, plan, entryKind: origin, status: 'accepted' },
      service: { ...record, origin, status: 'active', startedAtMs: service.startedAtMs,
        activationReference: service.activationReference } };
    const pair = appointmentFixture({ ...setup.appointments, coverage: setup.coverage,
      origin, paidProof, nowMs: now, connectedAtMs: now - 44000 });
    t.after(pair.close);
    const flow = createLaunchAppointment({ ...pair.config, setup });
    for (const row of [pair.paid.service, pair.paid.acceptance]) row.paidAcceptanceId = 'other-acceptance';
    assert.notEqual((await flow.offer(pair.request)).outcome, 'offered');
    for (const row of [pair.paid.service, pair.paid.acceptance]) row.paidAcceptanceId = paidAcceptanceId;
    const offer = await flow.offer(pair.request);
    assert.equal(offer.outcome, 'offered');
    const booking = await flow.select(pair.selection(offer));
    assert.equal(booking.outcome, 'booked');
    assert.equal(pair.calls.reserve, 1);
    assert.equal(pair.calls.saveJob, 1);
    const next = terms.review(f.month(renewal));
    assert.equal(next.agreementRef, saved.agreementRef);
    assert.equal(next.termsVersion, termsVersion);
    assert.equal(next.setupMinor, 0);
  }
});

test('the same release supports both paid origins and preserves a confirmed estimate as an estimate', async t => {
  const a = await location(t, 'first-company', 'direct_paid', 'service');
  const b = await location(t, 'second-company', 'reviewed_free_test', 'estimate');
  const booked = [];
  for (const shop of [a, b]) {
    const { pair, flow, setup } = shop;
    const offer = await flow.offer(pair.request);
    assert.equal(offer.outcome, 'offered');
    assert.equal(offer.validUntil, setup.validUntil);
    const choice = pair.selection(offer);
    const result = await flow.select(choice);
    assert.equal(result.outcome, 'booked');
    assert.equal(result.intent, pair.review.intent);
    assert.equal(result.runtimeAuthority, false);
    assert.equal((await flow.select(choice)).appointmentId, result.appointmentId);
    shop.link(result);
    const view = await shop.view.snapshot();
    assert.equal(view.requests[0].appointmentRef, result.appointmentId);
    assert.equal(view.requests[0].intent, result.intent);
    assert.equal(summarizeOffice(view).verifiedAiBookings, 1);
    assert.equal(summarizeOffice(view).paidJobs, null);
    assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
    booked.push(result);
  }
  assert.notEqual(booked[0].operationKey, booked[1].operationKey);
  assert.equal(b.pair.job().data.status, 'estimate_visit_booked');
  assert.throws(() => a.make(b.setup));
  assert.throws(() => a.make({ ...a.setup }));
  const crossed = createOfficeFollowThrough({ ...a.office.config, readBookings: b.readBookings });
  await assert.rejects(crossed.snapshot(), /requires review/);
  a.site.release.permission = 'withdrawn';
  const held = await a.view.snapshot();
  assert.equal(summarizeOffice(held).verifiedAiBookings, 0);
  assert.equal(summarizeOffice(held).unverifiedSaves, 1);
  assert.equal(summarizeOffice(await b.view.snapshot()).verifiedAiBookings, 1);
  assert.equal(a.pair.calls.reserve, 1);
});

test('simultaneous companies can claim the same local job and slot keys without sharing a calendar or report', async t => {
  const open = appointmentDatabase(t);
  const shops = await Promise.all([
    location(t, 'first-company', 'direct_paid', 'service', open),
    location(t, 'second-company', 'reviewed_free_test', 'service', open),
  ]);
  const [a, b] = shops;
  assert.notEqual(a.setup.coverage.mainRef, b.setup.coverage.mainRef);
  assert.notEqual(a.setup.coverage.numberRef, b.setup.coverage.numberRef);
  assert.deepEqual(a.pair.request, b.pair.request);
  assert.deepEqual(a.pair.review.subject, b.pair.review.subject);
  const offers = await Promise.all(shops.map(s => s.flow.offer(s.pair.request)));
  assert.equal(offers[0].slotId, offers[1].slotId);
  assert.notEqual(offers[0].offerId, offers[1].offerId);
  const choices = shops.map((s, i) => s.pair.selection(offers[i]));
  const results = await Promise.all(shops.map((s, i) => s.flow.select(choices[i])));
  assert.notEqual(results[0].appointmentId, results[1].appointmentId);
  for (const [i, s] of shops.entries()) {
    assert.equal(results[i].outcome, 'booked');
    assert.equal((await s.flow.select(choices[i])).appointmentId, results[i].appointmentId);
    assert.equal(s.pair.job().data.booking.appointmentId, results[i].appointmentId);
    s.link(results[i]);
  }
  const [first, second] = await Promise.all(shops.map(s => s.view.snapshot()));
  assert.equal(first.requests[0].appointmentRef, results[0].appointmentId);
  assert.equal(second.requests[0].appointmentRef, results[1].appointmentId);
  a.site.release.permission = 'withdrawn';
  const [held, unchanged] = await Promise.all(shops.map(s => s.view.snapshot()));
  assert.equal(summarizeOffice(held).unverifiedSaves, 1);
  assert.equal(unchanged.version, second.version);
  assert.equal(summarizeOffice(unchanged).verifiedAiBookings, 1);
  for (const s of shops) assert.deepEqual(s.pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('a call received before closing cannot use an after-hours booking even when the choice would be later', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'service', appointmentFixture, THURSDAY + 30000);
  const result = await shop.flow.offer(shop.pair.request);
  assert.equal(result.outcome, 'office_review');
  assert.equal(result.offerId, undefined);
  assert.deepEqual(shop.pair.calls, { insertClaim: 0, reserve: 0, saveJob: 0 });
});

test('an installed appointment requires a distinct admission on the same line, call and release', async t => {
  for (const mutate of [
    a => { a.status = 'offered'; }, a => { a.admittedAtMs++; },
    a => { a.callId = 'other'; }, a => { a.evidence.call.path.reverse(); },
    a => { a.evidence.callRef = a.evidence.call.callRef = 'e'.repeat(64); },
    a => { a.evidence.route.verifiedMode = 'AlwaysOn'; },
    a => { a.evidence.route.activeSince = a.admittedAtMs - 3000; },
    a => { a.evidence.call.simultaneousCalls = 3; },
  ]) {
    const { pair, flow } = await location(t, 'first-company', 'direct_paid', 'service');
    const offer = await flow.offer(pair.request);
    assert.equal(offer.outcome, 'offered');
    mutate(pair.admission);
    assert.equal((await flow.offer(pair.request)).outcome, 'office_review');
    const result = await flow.select(pair.selection(offer));
    assert.equal(result.outcome, 'office_review');
    assert.equal(result.startMs, null);
    assert.deepEqual(pair.calls, { insertClaim: 0, reserve: 0, saveJob: 0 });
  }
});

test('a handoff during final admission readback retains both saved records without a live confirmation', async t => {
  const { pair, make } = await location(t, 'first-company', 'direct_paid', 'service');
  const read = pair.config.adapter.readAdmission;
  let transferred = false;
  pair.config.adapter.readAdmission = (...args) => {
    if (pair.calls.saveJob && !transferred) transferred = pair.recordEffect('handoff');
    return read(...args);
  };
  const flow = make();
  const choice = pair.selection(await flow.offer(pair.request));
  const result = await flow.select(choice);
  assert.equal(transferred, true);
  assert.equal(result.outcome, 'reconcile');
  assert.equal(result.startMs, null);
  assert.equal(pair.visit().data.appointmentId, pair.job().data.booking.appointmentId);
  assert.equal((await flow.reconcile(pair.request)).outcome, 'reconcile');
  assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('a superseded or expired location is held before any allocation or calendar write', async t => {
  for (const change of ['expiry', 'new_rule', 'during_selection', 'during_save']) {
    const shop = await location(t, 'first-company', 'direct_paid', 'service');
    const { site, pair } = shop;
    const offer = await shop.flow.offer(pair.request);
    const choice = pair.selection(offer);
    if (change === 'expiry') shop.advance(5000);
    if (change === 'new_rule') {
      await site.choose(1);
      site.accept();
    }
    if (change.startsWith('during')) {
      const key = change === 'during_selection' ? 'readSelection' : 'saveJob';
      const original = pair.config.adapter[key];
      pair.config.adapter[key] = (...args) => {
        const response = original(...args);
        site.release.permission = 'withdrawn';
        return response;
      };
    }
    const result = await shop.make().select(choice);
    assert.notEqual(result.outcome, 'booked');
    assert.equal(result.crmVerified, false);
    const attempts = change === 'during_save' ? 1 : 0;
    assert.deepEqual(pair.calls, { insertClaim: attempts, reserve: attempts, saveJob: attempts });
    if (attempts) {
      assert.equal(result.outcome, 'reconcile');
      assert.equal((await shop.make().reconcile(pair.request)).outcome, 'reconcile');
      assert.equal(pair.calls.reserve, 1);
    }
  }
});

test('a released office-only preset withdraws an open offer while callbacks and another shop continue', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'service');
  const other = await location(t, 'other-company', 'reviewed_free_test', 'estimate');
  const { pair, site, flow, office } = shop;
  const offer = await flow.offer(pair.request);
  const choice = pair.selection(offer);
  const next = await site.choose(2);
  assert.equal(next.view.message, 'saved');
  assert.equal(await site.verify(), null);
  assert.equal((await flow.offer(pair.request)).outcome, 'offered');
  site.accept();
  const held = await site.verify();
  assert.equal(held.appointments, null);
  assert.throws(() => createLaunchAppointment(pair.config));
  assert.throws(() => createLaunchAppointment({ ...pair.config, setup: undefined }));
  assert.throws(() => createLaunchAppointment({ ...pair.config, setup: null }));
  assert.throws(() => createPairingExercise({ ...pair.config, setup: held }));
  assert.throws(() => createLaunchAppointment({ ...pair.config,
    policyVersion: held.revision.ruleVersion, setup: held }));
  assert.notEqual((await flow.select(choice)).outcome, 'booked');
  assert.deepEqual(pair.calls, { insertClaim: 0, reserve: 0, saveJob: 0 });
  assert.equal(pair.visit(), null);
  assert.equal(pair.job().data.status, 'open');
  office.source.scheduleRef = held.coverage.routeRef;
  assert.equal((await office.snapshot()).callbacks[0].nextStep, 'office_callback');
  assert.equal((await other.flow.offer(other.pair.request)).outcome, 'offered');
  await site.choose(0);
  site.accept();
  const restored = await site.verify();
  assert.ok(restored.appointments);
  assert.notEqual(restored.revision.ruleVersion, shop.setup.revision.ruleVersion);
  assert.notEqual((await flow.select(choice)).outcome, 'booked');
  assert.deepEqual(pair.calls, { insertClaim: 0, reserve: 0, saveJob: 0 });
});

test('the paid drain reaches the closed owner period and keeps its original link across office-only and restore', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'service');
  const { site, pair, flow, office } = shop;
  const result = await flow.select(pair.selection(await flow.offer(pair.request)));
  assert.equal(result.outcome, 'booked');
  shop.link(result);
  const [drain] = office.source.calls;
  assert.equal(drain.details.reason, 'drain');
  const end = drain.connectedAt + drain.connectedMs;
  Object.assign(office.source, { startAt: end - 28 * 86400000, endAt: end });
  const visit = pair.visit();
  const job = pair.job();
  assert.equal(visit.data.appointmentId, job.data.booking.appointmentId);
  const original = await shop.view.snapshot();
  const shift = await reviewOfficeShift(shop.setup, original);
  assert.equal(shift.summary.endAt, original.asOf);
  assert.equal(shift.summary.connectedCalls, 1);
  assert.equal(shift.summary.eligibleRequests, 1);
  assert.equal(shift.summary.verifiedAiBookings, 1);
  assert.equal(shift.summary.priorVisitsToRecheck, 0);
  assert.equal(shift.summary.paidJobs, null);
  assert.equal(shift.summary.collections, null);
  assert.equal(shift.deliveryAuthorized, false);
  assert.equal(JSON.stringify(shift.summary).includes(result.appointmentId), false);

  for (const option of [2, 0]) {
    shop.advance(100);
    await site.choose(option);
    site.accept();
    const plan = await site.verify();
    office.source.scheduleRef = plan.coverage.routeRef;
    // Rebuild the reader as on a restart. No old workflow or in-memory
    // cache is needed to find the original job when fresh proof is absent.
    const view = await createOfficeFollowThrough(office.config).snapshot();
    const [item] = view.unresolved;
    assert.equal(item.nextStep, 'review');
    assert.equal(item.priorAppointmentRef, result.appointmentId);
    assert.equal(item.appointmentRef, undefined);
    assert.equal(item.bookingStatus, 'prior_link');
    const check = await reviewOfficeShift(plan, view);
    assert.equal(check.summary.verifiedAiBookings, 0);
    assert.equal(check.summary.priorVisitsToRecheck, 1);
    assert.equal(check.summary.unknownOutcomes, 1);
    assert.equal(check.summary.unverifiedSaves, 1);
    assert.equal(check.summary.openCallbacks, 0);
    assert.equal(check.attention[0].reviewer, plan.ownerId);
    assert.equal(JSON.stringify(check.summary).includes(result.appointmentId), false);
    assert.equal((await shop.view.snapshot()).version, view.version);
    assert.equal(await shop.view.isCurrent(original), false);
    assert.deepEqual(pair.job(), job);
    assert.deepEqual(pair.visit(), visit);
    assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
  }
});

test('a matching CRM reversal and calendar read survive a corrected repeat without changing another shop', async t => {
  const peer = await location(t, 'other-company', 'direct_paid', 'service');
  peer.link(await peer.flow.select(peer.pair.selection(await peer.flow.offer(peer.pair.request))));
  const untouched = await peer.view.snapshot();
  for (const action of ['cancelled', 'missed']) {
    const shop = await location(t, 'first-company', action === 'cancelled' ? 'direct_paid' : 'reviewed_free_test', 'service');
    const { office, pair, flow, site } = shop;
    const saved = await flow.select(pair.selection(await flow.offer(pair.request)));
    shop.link(saved);
    assert.equal(summarizeOffice(await shop.view.snapshot()).verifiedAiBookings, 1);
    const correction = office.adjust({ action: 'correct_contact', contactRef: 'corrected' });
    shop.advance(2000);
    const repeat = office.call('second', 'service_request', { contactRef: correction.contactRef,
      sourceRevision: correction.evidenceId }, { connectedAt: pair.clock.now - 1000, connectedMs: 1000 });
    office.source.calls.push(repeat);
    if (action === 'missed') shop.advance(saved.endMs - pair.clock.now + 1);
    const plan = await site.verify();
    const readBookings = shop.bookingReader(shop.make(plan));
    const view = createOfficeFollowThrough({ ...office.config, readBookings });
    const event = office.adjust({ action, source: 'customer_crm', appointmentRef: saved.appointmentId,
      previous: repeat.evidenceId });
    const dueAt = pair.clock.now - 1;
    office.source.calls.push(office.call('unrelated', 'service_request',
      { requestId: 'unrelated', issueRef: 'other', dueAt }, { connectedAt: dueAt - 60000 }));
    Object.assign(office.source, { endAt: pair.clock.now, startAt: pair.clock.now - 28 * 86400000 });
    async function pending() {
      const snapshot = await view.snapshot();
      const { summary } = await reviewOfficeShift(plan, snapshot);
      assert.equal(snapshot.unresolved[0].priorAppointmentRef, saved.appointmentId);
      assert.deepEqual([summary.verifiedAiBookings, summary.cancelledAppointments, summary.missedAppointments,
        summary.unverifiedSaves, summary.unknownOutcomes, summary.openCallbacks], [0, 0, 0, 1, 1, 1]);
    }
    await pending(); // The CRM audit event cannot override an active pair.
    pair.editAppointment({ status: action });
    await pending(); // Calendar only.
    pair.editJob({ status: action });
    const after = await view.snapshot();
    const [task] = after.unresolved;
    assert.equal(task.contactRef, correction.contactRef);
    assert.deepEqual(task.callIds, ['first', 'second']);
    assert.equal(task.priorAppointmentRef, saved.appointmentId);
    assert.equal(task.appointmentRef, undefined);
    assert.equal(task.nextStep, 'review');
    assert.equal(task.bookingStatus, action);
    const { summary, attention } = await reviewOfficeShift(plan, after);
    assert.equal(summary[action + 'Appointments'], 1);
    assert.deepEqual([summary.connectedCalls, summary.eligibleRequests, summary.repeatCalls, summary.bookedByOffice,
      summary.verifiedAiBookings, summary.unverifiedSaves, summary.unknownOutcomes, summary.openCallbacks,
      summary.priorVisitsToRecheck, summary.paidJobs, summary.collections], [3, 2, 1, 0, 0, 0, 0, 1, 0, null, null]);
    assert.ok(attention.some(row => row.requestId === 'unrelated' && row.reviewer === plan.backupOwnerId));
    assert.ok(!JSON.stringify(summary).includes(saved.appointmentId));
    office.changes.push(structuredClone(event));
    office.source.changeIds.push(event.evidenceId);
    assert.equal((await view.snapshot()).version, after.version);
    let previous = event.evidenceId;
    for (const [disposition, state] of [['close', 'closed'], ['reopen', 'open'], ['unknown', 'unknown']]) {
      previous = office.adjust({ action: disposition, previous }).evidenceId;
      const updated = await view.snapshot();
      const item = updated.requests.find(r => r.requestId === task.requestId);
      assert.equal(item.state, state);
      assert.equal(item.nextStep, state === 'closed' ? 'none' : 'review');
      assert.equal(summarizeOffice(updated)[action + 'Appointments'], 1);
      if (state === 'closed') {
        assert.deepEqual(updated.unresolved, []);
        assert.equal((await reviewOfficeShift(plan, updated)).attention.length, 1);
        office.changes.push(structuredClone(event));
        office.source.changeIds.push(event.evidenceId);
        assert.equal((await view.snapshot()).version, updated.version);
      }
    }
    assert.equal((await peer.view.snapshot()).version, untouched.version);
    pair.editAppointment({ status: 'scheduled' });
    await pending();
    assert.equal(await view.isCurrent(after), false);
    assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
  }
});

test('a terminal pair cannot stand in for the original CRM event, approval or fresh readback', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'estimate');
  const { pair, flow, office, view } = shop;
  const saved = await flow.select(pair.selection(await flow.offer(pair.request)));
  shop.link(saved);
  const { booking } = pair.job().data;
  pair.editAppointment({ status: 'cancelled' });
  pair.editJob({ status: 'cancelled' });
  const evidence = await shop.readBookings();
  const [receipt] = evidence.bookings;
  assert.equal(receipt.reversal, 'cancelled');
  assert.equal(isVerifiedBooking(receipt) || isInstalledCalendarOnly(receipt, office.source), false);
  for (const field of ['slotId', 'startMs', 'endMs', 'crmRecordId', 'appointmentId']) assert.equal(receipt[field], null);
  const held = async (reader = view) => {
    const snapshot = await reader.snapshot();
    const totals = summarizeOffice(snapshot);
    assert.equal(snapshot.unresolved[0].priorAppointmentRef, saved.appointmentId);
    assert.deepEqual([totals.verifiedAiBookings, totals.cancelledAppointments, totals.missedAppointments,
      totals.openCallbacks, totals.unverifiedSaves, totals.unknownOutcomes], [0, 0, 0, 0, 1, 1]);
  };
  await held();
  const event = office.adjust({ action: 'cancelled', source: 'customer_crm', appointmentRef: saved.appointmentId });
  await held(office); // The history by itself cannot prove a reversal.
  for (const patch of [{ source: 'customer_fsm' }, { source: 'office' }, { appointmentRef: 'other' },
    { previous: 'wrong' }, { scope: { ...event.scope, companyId: 'other' } }]) {
    office.changes[1] = { ...event, ...patch };
    await assert.rejects(view.snapshot(), /Office evidence/);
  }
  office.changes[1] = event;
  const inject = bookings => createOfficeFollowThrough({ ...office.config, readBookings: async () => ({
    ...evidence, observedAt: pair.clock.now, bookings }) }).snapshot();
  await assert.rejects(inject([{ ...receipt }]), /Office evidence/);
  await assert.rejects(inject([receipt, receipt]), /Office evidence/);
  shop.advance(1);
  await assert.rejects(inject([receipt]), /Office evidence/);
  pair.editJob({ booking: { ...booking, appointmentId: 'other' } });
  await held();
  pair.editJob({ booking });
  assert.equal(summarizeOffice(await view.snapshot()).cancelledAppointments, 1);
  for (const name of ['readAppointment', 'readJob']) {
    const original = pair.config.adapter[name];
    let reads = 0;
    pair.config.adapter[name] = key => {
      const rows = original(key);
      if (++reads === 2) rows[0].data.status = 'scheduled';
      return rows;
    };
    await held(createOfficeFollowThrough({ ...office.config, readBookings: shop.bookingReader(shop.make()) }));
    assert.equal(reads, 2);
    pair.config.adapter[name] = original;
  }
  shop.site.release.permission = 'withdrawn';
  await held();
  shop.site.release.permission = 'current';
  office.adjust({ action: 'missed', source: 'customer_crm', appointmentRef: saved.appointmentId });
  await held();
  assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('an early missed-visit flag cannot mature into a verified no-show with the passage of time', async t => {
  const shop = await location(t, 'first-company', 'reviewed_free_test', 'estimate');
  const { office, pair, flow } = shop;
  const result = await flow.select(pair.selection(await flow.offer(pair.request)));
  shop.link(result);
  pair.editAppointment({ status: 'missed' });
  pair.editJob({ status: 'missed' });
  office.adjust({ action: 'missed', source: 'customer_crm', appointmentRef: result.appointmentId });
  assert.deepEqual((await shop.readBookings()).bookings, []);
  shop.advance(result.endMs - pair.clock.now + 1);
  const readBookings = shop.bookingReader(shop.make(await shop.site.verify()));
  assert.equal((await readBookings()).bookings[0].reversal, 'missed');
  const view = await createOfficeFollowThrough({ ...office.config, readBookings }).snapshot();
  assert.equal(summarizeOffice(view).missedAppointments, 0);
  assert.equal(view.unresolved[0].bookingStatus, 'prior_link');
});

test('historical visit references need the original CRM save and cannot override a conflicting read', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'service');
  const { pair, flow, office } = shop;
  shop.link(await flow.select(pair.selection(await flow.offer(pair.request))));
  const [history] = office.changes;
  for (const patch of [{ source: 'office' }, { callId: 'second' }, { operationKey: 'other' },
    { appointmentRef: 'another-visit' }, { sourceRevision: 'other' }]) {
    office.changes[0] = { ...history, ...patch };
    await assert.rejects(shop.view.snapshot(), /Office evidence/);
  }
  office.changes[0] = history;
  const restored = await shop.view.snapshot();
  assert.equal(summarizeOffice(restored).verifiedAiBookings, 1);
  office.adjust({ action: 'appointment_link', source: history.source, callId: history.callId,
    operationKey: history.operationKey, sourceRevision: history.sourceRevision, appointmentRef: history.appointmentRef });
  await assert.rejects(shop.view.snapshot(), /Office evidence/);
  assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
});

test('an estimate cannot be confirmed under the old contact after a late correction for either origin', async t => {
  for (const origin of ['direct_paid', 'reviewed_free_test']) {
    for (const stage of ['readPaid', 'readCall']) {
      const shop = await location(t, 'fixture-shop', origin, 'estimate');
      const { pair } = shop;
      const read = pair.config.adapter[stage];
      pair.config.adapter[stage] = key => {
        if (pair.job().data.booking && pair.review.revision === 1) {
          pair.review.revision = pair.review.confirmation.revision = 2;
          pair.review.sourceRevision = pair.review.confirmation.sourceRevision = 'revision-two';
          pair.review.contactRef = pair.review.confirmation.contactRef = 'corrected-contact';
          pair.review.intake.callbackNumber = pair.review.confirmation.callbackNumber = '+12025550188';
          pair.publishReview();
        }
        return read(key);
      };
      const flow = shop.make();
      const result = await flow.select(pair.selection(await flow.offer(pair.request)));
      assert.equal(result.outcome, 'reconcile');
      assert.equal(result.reason, 'review_changed');
      assert.equal(result.startMs, null);
      assert.equal(result.appointmentId, null);
      assert.equal(result.calendarOnlyRef, undefined);
      assert.equal(pair.job().data.booking.contactRef, 'contact-one');
      assert.equal((await flow.reconcile(pair.request)).reason, 'original_changed');
      assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 1 });
    }
  }
});

test('an orphaned estimate is a restricted calendar reference after restart, never a booked visit', async t => {
  const open = appointmentDatabase(t);
  const shop = await location(t, 'estimate-shop', 'reviewed_free_test', 'estimate', open);
  const { pair } = shop;
  const reserve = pair.config.adapter.reserve;
  pair.config.adapter.reserve = payload => {
    assert.equal(reserve(payload), true);
    throw new Error('reply lost');
  };
  const flow = shop.make();
  const result = await flow.select(pair.selection(await flow.offer(pair.request)));
  assert.equal(result.reason, 'appointment_uncertain');
  assert.deepEqual(pair.calls, { insertClaim: 1, reserve: 1, saveJob: 0 });
  const id = pair.visit().data.appointmentId;
  pair.close();

  const restarted = await location(t, 'estimate-shop', 'reviewed_free_test', 'estimate', open);
  restarted.link(result);
  const evidence = await restarted.readBookings();
  const [partial] = evidence.bookings;
  assert.equal(partial.calendarOnlyRef, id);
  assert.equal(isInstalledCalendarOnly(partial, restarted.office.source), true);
  assert.equal(isVerifiedBooking(partial), false);
  for (const field of ['appointmentId', 'slotId', 'startMs', 'endMs', 'crmRecordId']) assert.equal(partial[field], null);
  assert.equal(partial.appointmentVerified || partial.crmVerified, false);
  const snapshot = await restarted.view.snapshot();
  assert.equal(snapshot.unresolved.length, 1);
  assert.equal(snapshot.unresolved[0].calendarOnlyRef, id);
  assert.equal(snapshot.unresolved[0].bookingStatus, 'unconfirmed');
  assert.equal(snapshot.unresolved[0].nextStep, 'review');
  assert.equal(snapshot.callbacks.length, 0);
  assert.equal(summarizeOffice(snapshot).verifiedAiBookings, 0);
  assert.equal(summarizeOffice(snapshot).unverifiedSaves, 1);
  assert.equal(restarted.office.changes.length, 0);
  const project = bookings => createOfficeFollowThrough({ ...restarted.office.config,
    readBookings: async () => ({ ...evidence, bookings }) }).snapshot();
  await assert.rejects(project([{ ...partial }]), /Office evidence/);
  await assert.rejects(project([partial, partial]), /Office evidence/);
  const details = restarted.office.source.calls[0].details;
  const originalContact = details.contactRef;
  details.contactRef = 'different-contact';
  await assert.rejects(project([partial]), /Office evidence/);
  details.contactRef = originalContact;
  const other = await location(t, 'other-shop', 'direct_paid', 'estimate');
  assert.equal(isInstalledCalendarOnly(partial, other.office.source), false);
  restarted.site.release.permission = 'withdrawn';
  assert.equal((await restarted.view.snapshot()).unresolved[0].calendarOnlyRef, undefined);
  restarted.site.release.permission = 'current';
  restarted.pair.editAppointment({ status: 'cancelled' });
  assert.equal((await restarted.view.snapshot()).unresolved[0].calendarOnlyRef, undefined);
  assert.deepEqual(restarted.pair.calls, { insertClaim: 0, reserve: 0, saveJob: 0 });
});

test('an unverified CRM save reaches the office once, without a promised time or second create', async t => {
  const shop = await location(t, 'first-company', 'direct_paid', 'service');
  const { pair } = shop;
  const offer = await shop.flow.offer(pair.request);
  pair.config.adapter.saveJob = () => { throw new Error('uncertain'); };
  const result = await shop.make().select(pair.selection(offer));
  assert.equal(result.outcome, 'reconcile');
  assert.equal(result.startMs, null);
  shop.link(result);
  const view = await shop.view.snapshot();
  assert.equal(view.unresolved[0].nextStep, 'review');
  assert.equal(view.unresolved[0].ownerId, shop.setup.ownerId);
  assert.equal(view.unresolved[0].priorAppointmentRef, undefined);
  assert.equal(view.unresolved[0].calendarOnlyRef, pair.visit().data.appointmentId);
  assert.equal(view.unresolved[0].appointmentRef, undefined);
  assert.equal(summarizeOffice(view).priorVisitsToRecheck, 0);
  assert.equal(summarizeOffice(view).unverifiedSaves, 1);
  assert.equal(summarizeOffice(view).verifiedAiBookings, 0);
  assert.equal(pair.calls.reserve, 1);
  pair.editJob({ status: 'changed-by-office' });
  const edited = await shop.view.snapshot();
  assert.equal(edited.unresolved[0].calendarOnlyRef, undefined);
  assert.equal(summarizeOffice(edited).unverifiedSaves, 1);
});
