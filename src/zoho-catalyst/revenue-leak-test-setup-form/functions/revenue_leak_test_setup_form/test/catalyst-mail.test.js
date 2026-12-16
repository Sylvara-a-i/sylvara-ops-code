"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const {
  createCatalystMailAdapter,
  otpMessage,
  otpAcceptanceReference,
} = require("../lib/catalyst-mail");
const { proofDestinationDigest, proofOtpDigest } = require("../lib/security");

function config(overrides = {}) {
  return {
    deploymentEnvironment: "development",
    proofMode: "stub",
    form2MailFrom: "verified@example.invalid",
    form2MailTimeoutMs: 250,
    form2ProofTemplateVersion: "email-otp-v1",
    proofHmacSecret: "V".repeat(43),
    form2ProofAllowedRecipientDigests: [],
    ...overrides,
  };
}

function payload() {
  return {
    destination: "authorized@example.invalid",
    otp: "12345678",
    proofKey: "1".repeat(64),
    expiresAt: "2026-08-14T18:10:00.000Z",
  };
}

test("stub mode records provider evidence without accessing Catalyst Mail", async () => {
  let accesses = 0;
  const adapter = createCatalystMailAdapter({ email() { accesses += 1; } }, config());
  const result = await adapter.sendOtp(payload());
  assert.equal(result.outcome, "stubbed");
  assert.match(result.providerResultReference, /^stub_[a-f0-9]{64}$/);
  assert.equal(accesses, 0);
});

// Exercise a decimal wire ID too large to round-trip through a JS Number.
const project = String(BigInt(Number.MAX_SAFE_INTEGER) * 1000n + 123n);
const started = Date.parse("2026-08-14T18:05:00.000Z");
const digest = email => proofDestinationDigest(email, config().proofHmacSecret);
const credentials = () => ({ headers: { Authorization: "Zoho-oauthtoken " + "a".repeat(32) }, parameters: {} });

function claimed(destination = payload().destination) {
  const { proofKey, otp } = payload();
  return {
    ...payload(), destination, destinationDigest: digest(destination),
    otpGeneration: 1, sendDeadlineMs: started + 10000,
    otpDigest: proofOtpDigest({ selectedProofKey: proofKey, generation: 1, otp }, config().proofHmacSecret),
  };
}

function harness({ mutate, reply, status = 200, type = "application/json", complete = true,
  authorize = credentials, now = () => started, settings = {}, fault } = {}) {
  const calls = [];
  const links = [];
  const options = config({
    proofMode: "send_development", form2MailOrgId: "123456",
    form2MailConnectionLinkName: "SetupMail",
    expectedCatalystProjectIdSha256: crypto.createHash("sha256").update(project).digest("hex"),
    form2ProofAllowedRecipientDigests: [digest(payload().destination)], ...settings,
  });
  const app = {
    config: { projectId: project, environment: "Development" },
    connections: () => ({ getConnectionCredentials(link) {
      links.push(link);
      return authorize(app);
    } }),
  };
  function requestImpl(request, callback) {
    const req = new EventEmitter();
    req.end = body => {
      const boundary = request.headers["Content-Type"].split("boundary=")[1];
      const parts = String(body).split("--" + boundary);
      const fields = Object.fromEntries(parts.slice(1, -1).map(part => {
        const [, key, value] = /^\r\nContent-Disposition: form-data; name="(\w+)"\r\n\r\n(.*)\r\n$/.exec(part);
        return [key, value];
      }));
      calls.push({ request, body, fields, parts });
      if (fault) return fault(req);
      const data = { ...fields, to_email: [fields.to_email], html_mode: fields.html_mode === "true",
        isAsync: false, project_details: { id: project } };
      mutate?.(data);
      const raw = JSON.stringify({ status: "success", data });
      const res = Readable.from([Buffer.from(reply ? reply(raw) : raw)]);
      Object.assign(res, { statusCode: status, headers: { "content-type": type }, complete });
      callback(res);
    };
    return req;
  }
  const adapter = createCatalystMailAdapter(app, options, { requestImpl, now });
  return { ...adapter, calls, links, options, app };
}

test("one synchronous POST binds the Development organization, exact project and HTML challenge", async () => {
  const h = harness({ status: 201, reply: raw => raw.replace('"' + project + '"', project) });
  const input = claimed();
  const result = await h.sendOtp(input);
  assert.deepEqual(result, { outcome: "accepted", providerResultReference: otpAcceptanceReference(h.options, input) });
  assert.match(result.providerResultReference, /^mail_[a-f0-9]{64}$/);
  assert.deepEqual(h.links, ["SetupMail"]);
  assert.equal(h.calls.length, 1);
  const [{ request, body, fields, parts }] = h.calls;
  assert.equal(request.hostname, "api.catalyst.zoho.com");
  assert.equal(request.path, "/baas/v1/project/" + project + "/email/send");
  assert.equal(request.method, "POST");
  assert.equal(request.agent, false);
  assert.equal(request.headers.Connection, "close");
  assert.equal(request.headers.Authorization, credentials().headers.Authorization);
  assert.equal(request.headers.Environment, "Development");
  assert.equal(request.headers["CATALYST-ORG"], h.options.form2MailOrgId);
  assert.equal(request.headers["Content-Length"], body.length);
  assert.equal(parts.length, 7);
  assert.deepEqual(fields, { from_email: h.options.form2MailFrom, to_email: input.destination,
    subject: "Your Sylvara setup verification code", content: otpMessage(input), html_mode: "true" });
  for (const change of [{ otpGeneration: 2 }, { otpDigest: "0".repeat(64) },
    { destinationDigest: "2".repeat(64) }, { expiresAt: "2026-08-14T18:10:01.000Z" }]) {
    assert.notEqual(otpAcceptanceReference(h.options, { ...input, ...change }), result.providerResultReference);
  }
});

test("split allowlist permits each matching address separately and never adds recipients", async () => {
  const additional = "alternate+otp@example.invalid";
  const h = harness({ settings: { form2ProofAllowedRecipientDigests: [digest(payload().destination), digest(additional)] } });
  for (const destination of [payload().destination, additional]) {
    assert.equal((await h.sendOtp(claimed(destination))).outcome, "accepted");
  }
  await assert.rejects(h.sendOtp(claimed("unapproved@example.invalid")), /not approved/);
  assert.deepEqual(h.calls.map(call => call.fields.to_email), [payload().destination, additional]);
  assert.equal(h.links.length, 2);
});

test("recipient lists, stale proof inputs and an invalid clock never reach credentials", async () => {
  const h = harness();
  for (const change of [{ destination: "a,b@example.invalid" }, { destination: "a;b@example.invalid" },
    { destination: "a\r\nb@example.invalid" }, { otp: "12345679" }, { otpGeneration: 2 },
    { destinationDigest: "0".repeat(64) }, { sendDeadlineMs: undefined }]) {
    await assert.rejects(h.sendOtp({ ...claimed(), ...change }));
  }
  assert.equal(h.links.length, 0);
  const bad = harness({ now: () => NaN });
  await assert.rejects(bad.sendOtp(claimed()));
  assert.equal(bad.links.length, 0);
});

test("a conflicting project, expired lease, cancelled lookup or malformed grant cannot start a POST", async () => {
  for (const reason of ["project", "environment", "lease", "expired", "signal", "header", "scope"]) {
    const stop = new AbortController();
    let time = started;
    const h = harness({ now: () => time, authorize(app) {
      if (reason === "project") app.config.projectId = "1234";
      if (reason === "environment") app.config.environment = "Production";
      if (reason === "signal") stop.abort();
      if (reason === "lease") time += 50;
      if (reason === "header") return { ...credentials(), parameters: { key: "unavailable" } };
      if (reason === "scope") throw new Error("Denied");
      return credentials();
    } });
    const input = { ...claimed(), sendDeadlineMs: started + 50, signal: stop.signal };
    if (reason === "expired") input.expiresAt = new Date(started).toISOString();
    assert.equal((await h.sendOtp(input)).outcome, "retry_required", reason);
    assert.equal(h.calls.length, 0);
  }
});

test("late authorization after the adapter timed out cannot send a code", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const h = harness({ authorize: () => promise });
  assert.equal((await h.sendOtp(claimed())).outcome, "retry_required");
  resolve(credentials());
  await new Promise(done => setImmediate(done));
  assert.equal(h.calls.length, 0);
});

test("wrong or incomplete provider echoes always require reconciliation", async () => {
  for (const patch of [{ isAsync: true }, { project_details: { id: "1234" } }, { subject: "wrong" },
    { content: "changed" }, { html_mode: false }, { to_email: [] }, { from_email: "other@example.invalid" },
    { to_email: [payload().destination, "second@example.invalid"] }, { cc: ["copy"] }, { bcc: ["other"] },
    { reply_to: ["other"] }, { attachments: ["file"] }, { extra: true }]) {
    const h = harness({ mutate: data => Object.assign(data, patch) });
    assert.deepEqual(await h.sendOtp(claimed()), { outcome: "ambiguous", providerResultReference: "" });
    assert.equal(h.calls.length, 1);
  }
});

test("redirects, partial or ambiguous JSON, socket failures and timeout cannot trigger a second attempt", async () => {
  const stop = new AbortController();
  for (const options of [{ status: 307 }, { status: 429 }, { type: "text/html" }, { complete: false },
    { reply: raw => raw.replace('"status"', '"status":"failure","sta\\u0074us"') },
    { reply: () => Buffer.from([255]) }, { reply: () => "a".repeat(65537) },
    { fault: req => req.emit("error", Object.assign(new Error("Reset"), { code: "ECONNRESET", terminal: true })) },
    { fault: () => {} }, { mutate: () => stop.abort() }]) {
    const h = harness(options);
    assert.deepEqual(await h.sendOtp({ ...claimed(), signal: stop.signal }),
      { outcome: "ambiguous", providerResultReference: "" });
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].request.signal.aborted, true);
  }
});

test("mail HTML escapes all dynamic content", () => {
  const html = otpMessage({ otp: "<123456>", expiresAt: "<script>alert(1)</script>" });
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("&lt;script&gt;"), true);
});

test("Production and unsupported modes are rejected before provider access", () => {
  for (const overrides of [
    { deploymentEnvironment: "production" },
    { proofMode: "send" },
  ]) {
    assert.throws(() => createCatalystMailAdapter({}, config(overrides)));
  }
});
