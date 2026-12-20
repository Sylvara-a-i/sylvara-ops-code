"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Writable } = require("node:stream");
const { environment, REVISION, SYNTHETIC_CATALYST_PROJECT_ID: projectId } = require("./helpers");
const { createCatalystDataStoreAdapter } = require("../lib/catalyst-datastore-adapter");
const { loadConfig } = require("../lib/config");
const { savedJourneyId } = require("../lib/crm-client");
const { createSavedSessionInsert } = require("../../../private/saved-session-insert");
const { createSessionStore } = require("../lib/session-store");

// Use the installed SDK and the real store. Replace both HTTP transports
// before loading the SDK. No accounts, credential files or network calls.
function fixture(t) {
  const original = process.env;
  process.env = { X_ZOHO_CATALYST_ENVIRONMENT: "Development" };
  t.after(() => { process.env = original; });
  const f = { posts: [], rows: [], reply: "success", approved: true };
  t.mock.method(require("node:http"), "request", () => assert.fail("Unexpected HTTP request"));
  t.mock.method(require("node:https"), "request", (options, respond) => {
    const chunks = [];
    const wire = { method: options.method, host: options.hostname, path: options.path,
      environment: options.headers["X-Catalyst-Environment"],
      admin: options.headers.Authorization === "Zoho-oauthtoken synthetic-admin",
      type: options.headers["Content-Type"], length: options.headers["Content-Length"] };
    const query = wire.path === `/baas/v1/project/${projectId}/query`;
    if (!query) {
      f.posts.push(wire);
      f.onPost?.();
    }
    const request = new Writable({
      write(chunk, _, done) { chunks.push(chunk); done(); },
      final(done) {
        wire.body = Buffer.concat(chunks).toString();
        done();
        // A denied first pull makes the SDK end its open request with zero bytes.
        if (!wire.body && !query) return;
        queueMicrotask(() => {
          if (query) {
            const sql = JSON.parse(wire.body).query;
            const [, column, value] = /^SELECT \* FROM RevenueLeakTestRequestFormSessions WHERE (TOKEN_HASH|INTAKE_SUBMISSION_ID) = '([^']+)'$/.exec(sql);
            const data = f.rows.filter(row => row[column] === value)
              .map(row => ({ RevenueLeakTestRequestFormSessions: row }));
            const result = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
            respond(result);
            result.emit("data", Buffer.from(JSON.stringify({ status: "success", data })));
            result.emit("end");
            return;
          }
          const rows = JSON.parse(wire.body);
          if (f.reply !== "before") f.rows.push({ ...rows[0], ROWID: "100" });
          if (f.reply !== "success") {
            request.emit("error", new Error("Synthetic lost socket"));
            return;
          }
          const response = Object.assign(new EventEmitter(), { statusCode: 201, headers: {} });
          respond(response);
          response.emit("data", Buffer.from(JSON.stringify({ status: "success", data: f.rows })));
          response.emit("end");
        });
      },
    });
    return request;
  });
  const Namespace = require("zcatalyst-sdk-node/lib/catalyst-namespace").default;
  f.app = (scope = "admin", id = projectId) => {
    const app = new Namespace().initialize({ headers: {
      "x-zc-projectid": id, "x-zc-project-key": "synthetic-key", "x-zc-environment": "Development",
      adminType: "token", adminToken: "synthetic-admin",
      "x-zc-user-cred-type": "token", "x-zc-user-cred-token": "synthetic-user",
    } }, { scope });
    Object.freeze(app.config);
    return app;
  };
  f.config = loadConfig(environment({ PLATFORM_OPERATION_TIMEOUT_MS: "1000" }), REVISION);
  const app = f.app();
  const recordId = "1234567890";
  const journeyId = savedJourneyId({ orgHash: f.config.crmOrganizationHash, module: "Leads", leadId: recordId });
  const binding = { tokenHash: "d".repeat(64), crmModule: "Leads", recordId, journeyId };
  f.insert = createSavedSessionInsert(app, f.config, async () => f.approved, async () => f.approved);
  const store = createSessionStore({
    ...createCatalystDataStoreAdapter(app, f.config),
    insertRow(table, row) {
      f.table = table;
      f.row = structuredClone(row);
      return f.insert(table, row);
    },
    findRowsByJourneyId: async (_, key) => f.rows.filter(row => row.INTAKE_SUBMISSION_ID === key),
    findRowsByTokenHash: async (_, key) => f.rows.filter(row => row.TOKEN_HASH === key),
    updateRow() { assert.fail("A saved session must never rotate"); },
  }, f.config, { now: () => Date.UTC(2026, 2, 10) });
  f.issue = () => store.insertInitial(binding, async () => true);
  f.inspect = () => store.readInitial(binding);
  return f;
}

test("the private worker reconciles a lost SDK reply and reopens the same link without a second POST", async t => {
  const sdk = fixture(t);
  const { fixture: prepare } = require("./saved-lead-fixture");
  const { createSavedForm1Handoff } = require("../../../private/saved-lead-handoff");
  const f = prepare();
  const open = () => createSavedForm1Handoff({ ...f.options, app: sdk.app(), auditor: sdk.app() });
  sdk.reply = "after";
  const issued = await f.issue(open());
  assert.equal(issued.status, "issued");
  assert.deepEqual(await f.verify(open()), issued);
  f.recover();
  const resumed = await f.issue(open());
  assert.equal(resumed.status, "resumed");
  assert.equal(resumed.accessUrl, issued.accessUrl);
  assert.deepEqual(await f.verify(open()), resumed);
  assert.deepEqual([f.puts, sdk.posts.length, sdk.rows.length], [1, 1, 1]);
});

for (const [reason, withdraw] of [
  ["Stop", f => f.controller.abort()],
  ["withdrawn permit", f => { f.grants = []; }],
  ["insufficient session budget", f => { f.at = f.context.deadline - f.config.platformOperationTimeoutMs; }],
  ["changed Journey owner", f => { f.reservations[0].content = "0".repeat(64); }],
  ["changed insert owner", f => { f.reservations[1].content = "0".repeat(64); }],
]) {
  test(`the SDK sends no session body after login on ${reason}`, async t => {
    const sdk = fixture(t);
    const f = require("./saved-lead-fixture").fixture();
    const { createSavedForm1Handoff } = require("../../../private/saved-lead-handoff");
    const open = () => createSavedForm1Handoff({ ...f.options, app: sdk.app(), auditor: sdk.app() });
    sdk.onPost = () => withdraw(f);
    await assert.rejects(f.issue(open()), /Saved Form 1 handoff unavailable/);
    // Even without a session, the existing insertion claim forbids a new POST.
    f.recover();
    f.options.permit.mode = "finish";
    f.approve();
    await assert.rejects(f.issue(open()), /Saved Form 1 handoff unavailable/);
    assert.deepEqual(sdk.posts.map(wire => wire.body), [""]);
    assert.deepEqual([f.puts, f.reservations.length, sdk.rows.length], [1, 2, 0]);
  });
}

for (const delayed of ["SDK authentication", "authority read"]) {
  test(`a stalled ${delayed} closes the request without a late body or retry`, async t => {
    const f = fixture(t);
    f.approved = false;
    await assert.rejects(f.issue());
    const app = f.app();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    async function wait() {
      entered.resolve();
      await release.promise;
    }
    if (delayed === "SDK authentication") {
      const original = app.credential.getToken.bind(app.credential);
      t.mock.method(app.credential, "getToken", async () => { await wait(); return original(); });
    }
    let reservations = 0, reads = 0;
    const insert = createSavedSessionInsert(app, f.config, async () => ++reservations === 1, async () => {
      reads++;
      if (delayed === "authority read") await wait();
      return true;
    });
    const pending = insert(f.table, f.row);
    await entered.promise;
    t.mock.timers.tick(f.config.platformOperationTimeoutMs);
    await assert.rejects(pending, /Initial session insert unconfirmed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.posts.map(wire => wire.body), delayed === "authority read" ? [""] : []);
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(insert(f.table, f.row));
    assert.deepEqual(f.posts.map(wire => wire.body), [""]);
    assert.deepEqual([reservations, reads, f.rows.length], [1, Number(delayed === "authority read"), 0]);
  });
}

test("one strict Development POST inserts the original session and never rotates it", async t => {
  const f = fixture(t);
  const issued = await f.issue();
  assert.deepEqual(await f.inspect(), issued);
  await assert.rejects(f.issue());
  await assert.rejects(f.insert(f.table, f.row));
  assert.equal(f.posts.length, 1);
  const [{ body, ...wire }] = f.posts;
  assert.deepEqual(wire, { method: "POST", host: "api.catalyst.zoho.com",
    path: `/baas/v1/project/${projectId}/table/RevenueLeakTestRequestFormSessions/row`,
    environment: "Development", admin: true, type: "application/json", length: String(Buffer.byteLength(body)) });
  assert.deepEqual(JSON.parse(body), [f.row]);
});

for (const reply of ["before", "after"]) {
  test(`SDK socket loss ${reply} commit resolves by readback without retry`, async t => {
    const f = fixture(t);
    f.reply = reply;
    if (reply === "before") {
      await assert.rejects(f.issue(), { ambiguous: true });
      assert.equal(f.rows.length, 0);
    } else {
      assert.equal((await f.issue()).rowId, "100");
      assert.equal(f.rows.length, 1);
    }
    await assert.rejects(f.insert(f.table, f.row));
    assert.equal(f.posts.length, 1);
  });
}

test("the private writer rejects changed authority, scope, table and non-initial rows before POST", async t => {
  const f = fixture(t);
  f.approved = false;
  await assert.rejects(f.issue());
  const insert = (app = f.app()) => createSavedSessionInsert(app, f.config, async () => true, async () => true);
  assert.throws(() => insert(f.app("user")));
  assert.throws(() => insert(f.app("admin", "100000000000002")));
  await assert.rejects(insert()("DifferentTable", f.row));
  for (const patch of [{ STATUS: "consumed" }, { SESSION_VERSION: 2 }, { EXTRA: null }, { PREFILL_COUNT: 1 },
    { CRM_LEAD_ID: "9999999999" }, { SOURCE_ENVIRONMENT: "production" }, { SUBMISSION_STARTED_AT: f.row.ISSUED_AT }]) {
    await assert.rejects(insert()(f.table, { ...f.row, ...patch }));
  }
  const approval = Promise.withResolvers();
  const active = createSavedSessionInsert(f.app(), f.config, () => approval.promise, async () => true);
  const pending = active(f.table, f.row);
  await assert.rejects(active(f.table, f.row));
  process.env.ZC_SECURE = "override";
  approval.resolve(true);
  await assert.rejects(pending);
  assert.equal(f.posts.length, 0);
});

test("a late approval after timeout cannot restart the spent session insert", async t => {
  const f = fixture(t);
  f.approved = false;
  await assert.rejects(f.issue());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const approved = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const insert = createSavedSessionInsert(f.app(), f.config, () => {
    entered.resolve();
    return approved.promise;
  }, async () => true);
  const pending = insert(f.table, f.row);
  await entered.promise;
  t.mock.timers.tick(f.config.platformOperationTimeoutMs);
  await assert.rejects(pending, /Initial session insert unconfirmed/);
  approved.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(insert(f.table, f.row));
  assert.equal(f.posts.length, 0);
});
