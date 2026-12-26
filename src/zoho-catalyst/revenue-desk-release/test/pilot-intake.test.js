'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { reviewPilotSetupDraft, verifyPilotIntake } = require('../lib/pilot-intake');
const { walkthrough } = require('../../revenue-desk-call-runtime/sales-demo/coverage-walkthrough');
const { customTestWeek, reviewPilotSchedule } = require('../lib/pilot-plan');
const { rehearsal } = require('./helpers/pilot-activation');
const { draftInputs } = require('./helpers/pilot-intake');
const { proposal, ref, answering, start } = require('./helpers/pilot-coverage');
const { coverage_policy: policy } = require('../../../../docs/product/free-revenue-leak-test-release-contract.json').release_acceptance;

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

function example(input = proposal(), reviseChoice) {
  const { plan, record: { signed, verified, intake }, start, context: { expectedIssue } } =
    rehearsal(input, undefined, reviseChoice);
  return { plan, signed, verified, start, intake, expectedIssue,
    check: (value = intake, at = start) => verifyPilotIntake(plan, value, signed, verified, at, expectedIssue) };
}

function rejectChanges(f, changes) {
  for (const change of changes) {
    const copy = structuredClone(f.intake);
    change(copy);
    assert.equal(f.check(copy), false, String(change));
  }
}

// Check the labels the operator actually sees. Only the separate, confirmed
// setup and signed submission below can establish a matching choice.
const discussion = walkthrough();
function compareDiscussion(mode, choice) {
  const windows = [...discussion.matchAll(/name="trial-window" value="(\w+)"[^>]*><span>([^<]+)<\/span>/g)];
  assert.deepEqual(windows.map(match => match[1]).sort(), Object.keys(policy.choices).sort());
  assert.equal(windows.find(match => match[1] === mode)[2], choice.schedule);
  assert.ok(discussion.includes('name="trial-priority" value="' + choice.priority + '"'));
  assert.ok(discussion.includes('<span>' + choice.fallback + '</span>'));
  for (const label of [choice.owner.role, choice.backup.role, choice.due]) {
    assert.ok(discussion.includes('<option>' + label + '</option>'));
  }
  for (const step of [choice.staff, choice.onCall].filter(Boolean)) {
    assert.ok(discussion.includes('<option value="' + step.trigger + '">'));
    if (step.ring) assert.ok(discussion.includes('<option>' + step.ring + '</option>'));
  }
}

for (const [mode, priorities] of Object.entries(policy.choices)) for (const priority of priorities) {
  test('unsigned review needs no signature, submission or grant for ' + mode + ' / ' + priority, () => {
    const input = proposal(mode);
    input.answering = answering(mode, priority, 'either', 'busy');
    const plan = reviewPilotSchedule(input);
    const { entry, context } = draftInputs(plan, start);
    const draft = reviewPilotSetupDraft(plan, entry, context);
    assert.deepEqual(Object.keys(draft).sort(), ['draftRef', 'fields', 'liveAuthority', 'operatorSummary', 'status']);
    assert.equal(draft.status, 'unsigned_draft');
    assert.equal(draft.liveAuthority, false);
    const { confirmation, restrictions } = draft.fields;
    assert.deepEqual(restrictions, { handling: 'callback_only', elapsedHours: 168, connectedCalls: 25,
      booking: false, dispatch: false, outboundTexts: false, billing: false, automaticConversion: false });
    assert.deepEqual(confirmation.choice, entry.choice);
    assert.deepEqual(confirmation.window, entry.window);
    assert.equal(confirmation.routeRef, plan.routeRef);
    assert.ok([draft, draft.fields, restrictions, confirmation, confirmation.window, confirmation.choice.owner,
      draft.operatorSummary].every(Object.isFrozen));
    assert.doesNotMatch(JSON.stringify(draft.operatorSummary), /[a-f0-9]{64}|"id"|shop-A|location-A/);
    assert.equal(verifyPilotIntake(plan, draft, null, null, start), false);
    entry.choice = Object.fromEntries(Object.entries(entry.choice).reverse());
    assert.equal(reviewPilotSetupDraft(plan, entry, context).draftRef, draft.draftRef);
    entry.window.until--;
    assert.notEqual(reviewPilotSetupDraft(plan, entry, context).draftRef, draft.draftRef);
    entry.choice.owner.role = 'Owner';
    assert.equal(confirmation.choice.owner.role, 'Dispatcher');
    assert.equal(confirmation.window.until, entry.window.until + 1);
  });

  test('only the agreed schedule and priority match ' + mode + ' / ' + priority, () => {
    const input = proposal(mode);
    input.answering = answering(mode, priority, 'either', 'busy');
    const f = example(input);
    compareDiscussion(mode, f.intake.confirmation.choice);
    const before = structuredClone(f.intake);
    assert.equal(f.check(), true);
    assert.deepEqual(f.intake, before);
    for (const change of [
      c => { c.schedule = 'Other'; },
      c => { c.priority = priority === 'first' ? 'team_first' : 'sylvara_first'; },
      c => { c.warning = c.warning ? null : 'accepted'; },
    ]) {
      const copy = structuredClone(f.intake);
      change(copy.confirmation.choice);
      change(copy.submission.choice);
      assert.equal(f.check(copy), false);
    }
  });
}

test('hold pre-issue review on reused Forms identities, incomplete choices or misplaced authority', () => {
  const plan = reviewPilotSchedule(proposal('AlwaysOn'));
  const { entry, context } = draftInputs(plan, start);
  assert.equal(reviewPilotSetupDraft(structuredClone(plan), entry, context), null);
  for (const change of [
    x => { x.context.form.formRef = x.context.form.legacyFormRef; },
    x => { x.context.form.formRevision = x.context.form.legacyFormRevision; },
    x => { delete x.context.form.formRevision; }, x => { x.context.reportRef = x.context.noticeRef; },
    x => { x.entry.choice.warning = null; }, x => { delete x.entry.choice.backup.id; },
    x => { x.entry.window.from = x.entry.window.until; }, x => { x.entry.source = 'tablet_suggestion'; },
    x => { x.context.confirmedAt = x.entry.window.until; }, x => { x.entry.signed = true; },
    x => { x.entry.restrictions = { booking: true }; },
  ]) {
    const copy = structuredClone({ entry, context });
    change(copy);
    assert.equal(reviewPilotSetupDraft(plan, copy.entry, copy.context), null, String(change));
  }
});

test('the immutable single-use issue, creation and signature must share the exact original scope', () => {
  const f = example();
  rejectChanges(f, [
    i => { delete i.issuance; }, i => { i.issuance.source = 'draft'; }, i => { i.issuance.status = 'issued'; },
    i => { i.issuance.submissions = 0; }, i => { i.issuance.submissions = 2; }, i => { i.issuance.complete = false; },
    i => { i.issuance.entryRef = ref(95); }, i => { i.issuance.draftRef = ref(95); },
    i => { i.issuance.issuanceRef = ref(95); }, i => { i.creation.issuanceRef = ref(95); },
    i => { i.creation.draftRef = ref(95); }, i => { i.creation.formRef = ref(95); },
    i => { i.creation.formRevision = ref(95); }, i => { i.issuance.issuedAt++; }, i => { i.issuance.expiresAt++; },
    i => { i.issuance.fields.schema = 'form_2'; }, i => { i.issuance.fields.formRevision = ref(95); },
    i => { i.issuance.fields.formRef = ref(95); }, i => { i.issuance.fields.scope.companyId = 'other'; },
    i => { i.issuance.fields.confirmation = { ...i.confirmation }; },
    i => { i.issuance.fields.confirmation.choice.owner = i.submission.choice.owner; },
    i => { i.issuance.fields.confirmation.window.until--; }, i => { i.issuance.fields.confirmation.choice.staff.ring = '25 seconds'; },
    i => { i.issuance.fields.restrictions.billing = true; }, i => { i.issuance.fields.restrictions.connectedCalls++; },
    i => { i.issuance.fields.restrictions.elapsedHours++; }, i => { i.issuance.fields.restrictions.booking = true; },
    i => { i.issuance.fields.reportRef = ref(95); }, i => { i.issuance.fields.noticeRef = ref(95); },
    i => { i.issuance.fields.signerRef = ref(95); }, i => { i.issuance.fields.permissionRef = ref(95); },
    i => { i.confirmation.choice.owner.role = i.submission.choice.owner.role =
      i.issuance.fields.confirmation.choice.owner.role = 'Owner'; },
  ]);
  for (const [field, at] of [['issuedAt', f.intake.confirmation.confirmedAt - 1],
    ['issuedAt', f.signed.signedAt + 1], ['expiresAt', f.signed.signedAt]]) {
    const copy = structuredClone(f.intake);
    copy.issuance[field] = at;
    assert.equal(verifyPilotIntake(f.plan, copy, f.signed, f.verified, f.start, { ...f.expectedIssue, [field]: at }), false);
  }
});

test('suggestions, old receipts and signatures added later cannot authorize a test', () => {
  const f = example();
  assert.equal(verifyPilotIntake(structuredClone(f.plan), f.intake, f.signed, f.verified, f.start, f.expectedIssue), false);
  assert.equal(verifyPilotIntake(f.plan, f.intake, f.signed, f.verified, undefined, f.expectedIssue), false);
  assert.equal(verifyPilotIntake(f.plan, f.intake, f.signed, f.verified, f.start), false);
  rejectChanges(f, [
    i => { i.confirmation.source = 'tablet_suggestion'; }, i => { i.confirmation.confirmedAt = f.start; },
    i => { i.confirmation.setupRevision = ref(99); }, i => { i.confirmation.operatorRef = ref(99); },
    i => { i.submission.source = 'form_2'; }, i => { i.submission.decision = 'contact_consent'; },
    i => { i.submission.choice = i.confirmation.choice; }, i => { i.submission.artifact.noticeRef = ref(99); },
    i => { i.submission.artifact.reportRef = ref(99); }, i => { i.submission.artifact.signedAt++; },
    i => { delete i.creation; }, i => { i.creation.createdAt--; }, i => { i.creation.signatureAtCreation = false; },
    i => { i.creation.entryRef = ref(99); }, i => { i.creation.signatureRef = ref(99); },
    i => { i.creation.signerRef = ref(99); }, i => { i.creation.signedRef = ref(99); },
    i => { i.submission.unverified = true; },
  ]);
  f.verified.status = 'pending';
  assert.equal(f.check(), false);
});

test('a shallow copy or computed field is not an independent observation', () => {
  const f = example();
  let read = false;
  rejectChanges(f, [
    i => { i.submission.choice = { ...i.confirmation.choice }; },
    i => { i.submission.artifact = { ...f.verified.artifact }; },
    i => { i.submission.entryRef = i.creation.entryRef = f.plan.journeyRef; },
    i => { Object.defineProperty(i.permission, 'signerRef', { get() { read = true; return i.creation.signerRef; } }); },
  ]);
  assert.equal(read, false);
});

test('permission must cover this signer, shop, journey, operator, approved route and actual start', () => {
  const f = example();
  rejectChanges(f, [
    i => { i.permission.scope.locationId = 'other'; }, i => { i.permission.scope.companyId = 'other'; },
    i => { i.permission.signerRef = ref(99); }, i => { i.permission.permissionRef = ref(99); },
    i => { i.permission.status = 'revoked'; }, i => { i.permission.action = 'contact'; },
    i => { i.permission.dealRef = ref(99); }, i => { i.permission.journeyRef = ref(99); },
    i => { i.permission.routeRef = ref(99); }, i => { i.permission.validFrom = f.start - 1; },
    i => { i.permission.observedAt = f.start + 1; }, i => { i.permission.validUntil = f.start; },
    i => { i.permission.observedAt = f.signed.signedAt; },
  ]);
});

test('the approved shop date and half-open start bounds are independent of the signature', () => {
  const f = example();
  const { from, until } = f.intake.confirmation.window;
  assert.equal(f.check(f.intake, from), true);
  assert.equal(f.check(f.intake, from - 1), false);
  const refreshed = structuredClone(f.intake);
  refreshed.issuance.observedAt = refreshed.permission.observedAt = until - 1;
  assert.equal(f.check(refreshed, until - 1), true);
  assert.equal(f.check(refreshed, until), false);
  rejectChanges(f, [
    i => { i.submission.window.until++; },
    i => { i.confirmation.window.date = i.submission.window.date = '2027-01-10'; },
    i => { i.confirmation.window.from = i.submission.window.from = from - 1; },
    i => { i.confirmation.window.until = i.submission.window.until = until + 86400000; },
  ]);
});

test('same role needs two distinct people and every follow-up and overflow choice must match', () => {
  const input = proposal();
  input.answering = answering(input.coverageMode, 'unanswered', 'no_answer', 'busy');
  const f = example(input, choice => { choice.backup.role = 'Dispatcher'; });
  assert.equal(f.check(), true);
  rejectChanges(f, [i => { i.submission.choice.backup.role = 'Owner'; }]);
  for (const change of [
    c => { c.owner.role = 'Unverified'; }, c => { c.backup.id = c.owner.id; }, c => { c.notify = false; },
    c => { c.due = 'Next opening'; }, c => { c.fallback = 'Voicemail'; }, c => { c.staff.trigger = 'either'; },
    c => { c.staff.ring = '25 seconds'; }, c => { c.onCall.ring = '20 seconds'; }, c => { c.onCall = null; },
  ]) {
    const copy = structuredClone(f.intake);
    change(copy.confirmation.choice);
    change(copy.submission.choice);
    assert.equal(f.check(copy), false, String(change));
  }
});

test('overnight starts, dated exceptions, alternatives and exact line references survive independent review', () => {
  const input = proposal('CustomHours');
  input.customHours.weeklyHours = customTestWeek(['Sunday', 'Monday'], '22:00', '01:00');
  Object.assign(input.followUp, { inboxRef: null, fallback: 'voicemail', humanRef: null });
  const f = example(input, choice => { choice.custom = { days: ['Sun', 'Mon'], from: '22:00', until: '01:00' }; });
  assert.equal(f.check(), true);
  rejectChanges(f, [
    i => { i.confirmation.choice.custom.days.pop(); i.submission.choice.custom.days.pop(); },
    i => { i.submission.setup.businessHours.hoursExceptions[0].date = '2027-01-02'; },
    i => { i.submission.setup.customHours.hoursExceptions = []; },
    i => { i.submission.setup.customHours.weeklyHours.Monday = 'Closed'; },
    i => { i.submission.setup.followUp.voicemailRef = ref(99); }, i => { i.submission.setup.numberRef = ref(99); },
    i => { i.submission.setup.mainRef = ref(99); }, i => { i.submission.setup.answering.restoreRef = ref(99); },
    i => { i.submission.setup.setupRevision = ref(99); }, i => { i.submission.setup.scope.profile = 'launch_v1'; },
  ]);
});
