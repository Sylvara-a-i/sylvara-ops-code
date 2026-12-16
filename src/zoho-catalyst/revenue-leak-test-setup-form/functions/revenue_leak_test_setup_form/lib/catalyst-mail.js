"use strict";

const crypto = require("node:crypto");
const { request } = require("node:https");
const { isSimpleMailAddress } = require("./config");
const { createConnectionAuthorizationProvider } = require("./connection-boundary");
const { withOperationTimeout } = require("./operation-timeout");
const { proofDestinationDigest, proofOtpDigest } = require("./security");

function domainSeparatedHmac(value, secret, domain) {
  return crypto.createHmac("sha256", secret)
    .update(domain, "utf8")
    .update(Buffer.from([0]))
    .update(value, "utf8")
    .digest("hex");
}

class CatalystMailError extends Error {
  constructor(message, publicCode = "mail_unavailable") {
    super(message);
    this.name = "CatalystMailError";
    this.publicCode = publicCode;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function otpMessage({ otp, expiresAt }) {
  return [
    "<p>Use this one-time code to continue your Sylvara Free Revenue Leak Test setup:</p>",
    `<p style="font-size:24px;font-weight:700;letter-spacing:0.18em">${escapeHtml(otp)}</p>`,
    `<p>This code expires at ${escapeHtml(expiresAt)}.</p>`,
    "<p>If you did not request this code, you can ignore this message.</p>",
    "<p>This does not activate call routing, billing, paid service, or SMS.</p>",
  ].join("");
}

function validateConfig(config) {
  if (
    config?.deploymentEnvironment !== "development" ||
    !new Set(["stub", "send_development"]).has(config?.proofMode) ||
    !isSimpleMailAddress(config?.form2MailFrom) ||
    !Number.isSafeInteger(config?.form2MailTimeoutMs) ||
    config.form2MailTimeoutMs < 250 ||
    config.form2MailTimeoutMs > 15000 ||
    typeof config?.form2ProofTemplateVersion !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(config.form2ProofTemplateVersion) ||
    typeof config?.proofHmacSecret !== "string" ||
    Buffer.byteLength(config.proofHmacSecret, "utf8") < 32 ||
    !Array.isArray(config?.form2ProofAllowedRecipientDigests) ||
    config.form2ProofAllowedRecipientDigests.length > 16 ||
    config.form2ProofAllowedRecipientDigests.some((entry) =>
      typeof entry !== "string" || !/^[a-f0-9]{64}$/.test(entry)) ||
    new Set(config.form2ProofAllowedRecipientDigests).size !==
      config.form2ProofAllowedRecipientDigests.length ||
    (config.proofMode === "send_development" &&
      (config.form2ProofAllowedRecipientDigests.length === 0 ||
        !/^[1-9][0-9]{0,29}$/.test(config.form2MailOrgId ?? "") ||
        !/^[a-f0-9]{64}$/.test(config.expectedCatalystProjectIdSha256 ?? "") ||
        !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(config.form2MailConnectionLinkName ?? "") ||
        [config.crmReadConnectionLinkName, config.crmWriteConnectionLinkName]
          .some((link) => link?.toLowerCase() === config.form2MailConnectionLinkName.toLowerCase())))
  ) {
    throw new CatalystMailError("Catalyst Mail configuration is invalid", "configuration_invalid");
  }
}

// The proof already commits to the code through a keyed, generation-specific
// digest. Recompute this receipt from the durable row without storing the code.
function otpAcceptanceReference(config, proof) {
  const binding = JSON.stringify([
    config.expectedCatalystProjectIdSha256, config.form2MailOrgId, config.form2MailFrom,
    config.form2ProofTemplateVersion, proof.proofKey, proof.otpGeneration, proof.otpDigest,
    proof.destinationDigest, proof.expiresAt,
  ]);
  return "mail_" + domainSeparatedHmac(binding, config.proofHmacSecret, "sylvara.form2.otp-mail-result.v2");
}

function verifiedProject(app, config) {
  const id = app?.config?.projectId;
  const project = Number.isSafeInteger(id) ? String(id) : id;
  if (app?.config?.environment?.toLowerCase() !== "development" ||
      typeof project !== "string" || !/^[1-9][0-9]{0,29}$/.test(project) ||
      crypto.createHash("sha256").update(project).digest("hex") !== config.expectedCatalystProjectIdSha256) {
    throw new CatalystMailError("Catalyst Mail project mismatch", "configuration_invalid");
  }
  return project;
}

function verifyEcho(raw, message, project) {
  // Preserve decimal IDs beyond Number precision. JSON.parse collapses duplicate
  // keys, so compare the parsed member count with the unquoted wire separators.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  let members = 0;
  const reply = JSON.parse(text, function revive(key, value, context) {
    if (!Array.isArray(this)) members++;
    return key === "id" && typeof value === "number" ? context.source : value;
  });
  const data = reply?.data;
  const optional = ["cc", "bcc", "reply_to", "attachments"];
  const allowed = [...Object.keys(message), "project_details", "isAsync", "display_name", ...optional];
  if (members !== text.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length ||
      reply?.status !== "success" || Object.keys(reply).length !== 2 ||
      data?.isAsync !== false || data.project_details?.id !== project ||
      !Object.keys(data.project_details).every(key => ["id", "project_name", "project_type"].includes(key)) ||
      !Object.keys(data).every(key => allowed.includes(key)) ||
      !optional.every(key => !Object.hasOwn(data, key) || (Array.isArray(data[key]) && !data[key].length)) ||
      !Array.isArray(data.to_email) || data.to_email.length !== 1 || data.to_email[0] !== message.to_email ||
      data.from_email !== message.from_email || data.subject !== message.subject ||
      data.content !== message.content || data.html_mode !== true) {
    throw new CatalystMailError("Unconfirmed Catalyst Mail result");
  }
}

// A fresh, single-use HTTPS request avoids implicit SDK socket retries. No
// redirect, fallback sender, or second attempt is permitted after dispatch.
function postOnce(requestImpl, project, org, authorization, message, signal) {
  const boundary = "form2-" + crypto.randomBytes(24).toString("hex");
  const fields = Object.entries(message).map(([key, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  const body = Buffer.from(fields.join("") + `--${boundary}--\r\n`);
  return new Promise((resolve, reject) => {
    const req = requestImpl({
      hostname: "api.catalyst.zoho.com", method: "POST", agent: false, signal,
      path: `/baas/v1/project/${project}/email/send`,
      headers: {
        Authorization: authorization, Environment: "Development", "CATALYST-ORG": org,
        "Content-Type": "multipart/form-data; boundary=" + boundary, "Content-Length": body.length,
        Accept: "application/json", Connection: "close",
      },
    }, response => {
      const chunks = [];
      let bytes = 0;
      function fail() {
        reject(new CatalystMailError("Invalid Catalyst Mail reply"));
        response.destroy();
      }
      response.once("error", reject);
      response.once("aborted", fail);
      if (![200, 201].includes(response.statusCode) ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) return fail();
      response.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > 65536) return fail();
        chunks.push(chunk);
      });
      response.once("end", () => {
        if (!response.complete) return fail();
        resolve(Buffer.concat(chunks));
      });
    });
    req.once("error", reject);
    req.end(body);
  });
}

function createCatalystMailAdapter(app, config, { requestImpl = request, now = Date.now } = {}) {
  validateConfig(config);
  if (!app || typeof app !== "object") {
    throw new CatalystMailError("Catalyst application context is unavailable", "configuration_invalid");
  }

  async function sendOtp(input) {
    const { destination, otp, proofKey, expiresAt, otpGeneration, sendDeadlineMs, signal } = input;
    if (!isSimpleMailAddress(destination) || typeof otp !== "string" || !/^[0-9]{8}$/.test(otp) ||
        !/^[a-f0-9]{64}$/.test(proofKey ?? "") || !Number.isFinite(Date.parse(expiresAt)) ||
        new Date(expiresAt).toISOString() !== expiresAt) {
      throw new CatalystMailError("OTP mail input is invalid", "verification_required");
    }
    if (config.proofMode === "stub") {
      return Object.freeze({
        outcome: "stubbed",
        providerResultReference: "stub_" + domainSeparatedHmac(
          proofKey + "\0" + config.form2ProofTemplateVersion,
          config.proofHmacSecret, "sylvara.form2.otp-mail-stub.v1",
        ),
      });
    }
    const digest = proofDestinationDigest(destination, config.proofHmacSecret);
    if (!config.form2ProofAllowedRecipientDigests.some(approved =>
      crypto.timingSafeEqual(Buffer.from(approved, "hex"), Buffer.from(digest, "hex")))) {
      throw new CatalystMailError("OTP destination is not approved for Development delivery", "verification_required");
    }
    if (digest !== input.destinationDigest || !Number.isSafeInteger(sendDeadlineMs) ||
        input.otpDigest !== proofOtpDigest({ selectedProofKey: proofKey, generation: otpGeneration, otp },
          config.proofHmacSecret)) {
      throw new CatalystMailError("OTP proof mismatch", "verification_required");
    }
    const reference = otpAcceptanceReference(config, input);
    const start = now();
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new CatalystMailError("Invalid send clock");
    }
    const deadline = Math.min(start + config.form2MailTimeoutMs, Date.parse(expiresAt), sendDeadlineMs);
    const controller = new AbortController();
    const fence = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const assertCurrent = () => {
      fence.throwIfAborted();
      const current = now();
      if (!Number.isSafeInteger(current) || current < start || current >= deadline) {
        throw new CatalystMailError("OTP send window closed");
      }
      return verifiedProject(app, config);
    };
    let invoked = false;
    try {
      const project = assertCurrent();
      const remaining = deadline - start;
      return await withOperationTimeout(async () => {
        const authorize = createConnectionAuthorizationProvider(app, config.form2MailConnectionLinkName, remaining);
        const authorization = await authorize();
        const message = {
          from_email: config.form2MailFrom, to_email: destination, subject: "Your Sylvara setup verification code",
          content: otpMessage({ otp, expiresAt }), html_mode: true,
        };
        // Credential lookup can outlive cancellation or a lease. Recheck before
        // opening the socket, even if the outer timeout has already returned.
        assertCurrent();
        invoked = true;
        const raw = await postOnce(requestImpl, project, config.form2MailOrgId, authorization, message, fence);
        verifyEcho(raw, message, project);
        assertCurrent();
        return Object.freeze({ outcome: "accepted", providerResultReference: reference });
      }, remaining);
    } catch {
      return Object.freeze({ outcome: invoked ? "ambiguous" : "retry_required", providerResultReference: "" });
    } finally {
      controller.abort();
    }
  }

  return Object.freeze({ sendOtp });
}

module.exports = { CatalystMailError, createCatalystMailAdapter, escapeHtml, otpMessage, otpAcceptanceReference };
