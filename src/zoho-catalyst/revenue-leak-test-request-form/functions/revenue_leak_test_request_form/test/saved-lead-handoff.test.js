"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { fixture } = require("./saved-lead-fixture");
const { createSavedForm1Handoff } = require("../../../private/saved-lead-handoff");
const { createSessionStore } = require("../lib/session-store");
const { handleRequest } = require("../lib/handler");
const { hashToken } = require("../lib/security");

const held = { message: "Saved Form 1 handoff unavailable" };
const counts = f => [f.puts, f.inserts, f.rows.length];
const other = "e".repeat(64);

function exchange(f, accessUrl) {
  const journeyToken = new URLSearchParams(new URL(accessUrl).hash.slice(1)).get("journeyToken");
  const find = async () => structuredClone(f.rows);
  const adapter = { findRowsByJourneyId: find, findRowsByPrefillHandleHash: find, findRowsByPrefillId: find,
    findRowsByRowId: find, findRowsByTokenHash: async (_, key) => key === f.rows[0].TOKEN_HASH ? find() : [],
    insertRow: assert.fail,
    updateRow(table, value, expected) {
      assert.equal(table, f.config.sessionTableName);
      assert.ok(Object.keys(expected).every(key => f.rows[0][key] === expected[key]));
      Object.assign(f.rows[0], value);
    } };
  const sessionStore = createSessionStore(adapter, f.config, { now: f.options.now });
  return handleRequest({ method: "POST", url: f.config.exchangePath, headers: { "content-type": "application/json" },
    rawBody: Buffer.from(JSON.stringify({ journeyToken })) }, { sessionStore, config: f.config, randomBytes, randomUUID });
}

test("a saved Lead issues one actual exchangeable link and cold recovery never rotates it", async () => {
  const f = fixture();
  const result = await f.issue();
  assert.equal(result.status, "issued");
  const token = result.accessUrl.split("#journeyToken=")[1];
  assert.ok(hashToken(token, f.config.tokenPepper) === f.rows[0].TOKEN_HASH);
  assert.ok(!JSON.stringify([f.rows, f.reservations]).includes(token));
  assert.ok((await f.verify()).accessUrl === result.accessUrl);
  await assert.rejects(f.issue(), held);
  f.recover();
  const before = structuredClone(f.rows);
  const resumed = await f.issue();
  assert.equal(resumed.status, "resumed");
  assert.ok(resumed.accessUrl === result.accessUrl && (await f.verify()).accessUrl === result.accessUrl);
  assert.deepEqual(f.rows, before);
  const exchanged = await exchange(f, resumed.accessUrl);
  assert.equal(exchanged.status, 200);
  assert.equal(f.rows[0].STATUS, "handle_issued");
  assert.ok(!exchanged.body.formUrl.includes(token));
  await assert.rejects(exchange(f, resumed.accessUrl), { publicCode: "session_not_found" });
  await assert.rejects(f.issue(), held);
  await assert.rejects(f.verify(), held);
  assert.deepEqual(counts(f), [1, 1, 1]);
});

test("two independently opened workers sharing the original approval dispatch once", async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.issue(), f.issue()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(counts(f), [1, 1, 1]);
  assert.equal(f.reservations.length, 3);
});

test("a lost CRM reply permits only a separately reconciled first session, with no CRM writer", async () => {
  const f = fixture();
  f.afterWrite = () => { throw new Error("private provider diagnostic"); };
  await assert.rejects(f.issue(), held);
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [1, 0, 0]);
  f.recover();
  await assert.rejects(f.issue(), held);
  f.options.permit.mode = "finish";
  await assert.rejects(f.issue(), held);
  f.approve();
  const results = await Promise.allSettled([f.issue(), f.issue()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await f.verify()).status, "issued");
  assert.deepEqual(counts(f), [1, 1, 1]);
});

test("an impossible session budget blocks before the first CRM write", async () => {
  const f = fixture();
  f.options.environment.PLATFORM_OPERATION_TIMEOUT_MS = "12000";
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [0, 0, 0]);
  assert.equal(f.reservations.length, 0);
});

test("a slow final CRM read leaves the dispatch slot free for a new approved action", async () => {
  const f = fixture();
  let reads = 0;
  f.onRead = (_, observer) => {
    if (!observer && ++reads === 2) f.at = f.context.deadline - f.config.outboundTimeoutMs - f.config.platformOperationTimeoutMs;
  };
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [0, 0, 0]);
  assert.equal(f.reservations.length, 0);
  f.onRead = undefined;
  f.approve();
  await f.issue();
  assert.deepEqual(counts(f), [1, 1, 1]);
});

test("a preflight that runs out of time leaves the first insert available to reviewed recovery", async () => {
  const f = fixture();
  f.onQuery = () => {
    if (f.puts && !f.inserts) f.at = f.context.deadline - f.config.platformOperationTimeoutMs;
  };
  await assert.rejects(f.issue(), held);
  assert.equal(f.reservations.length, 1);
  assert.deepEqual(counts(f), [1, 0, 0]);
  f.onQuery = undefined;
  f.recover();
  f.options.permit.mode = "finish";
  f.approve();
  await f.issue();
  assert.deepEqual(counts(f), [1, 1, 1]);
});

test("a new finish permission cannot switch the business after a lost CRM reply", async () => {
  const f = fixture();
  f.afterWrite = () => { throw new Error("reply lost"); };
  await assert.rejects(f.issue(), held);
  f.recover();
  f.options.permit.mode = "finish";
  f.options.permit.launch.saved.fields.Company = f.record.Company = "Another plumbing company";
  f.approve();
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [1, 0, 0]);
});

test("lost insert responses use readback and a missing uncertain insert is never replayed", async () => {
  for (const committed of [true, false]) {
    const f = fixture();
    f.afterInsert = () => {
      if (!committed) f.rows.length = 0;
      throw new Error("connection lost");
    };
    if (committed) assert.equal((await f.issue()).status, "issued");
    else await assert.rejects(f.issue(), held);
    f.recover();
    f.options.permit.mode = "finish";
    f.approve();
    await assert.rejects(f.issue(), held);
    assert.deepEqual(counts(f), [1, 1, Number(committed)]);
  }
});

test("withdrawal during a slow ownership read prevents the next CRM or session write", async () => {
  for (const slot of [0, 1]) {
    const f = fixture();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const attempts = f.options.attempts;
    f.options.attempts = Object.freeze({ ...attempts, async receipt(key) {
      const original = await attempts.receipt(key);
      if (original && key === f.reservations[slot]?.key) {
        started.resolve();
        await release.promise;
      }
      return original;
    } });
    const pending = f.issue();
    await started.promise;
    f.grants = [];
    release.resolve();
    await assert.rejects(pending, held);
    assert.deepEqual(counts(f), [slot, 0, 0]);
    assert.equal(f.reservations.length, slot + 1);
  }
});

test("the dispatch check leaves the full CRM and session budgets after a slow claim", async () => {
  for (const remaining of [1, 0, -1]) {
    const f = fixture();
    const budget = f.config.outboundTimeoutMs + f.config.platformOperationTimeoutMs;
    f.onReserve = () => {
      if (f.reservations.length === 1) f.at = f.context.deadline - budget - remaining;
    };
    if (remaining > 0) {
      await f.issue();
      assert.deepEqual(counts(f), [1, 1, 1]);
    } else {
      await assert.rejects(f.issue(), held);
      assert.deepEqual(counts(f), [0, 0, 0]);
      assert.equal(f.reservations.length, 1);
    }
  }
});

test("an insert reservation cannot outlive the remaining session write budget", async () => {
  const f = fixture();
  f.onReserve = () => {
    if (f.reservations.length === 2) f.at = f.context.deadline - f.config.platformOperationTimeoutMs;
  };
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [1, 0, 0]);
  assert.equal(f.reservations.length, 2);
});

test("interrupted approvals never dispatch later writes", async () => {
  for (const phase of ["before", "late", "reserve", "write", "insert"]) {
    const f = fixture();
    if (phase === "before") f.controller.abort();
    if (phase === "late") f.onGrant = () => { f.at = f.context.deadline - f.config.outboundTimeoutMs; };
    if (phase === "reserve") f.onReserve = () => f.controller.abort();
    if (phase === "write") f.afterWrite = () => { f.at = f.context.deadline; };
    if (phase === "insert") f.afterInsert = () => f.controller.abort();
    await assert.rejects(f.issue(), held);
    assert.deepEqual(counts(f), phase === "insert" ? [1, 1, 1] : phase === "write" ? [1, 0, 0] : [0, 0, 0]);
  }
});

test("approval drift, a changed Lead or a competing session holds the original action", async () => {
  for (const change of [
    f => { f.grants = []; },
    f => { f.grants.push(f.grants[0]); },
    f => { f.grants[0].permission.revision = other; },
    f => { f.grants[0].claim.content = other; },
    f => { f.onRead = (row, observer) => { if (observer) row.Normal_Business_Hours = null; }; },
    f => { f.onReserve = () => { f.grants = []; }; },
    f => { f.context.permission.launch.saved.target.leadId = "2020202020"; },
    f => { f.record.Converted__s = true; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.issue(), held);
    assert.deepEqual(counts(f), [0, 0, 0]);
  }
  const f = fixture();
  f.afterWrite = () => f.rows.push({ INTAKE_SUBMISSION_ID: f.record.Intake_Submission_ID });
  await assert.rejects(f.issue(), held);
  assert.deepEqual(counts(f), [1, 0, 1]);
});

test("after issue a changed release, session, approved attempt or Lead blocks disclosure without renewal", async () => {
  for (const mutate of [
    f => { f.rows[0].ROWID = "22"; },
    f => {
      for (const field of ["ISSUED_AT", "CREATED_AT", "UPDATED_AT", "EXPIRES_AT"]) {
        f.rows[0][field] = new Date(Date.parse(f.rows[0][field]) + 1000).toISOString();
      }
    },
    f => { f.rows[0].SESSION_VERSION++; },
    f => { f.rows[0].STATUS = "revoked"; },
    f => { f.rows[0].CRM_LEAD_ID = "2020202020"; },
    f => { f.rows[0].PREFILL_ID = randomUUID(); },
    f => { f.rows[0].SOURCE_REVISION = "f".repeat(40); },
    f => { f.rows[0].ISSUED_AT = f.rows[0].EXPIRES_AT; },
    f => { f.onQuery = ({ readOnly, rows }) => { if (readOnly && rows[0]) rows[0].ROWID = "22"; }; },
    f => { f.reservations[0].content = other; },
    f => { f.reservations[1].owner = randomUUID(); },
    f => { f.reservations.pop(); },
    f => { f.reservations[2].content = other; },
    f => { f.options.issuanceKey = other; },
    f => { f.record.Modified_Time = "2026-03-10T00:00:01+00:00"; },
    f => { f.record.Company = "Different Pipes"; },
    f => { f.at = Date.parse(f.rows[0].EXPIRES_AT) - 50000; },
  ]) {
    const f = fixture();
    await f.issue();
    f.recover();
    mutate(f);
    if (f.at >= f.context.deadline) {
      f.options.permit.launch.issuedAt = f.at;
      f.options.permit.launch.expiresAt = f.at + 1200000;
      f.approve();
    }
    await assert.rejects(f.issue(), held);
    await assert.rejects(f.verify(), held);
    assert.deepEqual(counts(f), [1, 1, 1]);
  }
});

test("disabled, cross-project, changed revision or shared credentials cannot open a handoff", () => {
  assert.equal(createSavedForm1Handoff(), undefined);
  for (const change of [
    o => { o.app.config.environment = "Production"; },
    o => { o.auditor.config.projectId = "11111"; },
    o => { o.app.credential = o.auditor.credential; },
    o => { o.auditor.credential.strictScope = false; },
    o => { o.independent.readAuthorizationProvider = o.crm.writeAuthorizationProvider; },
    o => { o.independent.readAuthorizationProvider = o.crm.readAuthorizationProvider; },
    o => { o.issuanceKey = o.environment.TOKEN_PEPPER; },
    o => { o.permit.launch.form1.destinationDigest = other; },
    o => { o.permit.sourceRevision = "f".repeat(40); },
    o => { o.permit.launch.saved.target.orgHash = other; },
    o => { o.artifactRevision = undefined; },
  ]) {
    const f = fixture();
    change(f.options);
    assert.throws(f.open);
    assert.deepEqual(counts(f), [0, 0, 0]);
  }
});
