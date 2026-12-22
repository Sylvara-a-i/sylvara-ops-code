'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLaunchCatchHandoff, createLaunchQaMailEnvelope } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { createLaunchQaOperationStore, createCatalystStore } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { openLaunchStore } = require('./helpers/launch-store.cjs');

const bindingA = Object.freeze({
  companyId: 'synthetic-company-a', agentId: 'synthetic-agent-a',
  configurationVersion: 'synthetic-config-1', destinationId: 'synthetic-office-a',
  environment: 'development', profile: 'launch_v1',
});
const bindingB = Object.freeze({
  ...bindingA, companyId: 'synthetic-company-b', agentId: 'synthetic-agent-b',
  destinationId: 'synthetic-office-b',
});
const companyName = 'Synthetic Fixture Plumbing';
const intake = Object.freeze({ issue: 'Synthetic leaking sink', serviceAddress: '17 Example Fixture Lane',
  callbackNumber: '+12025550107' });
const epoch = Date.UTC(2026, 0, 1);

function input(overrides = {}) {
  return { logicalRequestId: 'request-one', binding: bindingA,
    action: 'capture_and_handoff', intake, ...overrides };
}

function eligible({ operationKey, binding, payloadDigest, intake: facts }) {
  return { status: 'eligible_normal_intake', operationKey, binding, payloadDigest,
    confirmedCallbackNumber: facts.callbackNumber, ruleVersion: 'synthetic-rule-1' };
}

function receipt({ operationKey, binding, payloadDigest }) {
  return { status: 'accepted', operationKey, binding, payloadDigest,
    receiptRef: 'synthetic-receipt-' + operationKey };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-launch-'));
  const dbPath = path.join(dir, 'operations.sqlite');
  const observed = path.join(dir, 'adapter.jsonl');
  fs.writeFileSync(observed, '');
  const open = new Set();
  t.after(() => {
    for (const connection of open) connection.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function connect() {
    const connection = openLaunchStore(dbPath);
    open.add(connection);
    return connection;
  }
  function close(connection) {
    connection.close();
    open.delete(connection);
  }
  // Each invocation and office-queue append is recorded independently of the
  // runtime store. The sink accepts duplicates so a retry would be observable.
  function record(entry) {
    fs.appendFileSync(observed, JSON.stringify(entry) + '\n');
  }
  function entries(kind) {
    return fs.readFileSync(observed, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      .filter((entry) => entry.kind === kind);
  }
  function runtime(connection, { acknowledge = receipt, ...options } = {}) {
    return createLaunchCatchHandoff({
      store: connection.store, table: connection.table, binding: bindingA,
      keySecret: 'synthetic-launch-only-stable-key-for-tests', now: () => epoch,
      resolveEligibility: eligible,
      handoff(request) {
        record({ kind: 'invocation', request });
        record({ kind: 'effect', operationKey: request.operationKey,
          destinationId: request.binding.destinationId, intake: request.intake });
        return acknowledge(request);
      },
      ...options,
    });
  }
  function counts(expectedInvocations, expectedEffects) {
    assert.equal(entries('invocation').length, expectedInvocations, 'adapter invocations');
    assert.equal(entries('effect').length, expectedEffects, 'local office-queue appends');
  }
  return { connect, close, entries, runtime, counts };
}

function assertAccepted(result) {
  assert.equal(result.outcome, 'adapter_accepted');
  assert.equal(result.intakeCaptureConfirmed, true);
  assert.equal(result.handoffAcceptanceConfirmed, true);
  assert.equal(result.handoffStatus, 'sent');
  assert.equal(result.officeAcknowledged, false);
  assert.equal(result.deliveryConfirmed, false);
  assert.equal(result.humanResponseConfirmed, false);
  assert.equal(result.runtimeAuthority, false);
  for (const field of ['booking', 'estimate', 'responseTime', 'callerMessage']) {
    assert.equal(result[field], null, field);
  }
}

function assertHeld(result, outcome) {
  assert.equal(result.outcome, outcome);
  assert.equal(result.handoffAcceptanceConfirmed, false);
  assert.equal(result.deliveryConfirmed, false);
  assert.equal(result.humanResponseConfirmed, false);
}

test('launch build: captures minimal intake and sends only to the bound destination', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  const observer = f.connect();
  let seenAtHandoff;
  const result = await f.runtime(writer, { acknowledge(request) {
    seenAtHandoff = observer.rows();
    return receipt(request);
  } }).process(input());
  assertAccepted(result);
  f.counts(1, 1);
  const [{ request }] = f.entries('invocation');
  const minimalIntake = intake;
  assert.deepEqual(request, { operationKey: result.operationKey, binding: bindingA,
    intake: minimalIntake, payloadDigest: request.payloadDigest });
  assert.match(request.payloadDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(f.entries('effect'), [{ kind: 'effect', operationKey: result.operationKey,
    destinationId: bindingA.destinationId, intake: minimalIntake }]);
  assert.equal(seenAtHandoff.length, 1);
  const [claim] = seenAtHandoff;
  assert.equal(claim.STATUS, 'Sending');
  assert.equal(claim.CLIENT_ID, bindingA.companyId);
  assert.equal(claim.OPERATION_KEY, result.operationKey);
  assert.equal(claim.OPERATION_VERSION, 1);
  assert.equal(claim.PAYLOAD_DIGEST, request.payloadDigest);
  assert.deepEqual(JSON.parse(claim.BINDING_JSON), bindingA);
  assert.deepEqual(JSON.parse(claim.PAYLOAD_JSON), minimalIntake);
  assert.equal(claim.QUALIFICATION_VERSION, eligible(request).ruleVersion);
  const [settled] = observer.rows();
  assert.equal(settled.STATUS, 'Accepted');
  assert.equal(settled.OPERATION_VERSION, 2);
  assert.equal(settled.SEND_TOKEN, null);
  assert.deepEqual(JSON.parse(settled.ACCEPTANCE_JSON), receipt(request));
  assert.equal(settled.PROVIDER_RESULT_REFERENCE, receipt(request).receiptRef);
});

test('launch build: restricts the QA store to one Development handoff table', async () => {
  let sdkCalls = 0;
  function unexpectedSdkCall() { sdkCalls++; throw new Error('Unexpected SDK call'); }
  const app = { datastore: unexpectedSdkCall, zcql: unexpectedSdkCall };
  const config = { environment: 'development', table: 'LaunchQaHandoffs', platformTimeoutMs: 5000 };
  const store = createLaunchQaOperationStore(app, config);
  const foreign = 'SyntheticFreeTestOperations';
  const invalidConfiguration = { code: 'INVALID_RUNTIME_CONFIGURATION' };
  assert.deepEqual(Object.keys(store).sort(), ['insertUnique', 'mutate', 'unique']);
  for (const drift of [{ environment: 'production' }, { table: foreign }, { platformTimeoutMs: 0 }]) {
    assert.throws(() => createLaunchQaOperationStore(app, { ...config, ...drift }), invalidConfiguration);
  }
  assert.throws(() => createCatalystStore(app, { ...config, tables: { OPERATION_TABLE: config.table } }),
    invalidConfiguration);
  const denied = { code: 'INVALID_DATASTORE_QUERY' };
  await assert.rejects(store.unique(foreign, 'OPERATION_KEY', 'test'), denied);
  await assert.rejects(store.insertUnique(foreign, 'OPERATION_KEY', { OPERATION_KEY: 'test' }, []), denied);
  await assert.rejects(store.mutate(foreign, 'OPERATION_KEY', 'test', 'OPERATION_VERSION', () => null), denied);
  assert.equal(sdkCalls, 0);
});

test('launch build: prepares only the enrolled QA envelope under one durable handoff ID', async (t) => {
  const f = fixture(t);
  const keySecret = 'synthetic-launch-only-stable-key-for-tests';
  const mailFrom = 'sender@example.invalid';
  const qaMailbox = 'qa@example.invalid';
  const pin = keyedDigest(keySecret, 'launch-qa-mail-destination/1', ['development', 'launch_v1',
    bindingA.companyId, bindingA.agentId, bindingA.configurationVersion, mailFrom, qaMailbox]);
  const binding = { ...bindingA, destinationId: 'qa_' + pin };
  const config = { binding, keySecret, mailFrom, qaMailbox };
  const prepare = createLaunchQaMailEnvelope(config);
  for (const drift of [{ qaMailbox: 'elsewhere@example.invalid' }, { mailFrom: qaMailbox },
    { qaMailbox: qaMailbox + '\n' }, { qaMailbox: qaMailbox + ',' + mailFrom },
    { binding: { ...binding, configurationVersion: 'another-version' } },
    { cc_email: [qaMailbox] }, { bcc_email: [qaMailbox] }]) {
    assert.throws(() => createLaunchQaMailEnvelope({ ...config, ...drift }));
  }
  let prepared;
  const worker = f.runtime(f.connect(), { binding, acknowledge(request) {
    prepared = prepare(request);
    for (const override of [{ to_email: [mailFrom] }, { cc: [mailFrom] }, { bcc: [mailFrom] },
      { binding: bindingB }, { operationKey: 'wrong' }, { intake: { ...intake, issue: 'changed' } }]) {
      assert.throws(() => prepare({ ...request, ...override }));
    }
    return receipt(request);
  } });
  const accepted = await worker.process(input({ binding }));
  assertAccepted(accepted);
  assert.deepEqual(prepared, { from_email: mailFrom, to_email: [qaMailbox], html_mode: false,
    subject: 'Launch internal QA handoff ' + accepted.operationKey,
    content: 'Issue: ' + intake.issue + '\nService address: ' + intake.serviceAddress
      + '\nConfirmed callback: ' + intake.callbackNumber });
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.to_email));
  assert.deepEqual(await worker.process(input({ binding })), accepted);
  f.counts(1, 1);
});

test('launch build: replays an accepted request after closing and reopening the store', async (t) => {
  const f = fixture(t);
  const first = f.connect();
  const worker = f.runtime(first);
  const accepted = await worker.process(input());
  assertAccepted(accepted);
  const original = first.rows();
  assert.deepEqual(await worker.process(input()), accepted);
  f.close(first);
  const reopened = f.connect();
  assert.deepEqual(await f.runtime(reopened).process(input()), accepted);
  assert.deepEqual(reopened.rows(), original);
  f.counts(1, 1);
});

test('launch build: concurrent requests across connections share a single invocation', async (t) => {
  const f = fixture(t);
  const left = f.connect();
  const right = f.connect();
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  const acknowledge = async (request) => {
    started.resolve();
    await waiting.promise;
    return receipt(request);
  };
  const runs = [left, right].map((connection) => f.runtime(connection, { acknowledge }).process(input()));
  const [loser, inFlight] = await Promise.all([Promise.race(runs), started.promise.then(() => left.rows())]);
  waiting.resolve();
  assertHeld(loser, 'handoff_uncertain');
  assert.equal(inFlight.length, 1);
  assert.equal(inFlight[0].STATUS, 'Sending');
  const settled = await Promise.all(runs);
  const winner = settled.find((result) => result.handoffAcceptanceConfirmed);
  assertAccepted(winner);
  assert.equal(loser.operationKey, winner.operationKey);
  assert.deepEqual(await f.runtime(right).process(input()), winner);
  f.counts(1, 1);
});

test('launch build: changed destination configuration intake or rule conflicts with the original request', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  const other = f.connect();
  const accepted = await f.runtime(writer).process(input());
  assertAccepted(accepted);
  const original = writer.rows();
  for (const [binding, facts, resolver] of [
    [{ ...bindingA, destinationId: 'office-other' }, intake, eligible],
    [{ ...bindingA, configurationVersion: 'config-other' }, intake, eligible],
    [{ ...bindingA, agentId: 'agent-other' }, intake, eligible],
    [bindingA, { ...intake, issue: 'Synthetic second leak' }, eligible],
    [bindingA, { ...intake, callbackNumber: '+12025550108' }, eligible],
    [bindingA, intake, (request) => ({ ...eligible(request), ruleVersion: 'new-rule' })],
  ]) {
    const result = await f.runtime(other, { binding, resolveEligibility: resolver })
      .process(input({ binding, intake: facts }));
    assertHeld(result, 'identity_conflict');
    assert.equal(result.operationKey, accepted.operationKey);
  }
  assert.deepEqual(other.rows(), original);
  f.counts(1, 1);
});

test('launch build: companies and distinct logical requests have independent operations', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const requests = [
    input(),
    input({ binding: bindingB, intake: { ...intake, serviceAddress: '19 Example Fixture Lane' } }),
    input({ logicalRequestId: 'request-two', intake: { ...intake, callbackNumber: '+12025550109' } }),
  ];
  const keys = new Set();
  for (const request of requests) {
    const worker = f.runtime(connection, { binding: request.binding });
    const accepted = await worker.process(request);
    assertAccepted(accepted);
    keys.add(accepted.operationKey);
    const row = connection.rows().find((candidate) => candidate.OPERATION_KEY === accepted.operationKey);
    assert.equal(row.CLIENT_ID, request.binding.companyId);
    assert.deepEqual(JSON.parse(row.BINDING_JSON), request.binding);
    assert.deepEqual(JSON.parse(row.PAYLOAD_JSON), request.intake);
    assert.deepEqual(f.entries('effect').at(-1), { kind: 'effect', operationKey: accepted.operationKey,
      destinationId: request.binding.destinationId, intake: request.intake });
    assert.deepEqual(await worker.process(request), accepted);
  }
  assert.equal(keys.size, 3);
  assert.equal(connection.rows().length, 3);
  f.counts(3, 3);
});

test('Launch holds property entry details before storage, eligibility or delivery', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  let resolutions = 0;
  const worker = f.runtime(connection, { resolveEligibility(request) { resolutions++; return eligible(request); } });
  for (const change of [{ issue: 'Alarm code supplied' }, { serviceAddress: 'Example Road. Lockbox PIN supplied' }]) {
    assertHeld(await worker.process(input({ intake: { ...intake, ...change } })), 'input_hold');
  }
  assert.equal(resolutions, 0);
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
});

test('launch build: missing or wrong bindings and caller overrides hold before capture', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  let resolutions = 0;
  const worker = f.runtime(connection, { resolveEligibility(request) { resolutions++; return eligible(request); } });
  for (const field of Object.keys(bindingA)) {
    const incomplete = { ...bindingA };
    delete incomplete[field];
    assertHeld(await worker.process(input({ binding: incomplete })), 'input_hold');
    assert.throws(() => f.runtime(connection, { binding: incomplete }));
    const alternative = { ...bindingA, [field]: 'synthetic-other' };
    const invalid = field === 'profile' || field === 'environment';
    assertHeld(await worker.process(input({ binding: alternative })), invalid ? 'input_hold' : 'binding_hold');
    if (invalid) assert.throws(() => f.runtime(connection, { binding: alternative }));
  }
  for (const override of [{ binding: null }, { destinationId: bindingB.destinationId },
    { eligibility: 'eligible_normal_intake' }, { intake: { ...intake, destinationId: bindingB.destinationId } }]) {
    assertHeld(await worker.process(input(override)), 'input_hold');
  }
  // Addressing belongs to private server configuration at every input boundary.
  for (const field of ['to', 'cc', 'bcc', 'to_email', 'cc_email', 'bcc_email', 'recipient']) {
    const injected = { [field]: 'other@example.invalid' };
    for (const override of [injected, { binding: { ...bindingA, ...injected } },
      { intake: { ...intake, ...injected } }]) {
      assertHeld(await worker.process(input(override)), 'input_hold');
    }
  }
  assert.equal(resolutions, 0);
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
});

test('launch build: unresolved or mismatched eligibility holds before capture', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const resolvers = [
    undefined, () => null, () => { throw new Error('synthetic unresolved rules'); },
    (r) => ({ ...eligible(r), status: 'hold' }),
    (r) => ({ ...eligible(r), operationKey: 'other-request' }),
    (r) => ({ ...eligible(r), binding: bindingB }),
    (r) => ({ ...eligible(r), payloadDigest: 'other-intake' }),
    (r) => ({ ...eligible(r), ruleVersion: 'x'.repeat(97) }),
    (r) => ({ ...eligible(r), destinationId: bindingB.destinationId }),
  ];
  for (const resolveEligibility of resolvers) {
    const result = await f.runtime(connection, { resolveEligibility }).process(input());
    assertHeld(result, 'eligibility_hold');
    assert.equal(result.intakeCaptureConfirmed, false);
  }
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
});

test('launch build: unsupported actions and arbitrary intake instructions hold before capture', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  let resolutions = 0;
  const worker = f.runtime(connection, { resolveEligibility(r) { resolutions++; return eligible(r); } });
  for (const action of ['booking', 'estimate', 'transfer', 'payment', 'schedule']) {
    assertHeld(await worker.process(input({ action })), 'unsupported_action_hold');
  }
  for (const invalid of [
    { ...intake, instructions: 'synthetic-instruction' }, { ...intake, callerMessage: 'synthetic-message' },
    { ...intake, issue: '  ' }, { ...intake, serviceAddress: '  ' }, { ...intake, callbackNumber: 'invalid' },
    { localityRef: 'area-only' }, { serviceRef: 'service-only' },
  ]) assertHeld(await worker.process(input({ intake: invalid })), 'input_hold');
  assert.equal(resolutions, 0);
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
});

test('launch build: lost acknowledgment after an effect stays ambiguous across restart', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  const result = await f.runtime(writer, { acknowledge() { throw new Error('synthetic lost reply'); } }).process(input());
  assertHeld(result, 'handoff_uncertain');
  assert.equal(result.intakeCaptureConfirmed, true);
  f.counts(1, 1);
  f.close(writer);
  const reopened = f.connect();
  const [row] = reopened.rows();
  assert.equal(row.STATUS, 'Ambiguous');
  assert.equal(row.ACCEPTANCE_JSON, null);
  assert.equal(row.PROVIDER_RESULT_REFERENCE, null);
  assert.deepEqual(await f.runtime(reopened).process(input()), result);
  f.counts(1, 1);
});

for (const phase of ['final review', 'handoff']) {
  test('launch build: a late ' + phase + ' response cannot resume a timed out claim', async (t) => {
    const f = fixture(t);
    const writer = f.connect();
    const reviewing = phase === 'final review';
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    function wait(request) {
      entered.resolve(request);
      return reply.promise;
    }
    // Advance only after entering the intended stage. A short wall clock
    // could otherwise expire during the original storage readback.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = f.runtime(writer, {
      resolveEligibility: r => reviewing && writer.rows().length ? wait(r) : eligible(r),
      acknowledge: reviewing ? receipt : wait,
    });
    const pending = worker.process(input());
    const original = await Promise.race([entered.promise, pending.then(() => null)]);
    assert.ok(original, phase);
    t.mock.timers.tick(5000);
    const timedOut = await pending;
    assertHeld(timedOut, 'handoff_uncertain');
    const before = writer.rows();
    assert.equal(before[0].STATUS, 'Ambiguous');
    reply.resolve(reviewing ? eligible(original) : receipt(original));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writer.rows(), before);
    f.close(writer);
    assert.deepEqual(await f.runtime(f.connect()).process(input()), timedOut);
    const attempts = reviewing ? 0 : 1;
    f.counts(attempts, attempts);
  });
}

test('launch build: malformed or mismatched receipts stay ambiguous', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const receipts = [
    () => null,
    (r) => ({ ...receipt(r), status: 'delivered' }),
    (r) => ({ ...receipt(r), operationKey: 'other-request' }),
    (r) => ({ ...receipt(r), payloadDigest: 'other-intake' }),
    (r) => ({ ...receipt(r), binding: { ...bindingA, destinationId: bindingB.destinationId } }),
    (r) => ({ ...receipt(r), binding: { ...bindingA, companyId: bindingB.companyId } }),
    (r) => ({ ...receipt(r), receiptRef: '' }),
    (r) => ({ ...receipt(r), booking: 'unsupported' }),
  ];
  for (const [index, acknowledge] of receipts.entries()) {
    const request = input({ logicalRequestId: 'receipt-' + index });
    const worker = f.runtime(connection, { acknowledge });
    const held = await worker.process(request);
    assertHeld(held, 'handoff_uncertain');
    const row = connection.rows().find((candidate) => candidate.OPERATION_KEY === held.operationKey);
    assert.equal(row.STATUS, 'Ambiguous');
    assert.equal(row.ACCEPTANCE_JSON, null);
    assert.deepEqual(await worker.process(request), held);
    f.counts(index + 1, index + 1);
  }
});

test('only the winning claim can invoke after an unchanged office decision', async (t) => {
  for (const drift of [
    () => null,
    decision => ({ ...decision, binding: bindingB }),
    decision => ({ ...decision, confirmedCallbackNumber: '+12025550108' }),
    decision => ({ ...decision, payloadDigest: 'a'.repeat(64) }),
    decision => ({ ...decision, ruleVersion: 'replacement-rule' }),
    () => { throw new Error('Review unavailable'); },
  ]) {
    const f = fixture(t);
    const writer = f.connect();
    const observer = f.connect();
    const decisions = [];
    const result = await f.runtime(writer, { resolveEligibility(request) {
      const decision = eligible(request);
      const [saved] = observer.rows();
      decisions.push(saved?.STATUS ?? 'before');
      return saved ? drift(decision) : decision;
    } }).process(input());
    assertHeld(result, 'handoff_uncertain');
    assert.deepEqual(decisions, ['before', 'Sending']);
    assert.equal(result.intakeCaptureConfirmed, true);
    assert.equal(observer.rows()[0].STATUS, 'Ambiguous');
    f.close(writer);
    assert.deepEqual(await f.runtime(f.connect()).process(input()), result);
    f.counts(0, 0);
  }
});

test('an unavailable urgent destination discovered after capture stays unresolved', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  const result = await f.runtime(writer, { resolveEligibility(request) {
    if (!writer.rows().length) return eligible(request);
    return { ...eligible(request), status: 'urgent_destination_unavailable' };
  } }).process(input());
  assertHeld(result, 'urgent_unresolved');
  assert.equal(result.intakeCaptureConfirmed, true);
  assert.equal(writer.rows()[0].STATUS, 'Ambiguous');
  assertHeld(await f.runtime(f.connect()).process(input()), 'handoff_uncertain');
  f.counts(0, 0);
});

test('a delayed eligibility read cannot extend the claim or start a late handoff', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  let instant = epoch;
  const result = await f.runtime(writer, { now: () => instant, resolveEligibility(request) {
    if (writer.rows().length) instant += 5000;
    return eligible(request);
  } }).process(input());
  assertHeld(result, 'handoff_uncertain');
  assert.equal(writer.rows()[0].STATUS, 'Ambiguous');
  f.counts(0, 0);
});

test('launch build: an expired claim cannot start a handoff', async (t) => {
  for (const expiresAt of ['readback', 'invocation']) {
    const f = fixture(t);
    const writer = f.connect();
    let instant = epoch;
    let readbackComplete = false;
    writer.faults.afterRead = () => {
      readbackComplete = true;
      if (expiresAt === 'readback') instant = epoch + 500;
    };
    function now() {
      if (readbackComplete && expiresAt === 'invocation') {
        // The first clock sample after readback still has time to send.
        // Advance to the deadline before the adapter's queued call can start.
        readbackComplete = false;
        queueMicrotask(() => { instant = epoch + 500; });
      }
      return instant;
    }
    const result = await f.runtime(writer, { now, timeoutMs: 500 }).process(input());
    assertHeld(result, 'handoff_uncertain');
    assert.equal(writer.rows()[0].STATUS, 'Ambiguous');
    f.close(writer);
    assert.deepEqual(await f.runtime(f.connect(), { now: () => instant }).process(input()), result);
    f.counts(0, 0);
  }
});

test('launch build: uncertain claim readback holds across restart without invocation', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  writer.faults.afterRead = () => { throw new Error('synthetic claim readback interrupted'); };
  const first = await f.runtime(writer).process(input());
  assertHeld(first, 'storage_hold');
  assert.equal(first.intakeCaptureConfirmed, false);
  f.close(writer);
  const reopened = f.connect();
  const original = reopened.rows();
  assert.equal(original.length, 1);
  assert.equal(original[0].STATUS, 'Sending');
  // Simulate a restarted worker after the recorded claim has expired.
  const later = await f.runtime(reopened, { now: () => epoch + 60_000 }).process(input());
  assertHeld(later, 'handoff_uncertain');
  assert.equal(later.operationKey, first.operationKey);
  assert.deepEqual(reopened.rows(), original);
  f.counts(0, 0);
});

test('launch build: lost insert acknowledgment with exact ownership permits one invocation', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  let committed = false;
  writer.faults.afterInsert = () => { committed = true; throw new Error('synthetic insert reply lost'); };
  const accepted = await f.runtime(writer).process(input());
  assert.equal(committed, true);
  assertAccepted(accepted);
  f.close(writer);
  assert.deepEqual(await f.runtime(f.connect()).process(input()), accepted);
  f.counts(1, 1);
});

test('launch build: lost settlement acknowledgment or readback holds until accepted state is reread', async (t) => {
  for (const fault of ['update-reply', 'readback']) {
    const f = fixture(t);
    const writer = f.connect();
    let committed = false;
    writer.faults.afterUpdate = () => {
      committed = true;
      if (fault === 'update-reply') throw new Error('synthetic update reply lost');
    };
    writer.faults.beforeRead = () => {
      if (committed && fault === 'readback') throw new Error('synthetic settlement read unavailable');
    };
    const held = await f.runtime(writer).process(input());
    assert.equal(committed, true);
    assertHeld(held, 'storage_hold');
    assert.equal(held.intakeCaptureConfirmed, true);
    f.close(writer);
    const reopened = f.connect();
    const [row] = reopened.rows();
    assert.equal(row.STATUS, 'Accepted');
    assert.deepEqual(JSON.parse(row.ACCEPTANCE_JSON), receipt(f.entries('invocation')[0].request));
    const recovered = await f.runtime(reopened).process(input());
    assertAccepted(recovered);
    assert.equal(recovered.operationKey, held.operationKey);
    f.counts(1, 1);
  }
});

test('launch build: malformed durable claim or acceptance evidence cannot authorize an effect or success', async (t) => {
  for (const patch of [
    { OPERATION_VERSION: 2 }, { STATUS: 'Accepted' }, { ACCEPTANCE_JSON: '{}' },
    { PROVIDER_RESULT_REFERENCE: 'stale-receipt' }, { CLAIM_EXPIRES_AT: new Date(epoch + 3000).toISOString() },
  ]) {
    const f = fixture(t);
    const connection = f.connect();
    connection.faults.beforeInsert = (row) => Object.assign(row, patch);
    const result = await f.runtime(connection).process(input());
    assert.equal(result.handoffAcceptanceConfirmed, false);
    assert.equal(connection.rows().length, 1);
    for (const [key, value] of Object.entries(patch)) assert.equal(connection.rows()[0][key], value);
    f.counts(0, 0);
  }
  // A driver can return a malformed value which a STRICT integer column
  // would normalize or reject. Corrupt only the projection after a real insert.
  for (const version of [true, '01', [1]]) {
    const f = fixture(t);
    const connection = f.connect();
    const store = { ...connection.store, async insertUnique(...args) {
      const readback = await connection.store.insertUnique(...args);
      return { ...readback, row: { ...readback.row, OPERATION_VERSION: version } };
    } };
    const held = await f.runtime(connection, { store }).process(input());
    assertHeld(held, 'storage_hold');
    assert.equal(connection.rows()[0].STATUS, 'Sending');
    f.close(connection);
    assertHeld(await f.runtime(f.connect()).process(input()), 'handoff_uncertain');
    f.counts(0, 0);
  }
  for (const patch of [
    { ACCEPTANCE_JSON: '{}' }, { CLAIM_EXPIRES_AT: new Date(epoch + 4000).toISOString() },
  ]) {
    const f = fixture(t);
    const writer = f.connect();
    const other = f.connect();
    async function acknowledge(request) {
      const [row] = other.rows();
      other.corruptRow(row.ROWID, 1, patch);
      return receipt(request);
    }
    const held = await f.runtime(writer, { acknowledge }).process(input());
    assertHeld(held, 'handoff_uncertain');
    const [changed] = other.rows();
    assert.equal(changed.STATUS, 'Sending');
    assert.equal(changed.OPERATION_VERSION, 1);
    for (const [key, value] of Object.entries(patch)) assert.equal(changed[key], value);
    assertHeld(await f.runtime(other).process(input()), 'handoff_uncertain');
    f.counts(1, 1);
  }
  for (const patch of [
    { OPERATION_VERSION: 3 },
    { UPDATED_AT: new Date(epoch - 1).toISOString() },
    { UPDATED_AT: new Date(epoch + 1).toISOString() },
  ]) {
    const f = fixture(t);
    const writer = f.connect();
    const original = await f.runtime(writer).process(input());
    assertAccepted(original);
    writer.corruptRow(writer.rows()[0].ROWID, 2, patch);
    f.close(writer);
    const replay = await f.runtime(f.connect()).process(input());
    assert.equal(replay.handoffAcceptanceConfirmed, false);
    assert.equal(replay.operationKey, original.operationKey);
    f.counts(1, 1);
  }
});

test('launch build: reads the current greeting for each call and preserves disclosure when named', async (t) => {
  const f = fixture(t);
  let config = { binding: bindingA, companyName };
  const worker = f.runtime(f.connect(), { readGreetingConfig(binding) {
    assert.deepEqual(binding, bindingA);
    return config;
  } });
  const unnamed = 'Thank you for calling Synthetic Fixture Plumbing. I’m the team’s virtual assistant. How can I help you today?';
  for (const value of [{}, { assistantName: '' }, { assistantName: ' \t ' }, { assistantName: null }]) {
    config = { binding: bindingA, companyName, ...value };
    assert.equal(await worker.startCall(), unnamed);
  }
  config.assistantName = '  Rowan  ';
  assert.equal(await worker.startCall(), 'Thank you for calling Synthetic Fixture Plumbing. I’m Rowan, the team’s virtual assistant. How can I help you today?');
  config.assistantName = '';
  assert.equal(await worker.startCall(), unnamed);
  for (config of [null, { binding: bindingB, companyName }, { binding: bindingA, companyName: ' ' },
    { binding: bindingA, companyName, assistantName: 1 }]) {
    await assert.rejects(worker.startCall());
  }
  f.counts(0, 0);
});

test('launch build: requires complete final intake and independent callback confirmation before sending', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const worker = f.runtime(connection);
  for (const field of Object.keys(intake)) {
    const partial = { ...intake };
    delete partial[field];
    assertHeld(await worker.process(input({ intake: partial })), 'input_hold');
  }
  for (const confirmedCallbackNumber of [undefined, null, true, '+12025550108']) {
    const unverified = f.runtime(connection, { resolveEligibility(r) {
      return { ...eligible(r), confirmedCallbackNumber };
    } });
    assertHeld(await unverified.process(input()), 'eligibility_hold');
  }
  assertHeld(await worker.process(input({ intake: { ...intake, confirmedCallbackNumber: intake.callbackNumber } })), 'input_hold');
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
  // Model a correction: the eligibility source still holds the previously
  // confirmed number until the caller confirms the corrected one.
  let confirmedCallbackNumber = intake.callbackNumber;
  const corrected = { ...intake, callbackNumber: '+12025550108' };
  const finalIntake = f.runtime(connection, { resolveEligibility(r) {
    return { ...eligible(r), confirmedCallbackNumber };
  } });
  assertHeld(await finalIntake.process(input({ intake: corrected })), 'eligibility_hold');
  f.counts(0, 0);
  confirmedCallbackNumber = corrected.callbackNumber;
  assertAccepted(await finalIntake.process(input({ intake: { ...corrected, issue: '  ' + intake.issue + ' ' } })));
  assert.deepEqual(f.entries('effect')[0].intake, corrected);
  f.counts(1, 1);
});

test('launch build: only an exact office acknowledgment advances a sent handoff without resending', async (t) => {
  const f = fixture(t);
  const writer = f.connect();
  assertAccepted(await f.runtime(writer).process(input()));
  const { request } = f.entries('invocation')[0];
  const office = { ...receipt(request), status: 'office_acknowledged' };
  f.close(writer);
  const connection = f.connect();
  let response;
  const worker = f.runtime(connection, { readOfficeAcknowledgment(query) {
    assert.deepEqual(query, { binding: bindingA, operationKey: request.operationKey,
      payloadDigest: request.payloadDigest, receiptRef: office.receiptRef });
    return response;
  } });
  for (response of [null, receipt(request), { ...office, status: 'inbox_received' },
    { ...office, binding: bindingB },
    { ...office, operationKey: 'wrong' }, { ...office, receiptRef: 'wrong' },
    { ...office, payloadDigest: 'wrong' }]) {
    assertAccepted(await worker.process(input()));
  }
  response = office;
  const acknowledged = await worker.process(input());
  assert.equal(acknowledged.handoffStatus, 'acknowledged');
  assert.equal(acknowledged.officeAcknowledged, true);
  assert.equal(acknowledged.deliveryConfirmed, true);
  assert.equal(acknowledged.humanResponseConfirmed, false);
  for (const key of ['booking', 'estimate', 'responseTime', 'callerMessage']) assert.equal(acknowledged[key], null);
  f.counts(1, 1);
});

test('launch build: a stale office receipt cannot confirm an appointment update', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const update = input({ intake: { ...intake, issue: 'Request to change an existing appointment' } });
  let at = epoch;
  let paused = false;
  let delay = 5000;
  let lookups = 0;
  const worker = f.runtime(connection, {
    now: () => at,
    resolveEligibility: request => paused ? null : eligible(request),
    readOfficeAcknowledgment(query) {
      lookups++;
      // An exact response may settle before the event loop runs its timer.
      if (delay > 0) paused = true;
      at += delay;
      return { ...query, status: 'office_acknowledged' };
    },
  });
  assertAccepted(await worker.process(update));
  const sent = connection.rows();
  assert.equal(sent[0].STATUS, 'Accepted');
  assertHeld(await worker.read(update), 'eligibility_hold');
  assert.equal(lookups, 1);
  paused = false;
  delay = -1;
  assertAccepted(await worker.read(update));
  delay = 0;
  const current = await worker.read(update);
  assert.equal(current.handoffStatus, 'acknowledged');
  assert.equal(current.humanResponseConfirmed, false);
  assert.equal(current.booking, null);
  assert.deepEqual(connection.rows(), sent);
  f.counts(1, 1);
});

test('launch build: unavailable urgent escalation ends unresolved without a second destination', async (t) => {
  const f = fixture(t);
  const connection = f.connect();
  const worker = f.runtime(connection, { resolveEligibility(r) {
    return { ...eligible(r), status: 'urgent_destination_unavailable' };
  } });
  const unresolved = await worker.process(input());
  assertHeld(unresolved, 'urgent_unresolved');
  assert.equal(unresolved.handoffStatus, 'unconfirmed');
  for (const key of ['booking', 'estimate', 'responseTime', 'callerMessage']) assert.equal(unresolved[key], null);
  assert.deepEqual(connection.rows(), []);
  f.counts(0, 0);
});
