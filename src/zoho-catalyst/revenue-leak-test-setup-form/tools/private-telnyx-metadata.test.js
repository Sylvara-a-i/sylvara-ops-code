"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { createRequire } = require("node:module");
const { EventEmitter } = require("node:events");
const { Writable } = require("node:stream");
const { createTelnyxMetadataReader } = require("./private-telnyx-metadata");
const { tables } = require("../../revenue-desk-call-runtime/config/datastore-schema.json");
const sdk = createRequire(require.resolve("../functions/revenue_leak_test_setup_form/package.json"));
const EVENTS = "RevenueDeskEventReceipts", VERSIONS = "RevenueDeskConfigurationVersions";
const hash = text => createHash("sha256").update(text).digest("hex");
const held = { message: "Inactive table metadata unavailable" };

// The real SDK signs and formats requests. Neither network transport can
// leave this test process. Synthetic responses include unneeded metadata.
function fixture(t, table = VERSIONS) {
  const previous = process.env;
  process.env = { X_ZOHO_CATALYST_ENVIRONMENT: "Development" };
  t.after(() => { process.env = previous; });
  const projectId = "100000000000001", id = table === EVENTS ? "996" : "997";
  const schema = tables.find(item => item.api_name === table);
  const fields = schema.columns.map(c => ({ column_name: c.api_name, table_id: id,
    data_type: c.type.replace("_", " "), max_length: String(c.max_length ?? 19),
    is_mandatory: c.mandatory, is_unique: c.unique, audit_consent: c.audit_consent ?? false,
    column_id: "private-column", category: 2 }));
  for (const column_name of ["ROWID", "CREATEDTIME", "MODIFIEDTIME", "CREATORID"]) {
    fields.push({ column_name, table_id: id, column_id: "private-system" });
  }
  const f = { fields, requests: [], remaining: 5000, status: 200, now: 1700000000000 };
  t.mock.method(require("node:http"), "request", () => assert.fail("Unexpected HTTP"));
  t.mock.method(require("node:https"), "request", (options, respond) => {
    const { method, hostname, path, headers } = options;
    f.requests.push({ method, hostname, path, user: headers["X-CATALYST-USER"],
      environment: headers["X-Catalyst-Environment"], userToken: headers.Authorization === "Zoho-oauthtoken synthetic-user" });
    const request = new Writable({
      write() { assert.fail("Metadata requests have no body"); },
      final(done) {
        done();
        queueMicrotask(async () => {
          if (f.socketError) return request.emit("error", new Error("private transport detail"));
          if (f.block) {
            f.block.entered.resolve();
            await f.block.release.promise;
          }
          f.beforeReply?.();
          const result = Object.assign(new EventEmitter(), { statusCode: f.status, headers: {} });
          respond(result);
          const data = f.status === 200 ? fields : { message: "private provider detail", error_code: "private" };
          result.emit("data", Buffer.from(JSON.stringify({ status: f.status === 200 ? "success" : "failure", data })));
          result.emit("end");
        });
      },
    });
    return request;
  });
  const Namespace = sdk("zcatalyst-sdk-node/lib/catalyst-namespace").default;
  f.app = scope => {
    const client = new Namespace().initialize({ headers: {
      "x-zc-projectid": projectId, "x-zc-project-key": "synthetic-key", "x-zc-environment": "Development",
      adminType: "token", adminToken: "synthetic-admin",
      "x-zc-user-cred-type": "token", "x-zc-user-cred-token": "synthetic-user",
    } }, { scope });
    Object.freeze(client.config);
    return client;
  };
  f.options = { config: { environment: "development", platformTimeoutMs: 500,
    tables: { [schema.runtime_variable]: table } }, pinned: { environment: "development", projectHash: hash(projectId) },
    now: () => f.now };
  f.host = { app: f.app("user"), checkRuntime: () => f.remaining };
  f.access = { tableHash: hash(id), storage: { inventoryHash: hash("inventory"), readerHash: hash("reader"),
    writerHash: hash("writer"), keyHash: hash("owner key") } };
  f.open = (name = table) => createTelnyxMetadataReader(f.options, f.host, f.access, name);
  f.request = () => ({ challenge: randomUUID(), table, projectHash: hash(projectId), inventoryHash: hash("inventory") });
  return f;
}

for (const table of [EVENTS, VERSIONS]) {
  test(`strict-user metadata for ${table} matches the installed SDK GET and the private challenge`, async t => {
    const f = fixture(t, table);
    const baseline = await f.host.app.datastore().table(table).getAllColumns();
    assert.deepEqual(baseline, f.fields);
    const read = f.open();
    const request = f.request();
    const { columns, ...reply } = await read(request);
    assert.deepEqual(reply, { ...request, observedAt: f.now, active: true, metadataOnly: true });
    assert.equal(columns.length, baseline.length);
    assert.equal(JSON.stringify(columns).includes("private"), false);
    assert.equal(columns.find(field => field.data_type === "encrypted text").audit_consent, true);
    assert.ok(columns.some(field => field.is_mandatory && field.is_unique));
    assert.deepEqual((await read(f.request())).columns, columns);
    await assert.rejects(read(request), held);
    const wire = { method: "GET", hostname: "api.catalyst.zoho.com",
      path: "/baas/v1/project/100000000000001/table/" + table + "/column",
      user: "user", environment: "Development", userToken: true };
    assert.deepEqual(f.requests, [wire, wire, wire]);
  });
}

test("metadata refuses admin, implicit scopes, changed project and arbitrary selectors before transport", async t => {
  const f = fixture(t);
  for (const scope of ["admin", undefined]) {
    f.host.app = f.app(scope);
    assert.throws(() => f.open(), held);
  }
  f.host.app = f.app("user");
  assert.throws(() => f.open("RevenueDeskDeployments"), held);
  for (const patch of [{ table: EVENTS }, { projectHash: hash("other") }, { inventoryHash: hash("other") },
    { challenge: "" }, { query: "rows" }]) {
    await assert.rejects(f.open()({ ...f.request(), ...patch }), held);
  }
  const read = f.open();
  f.options.pinned.projectHash = hash("wrong project");
  await assert.rejects(read(f.request()), held);
  assert.equal(f.requests.length, 0);
});

test("metadata holds missing audit consent, table replacement, default values and unexpected columns", async t => {
  const f = fixture(t);
  const original = structuredClone(f.fields);
  for (const change of [
    fields => { fields[3].audit_consent = false; }, fields => { delete fields[3].audit_consent; },
    fields => { fields[0].is_unique = false; }, fields => { fields.at(-1).table_id = "999"; },
    fields => { fields[1].default_value = "private"; }, fields => { fields[2].max_length = "1"; },
    fields => { fields[0] = fields[1]; }, fields => fields.pop(),
  ]) {
    f.fields.splice(0, f.fields.length, ...structuredClone(original));
    change(f.fields);
    await assert.rejects(f.open()(f.request()), held);
  }
});

test("metadata suppresses retries and closes the observer on a denial, socket error or expired grant", async t => {
  const f = fixture(t);
  for (const status of [403, 500]) {
    f.status = status;
    await assert.rejects(f.open()(f.request()), held);
  }
  f.status = 200;
  f.socketError = true;
  await assert.rejects(f.open()(f.request()), held);
  f.socketError = false;
  const read = f.open();
  f.beforeReply = () => { f.remaining = 0; };
  await assert.rejects(read(f.request()), held);
  f.remaining = 5000;
  await assert.rejects(read(f.request()), held);
  assert.equal(f.requests.length, 4);
  assert.ok(f.requests.every(wire => wire.userToken && wire.user === "user"));
});

test("metadata rejects a grant or credential change during the read and a depleted runtime before it", async t => {
  const f = fixture(t);
  f.beforeReply = () => { f.access.storage.readerHash = hash("replacement"); };
  await assert.rejects(f.open()(f.request()), held);
  f.beforeReply = () => { f.host.app = f.app("user"); };
  await assert.rejects(f.open()(f.request()), held);
  f.remaining = 500;
  assert.throws(() => f.open(), held);
  assert.equal(f.requests.length, 2);
});

test("metadata rejects a stale response even if the timer has not run", async t => {
  const f = fixture(t);
  const read = f.open();
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  f.beforeReply = () => { elapsed = f.options.config.platformTimeoutMs; };
  await assert.rejects(read(f.request()), held);
  await assert.rejects(read(f.request()), held);
  assert.equal(f.requests.length, 1);
});

test("metadata times out once and a late successful reply cannot reopen the observer", async t => {
  const f = fixture(t, EVENTS);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const read = f.open();
  f.block = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const pending = read(f.request());
  await f.block.entered.promise;
  await assert.rejects(read(f.request()), held);
  t.mock.timers.tick(f.options.config.platformTimeoutMs);
  await assert.rejects(pending, held);
  f.block.release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(read(f.request()), held);
  assert.equal(f.requests.length, 1);
});
