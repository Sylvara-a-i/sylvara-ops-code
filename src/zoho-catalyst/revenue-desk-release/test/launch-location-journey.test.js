'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLaunchAppointment, createPairingExercise } = require('../lib/launch-appointment');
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
  const readBookings = async () => {
    const current = await flow.reconcile(pair.request);
    return { scope: setup.scope, periodId: office.source.periodId, access: 'approved',
      observedAt: at, validUntil: at + 30000, bookings: current.outcome === 'booked' ? [current] : [] };
  };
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
  return { site, setup, pair, make, flow, view, office, link, readBookings,
    advance(ms) { at += ms; pair.clock.now = at; } };
}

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
  assert.equal(summarizeOffice(view).priorVisitsToRecheck, 0);
  assert.equal(summarizeOffice(view).unverifiedSaves, 1);
  assert.equal(summarizeOffice(view).verifiedAiBookings, 0);
  assert.equal(pair.calls.reserve, 1);
});
