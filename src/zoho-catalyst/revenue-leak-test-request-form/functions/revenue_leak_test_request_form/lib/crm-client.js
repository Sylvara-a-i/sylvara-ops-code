"use strict";

const crypto = require("node:crypto");
const { isDeepStrictEqual: sameSnapshot } = require("node:util");
const { CRM_API_BASE_URL } = require("./config");
const { requestJson, HttpBoundaryError } = require("./http");
const { parseCrmReceiptTime } = require("./form-contract");
const { sanitizeProviderDiagnostic } = require("./connection-boundary");
const { normalizeCrmModule, normalizeCrmRecordId, normalizeJourneyId } = require("./security");

const READ_FIELDS = Object.freeze([
  "Modified_Time", "Intake_Submission_ID",
  "First_Name", "Last_Name", "Company", "Decision_Maker_Role", "Designation", "Email", "Mobile",
  "Main_Business_Phone", "Current_Call_Handling", "Requested_Test_Route",
  "Phone_System_Provider", "Primary_Service_Area", "Field_Team_Size_Band",
  "Free_Test_Request_Notes", "Lead_Source", "Source_Page", "UTM_Source", "UTM_Medium",
  "UTM_Campaign", "UTM_Term", "UTM_Content", "Entry_Offer", "Submission_Channel",
  "Free_Test_Contact_Consent", "Free_Test_Contact_Consent_Version",
  "Free_Test_Contact_Consent_At", "Free_Test_Request_Submitted_At", "Intake_Form_Version",
  "Lead_Status",
]);
const DIAGNOSTIC_STAGES = new Set([
  "writer_credentials", "writer_organization", "crm_write", "crm_readback",
]);

function diagnosticEvent(stage, provider = {}) {
  if (!DIAGNOSTIC_STAGES.has(stage)) return null;
  return Object.freeze({ stage, ...sanitizeProviderDiagnostic(provider) });
}

class CrmClientError extends Error {
  constructor(message, { status = 503, publicCode = "crm_dependency_failed",
    ambiguous = false, diagnostic = null } = {}) {
    super(message);
    this.name = "CrmClientError";
    this.status = status;
    this.publicCode = publicCode;
    this.ambiguous = ambiguous;
    this.diagnostic = diagnosticEvent(diagnostic?.stage, diagnostic ?? {});
  }
}

function fail(message, options) {
  throw new CrmClientError(message, options);
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function modifiedTime(value, diagnostic = null) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) ||
      !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    fail("CRM record version is invalid", { status: 409, publicCode: "context_conflict", diagnostic });
  }
  return value;
}

function authorization(value) {
  if (typeof value !== "string" || !/^Zoho-oauthtoken [A-Za-z0-9._-]{16,4096}$/.test(value)) {
    fail("CRM Connection authorization is unavailable", { publicCode: "connection_unavailable" });
  }
  return value;
}

function same(actual, expected, field) {
  // CRM may render receipt timestamps in its user's offset. Compare only
  // these typed fields by instant; record-version fencing remains exact.
  if (field === "Free_Test_Contact_Consent_At" || field === "Free_Test_Request_Submitted_At") {
    const expectedTime = parseCrmReceiptTime(expected);
    return expectedTime !== null && parseCrmReceiptTime(actual) === expectedTime;
  }
  if (typeof expected === "boolean") return actual === expected ||
    String(actual).toLowerCase() === String(expected);
  return actual === expected;
}

function journeyFromRecord(record) {
  const value = record?.Intake_Submission_ID;
  if (value === null || value === undefined || value === "") return null;
  try {
    return normalizeJourneyId(value);
  } catch {
    fail("CRM journey binding is invalid", {
      status: 409,
      publicCode: "context_conflict",
    });
  }
}

function createCrmClient(settings, providers = {}) {
  return buildClient(settings, providers, false);
}

// A prefill inspection must not inherit the assisted writer, journey
// initialization, or the full client's secondary Deals module.
function createCrmReader(settings, providers) {
  return createReader(settings, providers);
}

// Only the private broker may supply this independently reviewed sandbox
// approval. A record ID or an operator's online session alone cannot grant it.
const BUSINESS_FIELDS = Object.freeze(["Company", "Primary_Service_Area", "Normal_Business_Hours",
  "Services_Handled", "Modified_Time", "Converted__s", "Entry_Offer", "Free_Test_Contact_Consent",
  "Intake_Submission_ID"]);

function sameLead(actual, target) {
  return plain(actual) && Reflect.ownKeys(actual).length === 3 &&
    ["orgHash", "module", "leadId"].every(key => Object.hasOwn(actual, key) && actual[key] === target[key]);
}

function conflictingReviewResult(value) {
  return value?.error != null || value?.code != null || value?.status != null || value?.errors != null ||
    (value?.info != null && value.info.more_records !== false);
}

function journeyCandidate(orgHash, module, recordId) {
  return `f1a_${crypto.createHash("sha256")
    .update("sylvara.form1.assisted-journey.v2", "utf8")
    .update(Buffer.from([0]))
    .update(orgHash, "utf8")
    .update(Buffer.from([0]))
    .update(module, "utf8")
    .update(Buffer.from([0]))
    .update(recordId, "utf8")
    .digest("hex").slice(0, 40)}`;
}

function savedJourneyId(target) {
  const { orgHash, module, leadId } = target ?? {};
  if (!sameLead(target, { orgHash, module, leadId }) || module !== "Leads" ||
      typeof orgHash !== "string" || !/^[a-f0-9]{64}$/.test(orgHash)) {
    fail("Saved Lead target is invalid", { publicCode: "configuration_invalid" });
  }
  return journeyCandidate(orgHash, module, normalizeCrmRecordId(leadId));
}

function createLeadBusinessReader(settings, providers, approval, now = Date.now) {
  return createReader(settings, providers, leadReview(settings, approval, now));
}

// Private assisted handoff only. The original review reader remains unable
// to accept a previously initialized Lead or acquire any write capability.
function createSavedJourneyClient(settings, providers, approval, now = Date.now) {
  const review = leadReview(settings, approval, now);
  return createReader(settings, providers, { ...review, journeyId: savedJourneyId(review.target) });
}

function leadReview(settings, approval, now) {
  const pin = structuredClone(approval);
  const { target, modifiedTime, issuedAt, expiresAt, serviceChoices: choices } = pin ?? {};
  const modified = parseCrmReceiptTime(modifiedTime);
  function matches() {
    return approval?.synthetic === true && approval.unconverted === true && approval.schemaVerified === true &&
      approval.automationContained === true && sameLead(approval.target, target) &&
      settings?.crmOrganizationHash === target.orgHash && settings.deploymentEnvironment === "development" &&
      settings.crmApiBaseUrl === CRM_API_BASE_URL && approval.modifiedTime === modifiedTime &&
      approval.issuedAt === issuedAt && approval.expiresAt === expiresAt &&
      Array.isArray(approval.serviceChoices) && approval.serviceChoices.length === choices.length &&
      choices.every((s, i) => s === approval.serviceChoices[i]);
  }
  if (typeof now !== "function" || target?.module !== "Leads" || typeof target.orgHash !== "string" ||
      modified === null || !Number.isSafeInteger(issuedAt) || modified > issuedAt ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt || expiresAt - issuedAt > 30 * 60_000 ||
      !Array.isArray(choices) || !choices.length || choices.length > 100 || new Set(choices).size !== choices.length ||
      !Array.from(choices).every(s => typeof s === "string" && s.length && s.length <= 120 &&
        s.trim() === s && !/[,<>\p{C}]/u.test(s)) || !matches()) {
    fail("Lead review approval is incomplete", { publicCode: "configuration_invalid" });
  }
  normalizeCrmRecordId(target.leadId);
  Object.freeze(target);
  function current() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < issuedAt || at >= expiresAt || !matches()) {
      fail("Lead review approval changed", { status: 409, publicCode: "context_conflict" });
    }
    return at;
  }
  current();
  function project(row, journeyId = null) {
    const at = current();
    const version = parseCrmReceiptTime(row.Modified_Time);
    // A read-only reconciliation may use a later approval. Only the writer
    // requires a new timestamp within its original action window.
    const versionMatches = journeyId === null ? row.Modified_Time === modifiedTime :
      version !== null && version >= modified && version <= at;
    const { Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled: services } = row;
    const text = (value, limit) => typeof value === "string" && value.trim() === value &&
      [...value].length <= limit && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd<>]/u.test(value);
    // Require the native boolean. Absence of conversion targets or a false
    // display flag alone does not establish that a Lead is unconverted.
    if (!BUSINESS_FIELDS.every(name => Object.hasOwn(row, name)) || !versionMatches ||
        row.Converted__s !== false || (Object.hasOwn(row, "$converted") && row.$converted !== false) ||
        [row.Converted_Account, row.Converted_Contact, row.Converted_Deal, row.Converted_Date_Time].some(v => v != null) ||
        (row.$converted_detail != null && (!plain(row.$converted_detail) || Object.keys(row.$converted_detail).length)) ||
        row.Entry_Offer !== null || row.Intake_Submission_ID !== journeyId || row.Free_Test_Contact_Consent !== false ||
        !Company || !text(Company, 200) ||
        (Primary_Service_Area !== null && !text(Primary_Service_Area, 2000)) ||
        (Normal_Business_Hours !== null && !text(Normal_Business_Hours, 120)) ||
        (services !== null && (!Array.isArray(services) || services.length > choices.length ||
          new Set(services).size !== services.length || !services.every(s => choices.includes(s)) ||
          !text(services.join(", "), 255)))) {
      fail("Lead business review is unavailable", { status: 409, publicCode: "context_conflict" });
    }
    const fields = Object.freeze({ Company, Primary_Service_Area, Normal_Business_Hours,
      Services_Handled: services === null ? null : Object.freeze(services) });
    return Object.freeze({ target, environment: "sandbox", unconverted: true, eligible: true,
      modifiedTime: row.Modified_Time, fields, ...(journeyId === null ? {} : { journeyId }) });
  }
  return { target, current, project, modifiedTime, issuedAt };
}

function createReader(settings, providers, business) {
  const keys = ["deploymentEnvironment", "crmApiBaseUrl", "crmOrganizationHash", "outboundTimeoutMs", "outboundMaxBytes"];
  const { readAuthorizationProvider, fetchImpl } = providers ?? {};
  const writer = Boolean(business?.journeyId && providers && Object.hasOwn(providers, "writeAuthorizationProvider"));
  const writeAuthorizationProvider = writer ? providers.writeAuthorizationProvider : undefined;
  if (!plain(settings) || Reflect.ownKeys(settings).length !== keys.length ||
      !keys.every(key => Object.hasOwn(settings, key)) ||
      settings.deploymentEnvironment !== "development" ||
      settings.outboundTimeoutMs < 250 || settings.outboundTimeoutMs > 15000 ||
      settings.outboundMaxBytes < 4096 || settings.outboundMaxBytes > 524288 ||
      !plain(providers) || Reflect.ownKeys(providers).length !== (writer ? 3 : 2) ||
      (writer && readAuthorizationProvider === writeAuthorizationProvider) ||
      !Object.hasOwn(providers, "readAuthorizationProvider") || !Object.hasOwn(providers, "fetchImpl") ||
      typeof fetchImpl !== "function" || typeof readAuthorizationProvider !== "function") {
    fail("CRM reader configuration is invalid", { publicCode: "configuration_invalid" });
  }
  return buildClient(settings, { readAuthorizationProvider, writeAuthorizationProvider, fetchImpl }, !writer, business);
}

function buildClient(settings, { readAuthorizationProvider, writeAuthorizationProvider,
  fetchImpl = globalThis.fetch, onDiagnostic }, readerOnly, business) {
  const { crmApiBaseUrl, crmOrganizationHash, outboundTimeoutMs, outboundMaxBytes } = settings ?? {};
  const config = Object.freeze({ crmApiBaseUrl, crmOrganizationHash, outboundTimeoutMs, outboundMaxBytes });
  if (config.crmApiBaseUrl !== CRM_API_BASE_URL ||
      typeof config.crmOrganizationHash !== "string" || !/^[a-f0-9]{64}$/.test(config.crmOrganizationHash) ||
      !Number.isSafeInteger(config.outboundTimeoutMs) ||
      !Number.isSafeInteger(config.outboundMaxBytes) ||
      typeof readAuthorizationProvider !== "function" ||
      (!readerOnly && typeof writeAuthorizationProvider !== "function")) {
    fail("CRM client configuration is invalid", { publicCode: "configuration_invalid" });
  }
  // Connection credentials can rotate during one invocation. Only reuse an
  // organization check for the same role and exact authorization, never a
  // newly resolved header. Keep no bearer in the cache.
  const verified = new Map();

  function report(stage, provider) {
    const event = diagnosticEvent(stage, provider);
    if (event && typeof onDiagnostic === "function") {
      // Observability is best-effort and must never change write or retry behavior.
      try { Promise.resolve(onDiagnostic(event)).catch(() => {}); } catch { /* contained */ }
    }
    return event;
  }

  async function resolveAuthorization(write, diagnosticStage) {
    try {
      return authorization(await (write
        ? writeAuthorizationProvider()
        : readAuthorizationProvider()));
    } catch (error) {
      verified.delete(write);
      const diagnostic = report(write ? "writer_credentials" : diagnosticStage, error?.diagnostic);
      if (error instanceof CrmClientError) {
        error.diagnostic = diagnostic;
        throw error;
      }
      fail("CRM Connection authorization is unavailable", {
        publicCode: "connection_unavailable", diagnostic,
      });
    }
  }

  async function verifiedAuthorization(write, diagnosticStage, preflight = false) {
    const credential = await resolveAuthorization(write, diagnosticStage);
    const digest = crypto.createHash("sha256").update(credential).digest("hex");
    if (business || preflight || verified.get(write) !== digest) {
      // Explicit checks and credential changes invalidate the previous grant,
      // including when verification fails or the original header reappears.
      verified.delete(write);
      await assertOrganization(credential, write ? "writer_organization" : diagnosticStage);
      if (await resolveAuthorization(write, diagnosticStage) !== credential) {
        fail("CRM authorization changed during verification", {
          publicCode: "connection_organization_mismatch", status: 503,
        });
      }
      if (!preflight) verified.set(write, digest);
    }
    return credential;
  }

  async function request(url, options, {
    write = false, sideEffecting = false, diagnosticStage = null,
  } = {}) {
    const credential = await verifiedAuthorization(write, diagnosticStage);
    const result = await send(url, options, credential, sideEffecting, diagnosticStage);
    if ((readerOnly || business) && await resolveAuthorization(false) !== credential) {
      verified.delete(false);
      fail("CRM authorization changed during readback", { publicCode: "connection_organization_mismatch" });
    }
    return result;
  }

  async function send(url, options, credential, sideEffecting, diagnosticStage) {
    business?.current();
    try {
      const result = await requestJson(url, {
        ...options,
        headers: { ...options.headers, Authorization: credential },
      }, {
        timeoutMs: config.outboundTimeoutMs,
        maximumBytes: config.outboundMaxBytes,
        sideEffecting,
      }, fetchImpl);
      if (business && !sideEffecting &&
          [result.json, result.json?.org?.[0], result.json?.data?.[0]].some(conflictingReviewResult)) {
        fail("Lead review requires a complete response");
      }
      const diagnostic = report(diagnosticStage, {
        httpStatus: result.status,
        providerCode: result.json?.data?.[0]?.code ?? result.json?.code,
      });
      return { ...result, diagnostic };
    } catch (error) {
      if (error instanceof HttpBoundaryError) {
        // Transport failure does not establish a provider HTTP response/status.
        const diagnostic = report(diagnosticStage, {});
        fail("CRM request did not return an authoritative result", {
          publicCode: sideEffecting ? "reconciliation_required" : "crm_dependency_failed",
          ambiguous: sideEffecting || error.ambiguous,
          diagnostic,
        });
      }
      throw error;
    }
  }

  async function assertOrganization(credential, diagnosticStage) {
    const result = await send(`${config.crmApiBaseUrl}/org`, {
      method: "GET",
      headers: { Accept: "application/json" },
    }, credential, false, diagnosticStage);
    const organizations = result.json?.org;
    const zgid = Array.isArray(organizations) && organizations.length === 1 && organizations[0]?.type === "sandbox"
      ? organizations[0]?.zgid : null;
    const observed = typeof zgid === "string" && /^[1-9][0-9]{0,29}$/.test(zgid)
      ? crypto.createHash("sha256").update(zgid, "utf8").digest("hex") : null;
    const expected = config.crmOrganizationHash;
    const matches = observed && Buffer.byteLength(observed) === Buffer.byteLength(expected)
      && crypto.timingSafeEqual(Buffer.from(observed), Buffer.from(expected));
    if (result.status !== 200 || !matches) {
      fail("CRM Connection organization does not match", {
        status: 503,
        publicCode: "connection_organization_mismatch",
        diagnostic: result.diagnostic,
      });
    }
  }

  async function getRecord(module, recordId, { diagnosticStage = null, initialized = false } = {}) {
    const selectedModule = normalizeCrmModule(module);
    if (readerOnly && selectedModule !== "Leads") {
      fail("CRM module is not approved", { publicCode: "configuration_invalid" });
    }
    const selectedId = normalizeCrmRecordId(recordId);
    const url = new URL(`${config.crmApiBaseUrl}/${selectedModule}/${selectedId}`);
    url.searchParams.set("fields", (business ? BUSINESS_FIELDS : READ_FIELDS).join(","));
    const result = await request(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
    }, { diagnosticStage });
    if (result.status !== 200 || !plain(result.json) ||
        !Array.isArray(result.json.data) || result.json.data.length !== 1 ||
        !plain(result.json.data[0]) || result.json.data[0].id !== selectedId) {
      fail("CRM record readback is invalid", {
        status: result.status === 404 ? 404 : 502,
        publicCode: result.status === 404 ? "context_not_found" : "crm_rejected",
        diagnostic: result.diagnostic,
      });
    }
    const row = result.json.data[0];
    modifiedTime(row.Modified_Time, result.diagnostic);
    if (business) return business.project(row, initialized ? business.journeyId : null);
    if (!readerOnly) return Object.freeze({ ...row });
    if (!READ_FIELDS.every(field => Object.hasOwn(row, field))) {
      fail("CRM record projection is incomplete");
    }
    return Object.freeze({ id: selectedId, ...Object.fromEntries(READ_FIELDS.map(field => [field, row[field]])) });
  }

  async function preflightReaderOrganization() {
    await verifiedAuthorization(false, null, true);
  }

  if (business?.journeyId) {
    const { target: { leadId }, journeyId, modifiedTime: version, issuedAt } = business;
    async function read(initialized) {
      business.current();
      return getRecord("Leads", leadId, { initialized });
    }
    const readSaved = () => read(false);
    const readInitialized = () => read(true);
    if (readerOnly) return Object.freeze({ readSaved, readInitialized });

    // The issuer owns the durable attempt. Also spend this private instance
    // synchronously so concurrent invocations cannot share one permission.
    let spent = false;
    async function initialize(saved, assertCurrent) {
      if (spent || typeof assertCurrent !== "function") {
        fail("Lead action is unavailable", { status: 409, publicCode: "context_conflict" });
      }
      spent = true;
      const before = structuredClone(saved);
      if (!sameSnapshot(before, await readSaved())) {
        fail("Saved Lead changed", { status: 409, publicCode: "record_stale" });
      }
      const credential = await verifiedAuthorization(true, null);
      if (await assertCurrent() !== true || !sameSnapshot(before, saved)) {
        fail("Lead action is unavailable", { status: 409, publicCode: "context_conflict" });
      }
      business.current();
      let result;
      try {
        result = await send(`${config.crmApiBaseUrl}/Leads/${leadId}`, {
          method: "PUT",
          headers: { Accept: "application/json", "Content-Type": "application/json", "If-Unmodified-Since": version },
          body: JSON.stringify({ data: [{ id: leadId, Intake_Submission_ID: journeyId }],
            trigger: [], skip_feature_execution: [{ name: "cadences" }] }),
        }, credential, true, "crm_write");
      } catch {
        // A lost reply permits one readback, never another PUT. Even the
        // expected ID could have been initialized by the original launcher.
      }
      const after = await readInitialized().catch(() => null);
      const data = result?.json?.data;
      const ack = Array.isArray(data) && data.length === 1 ? data[0] : null;
      if (!after || result?.status !== 200 || conflictingReviewResult(result.json) ||
          ack?.status !== "success" || ack.code !== "SUCCESS" || ack.details?.id !== leadId ||
          ack.error != null || ack.errors != null || ack.info != null || conflictingReviewResult(ack.details) ||
          (Object.hasOwn(ack.details, "Modified_Time") && ack.details.Modified_Time !== after.modifiedTime) ||
          // CRM truncates the action timestamp to a whole second.
          parseCrmReceiptTime(after.modifiedTime) < Math.floor(issuedAt / 1000) * 1000 ||
          !sameSnapshot(after, { ...before, journeyId, modifiedTime: after.modifiedTime })) {
        fail("Saved Lead initialization requires reconciliation", {
          publicCode: "reconciliation_required", ambiguous: true,
        });
      }
      return after;
    }
    return Object.freeze({ readSaved, readInitialized, initialize });
  }

  if (business) return async function read(target) {
    business.current();
    if (!sameLead(target, business.target)) {
      fail("Lead target changed", { status: 409, publicCode: "context_conflict" });
    }
    return getRecord("Leads", business.target.leadId);
  };
  if (readerOnly) return Object.freeze({ getRecord, preflightReaderOrganization });

  async function preflightAssistedWrite() {
    // Verify only the existing writer's credentials and organization. This
    // method cannot establish record-update acceptance and never sends PUT.
    await verifiedAuthorization(true, "writer_organization", true);
    return Object.freeze({ ok: true });
  }

  async function getOrInitializeJourney(module, recordId) {
    const selectedModule = normalizeCrmModule(module);
    const selectedId = normalizeCrmRecordId(recordId);
    let record = await getRecord(selectedModule, selectedId);
    let journeyId = journeyFromRecord(record);
    if (journeyId) return Object.freeze({ record, journeyId, initialized: false });

    // The CRM record is the canonical journey owner. Initialize only against
    // the exact version that was read so a concurrent public intake, operator,
    // or retry can win without ever being overwritten by this launcher.
    const candidate = journeyCandidate(config.crmOrganizationHash, selectedModule, selectedId);
    const selectedVersion = recordVersion(record);
    let result;
    try {
      result = await request(`${config.crmApiBaseUrl}/${selectedModule}/${selectedId}`, {
        method: "PUT",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "If-Unmodified-Since": selectedVersion,
        },
        body: JSON.stringify({
          data: [{ id: selectedId, Intake_Submission_ID: candidate }],
          trigger: [],
        }),
      }, { write: true, sideEffecting: true, diagnosticStage: "crm_write" });
    } catch (error) {
      if (error?.ambiguous !== true) throw error;
      record = await getRecord(selectedModule, selectedId);
      journeyId = journeyFromRecord(record);
      if (!journeyId) throw error;
      return Object.freeze({ record, journeyId, initialized: journeyId === candidate });
    }

    record = await getRecord(selectedModule, selectedId);
    journeyId = journeyFromRecord(record);
    if (result.status === 412) {
      if (!journeyId) {
        fail("CRM journey changed without an authoritative binding", {
          status: 409,
          publicCode: "record_stale",
        });
      }
      return Object.freeze({ record, journeyId, initialized: false });
    }
    const ack = result.json?.data?.[0];
    const acknowledged = result.status === 200 && ack?.status === "success" &&
      ack?.code === "SUCCESS" && ack?.details?.id === selectedId;
    if (!acknowledged || !journeyId) {
      if (!journeyId) {
        fail("CRM journey initialization could not be reconciled", {
          publicCode: "reconciliation_required",
          ambiguous: true,
        });
      }
      // A valid canonical winner is sufficient even when the response was not
      // authoritative; no second write is attempted.
      return Object.freeze({ record, journeyId, initialized: journeyId === candidate });
    }
    return Object.freeze({ record, journeyId, initialized: journeyId === candidate });
  }

  function assertJourney(record, journeyId) {
    const selected = normalizeJourneyId(journeyId);
    if (record?.Intake_Submission_ID !== selected) {
      fail("CRM journey binding does not match", {
        status: 409,
        publicCode: "context_conflict",
      });
    }
    return selected;
  }

  function recordMatches(record, patch) {
    return plain(record) && Object.entries(patch).every(([field, value]) =>
      same(record[field], value, field));
  }

  function recordVersion(record) {
    return modifiedTime(record?.Modified_Time);
  }

  async function completeAssistedSubmission(module, record, patch, expectedRecordVersion) {
    const selectedModule = normalizeCrmModule(module);
    const selectedId = normalizeCrmRecordId(record?.id);
    if (!plain(patch) || !Object.keys(patch).length || patch.id !== undefined) {
      fail("CRM update patch is invalid", { publicCode: "configuration_invalid" });
    }
    assertJourney(record, patch.Intake_Submission_ID);
    const selectedVersion = modifiedTime(expectedRecordVersion);
    if (recordVersion(record) !== selectedVersion) {
      fail("CRM record changed after submission ownership was claimed", {
        status: 409,
        publicCode: "record_stale",
      });
    }
    if (recordMatches(record, patch)) return Object.freeze({ record, replayed: true });
    let result;
    try {
      result = await request(`${config.crmApiBaseUrl}/${selectedModule}/${selectedId}`, {
        method: "PUT",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "If-Unmodified-Since": selectedVersion,
        },
        body: JSON.stringify({
          data: [{ id: selectedId, ...patch }],
          trigger: ["workflow"],
        }),
      }, { write: true, sideEffecting: true, diagnosticStage: "crm_write" });
    } catch (error) {
      if (error?.ambiguous !== true) throw error;
      const readback = await getRecord(selectedModule, selectedId, { diagnosticStage: "crm_readback" });
      if (!recordMatches(readback, patch)) throw error;
      return Object.freeze({ record: readback, replayed: true });
    }
    if (result.status === 412) {
      fail("CRM record changed during assisted submission", {
        status: 409,
        publicCode: "record_stale",
        diagnostic: result.diagnostic,
      });
    }
    const ack = result.json?.data?.[0];
    if (result.status !== 200 || ack?.status !== "success" || ack?.code !== "SUCCESS" ||
        ack?.details?.id !== selectedId) {
      const readback = await getRecord(selectedModule, selectedId, { diagnosticStage: "crm_readback" });
      if (!recordMatches(readback, patch)) {
        fail("CRM update outcome could not be reconciled", {
          publicCode: "reconciliation_required",
          ambiguous: true,
          diagnostic: result.diagnostic,
        });
      }
      return Object.freeze({ record: readback, replayed: true });
    }
    const readback = await getRecord(selectedModule, selectedId, { diagnosticStage: "crm_readback" });
    if (!recordMatches(readback, patch)) {
      fail("CRM assisted submission readback did not match", {
        publicCode: "reconciliation_required",
        ambiguous: true,
        diagnostic: diagnosticEvent("crm_readback", { httpStatus: 200 }),
      });
    }
    return Object.freeze({ record: readback, replayed: false });
  }

  return Object.freeze({
    assertJourney,
    completeAssistedSubmission,
    getRecord,
    getOrInitializeJourney,
    preflightAssistedWrite,
    preflightReaderOrganization,
    recordVersion,
    recordMatches,
  });
}

module.exports = { CrmClientError, READ_FIELDS, createCrmClient, createCrmReader, createLeadBusinessReader,
  createSavedJourneyClient, savedJourneyId };
