"use strict";

const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { environment, REVISION, SYNTHETIC_CATALYST_PROJECT_ID: projectId } = require("./helpers");
const { loadConfig } = require("../lib/config");
const { createSavedForm1Handoff } = require("../../../private/saved-lead-handoff");

const hash = value => createHash("sha256").update(value).digest("hex");
const opaque = () => randomBytes(32).toString("hex");
const org = { type: "sandbox", zgid: "111222333" };
const auth = () => "Zoho-oauthtoken " + opaque();

function response(json) {
  return { status: 200, headers: { get: () => null }, body: Readable.from([Buffer.from(JSON.stringify(json))]) };
}

// Only the provider boundaries are fixtures. Both the tablet and the session
// tests use the real CRM projections, Catalyst SQL adapter and session store.
function fixture(approvedLaunch, accessPage) {
  const env = environment({ CRM_ORGANIZATION_ID_SHA256: hash(org.zgid),
    ...(accessPage ? { FORM1_ACCESS_PUBLIC_URL: accessPage } : {}) });
  const config = loadConfig(env, REVISION);
  const at = Date.parse("2026-03-10T00:00:00Z");
  const fields = { Company: "Example Pipes", Primary_Service_Area: "00010", Normal_Business_Hours: "24/7",
    Services_Handled: ["Drain Cleaning"] };
  const launch = structuredClone(approvedLaunch ?? { projectId: "101", environment: "Development",
    crmEnvironment: "sandbox", synthetic: true, automationContained: true, schemaVerified: true,
    operator: opaque(), browser: opaque(), predecessor: opaque(), launchKey: opaque(),
    serviceChoices: fields.Services_Handled, issuedAt: at, expiresAt: at + 1200000,
    form1: { approvalId: opaque(), destinationDigest: hash(config.form1AccessPublicUrl) },
    saved: { target: { orgHash: hash(org.zgid), module: "Leads", leadId: "1010101010" },
      environment: "sandbox", unconverted: true, eligible: true, modifiedTime: "2026-03-09T00:00:00+00:00", fields } });
  const f = { at: launch.issuedAt, config, puts: 0, inserts: 0, rows: [], reservations: [], grants: [],
    record: { ...structuredClone(launch.saved.fields), id: launch.saved.target.leadId, Converted__s: false,
      Modified_Time: launch.saved.modifiedTime, Entry_Offer: null, Intake_Submission_ID: null,
      Free_Test_Contact_Consent: false } };
  function app(readOnly) {
    return { config: { projectId, environment: "Development" }, credential: { strictScope: true, getCurrentUser: () => "admin" },
      zcql: () => ({ async executeZCQLQuery(sql) {
        const [, column, value] = /^SELECT \* FROM RevenueLeakTestRequestFormSessions WHERE (TOKEN_HASH|INTAKE_SUBMISSION_ID) = '([^']+)'$/.exec(sql);
        const rows = structuredClone(f.rows.filter(row => row[column] === value));
        f.onQuery?.({ readOnly, column, rows });
        return rows;
      } }),
      datastore: () => ({ table: name => ({ async insertRow(row) {
        f.inserts++;
        if (readOnly || name !== config.sessionTableName || f.rows.some(old =>
          old.TOKEN_HASH === row.TOKEN_HASH || old.INTAKE_SUBMISSION_ID === row.INTAKE_SUBMISSION_ID)) {
          throw new Error("refused");
        }
        f.rows.push({ ...row, ROWID: "1" });
        f.afterInsert?.();
      } }) }) };
  }
  function providers(readOnly) {
    const read = auth(), write = auth();
    return { readAuthorizationProvider: async () => read,
      ...(!readOnly ? { writeAuthorizationProvider: async () => write } : {}),
      async fetchImpl(url, args) {
        if (url.endsWith("/org")) return response({ org: [org] });
        if (args.method === "GET") {
          const row = structuredClone(f.record);
          f.onRead?.(row, readOnly);
          return response({ data: [row] });
        }
        f.puts++;
        if (readOnly || args.method !== "PUT" || args.headers.Authorization !== write ||
            args.headers["If-Unmodified-Since"] !== f.record.Modified_Time) throw new Error("conflict");
        f.record.Intake_Submission_ID = JSON.parse(args.body).data[0].Intake_Submission_ID;
        f.record.Modified_Time = new Date(f.at).toISOString().slice(0, 19) + "+00:00";
        f.afterWrite?.();
        return response({ data: [{ status: "success", code: "SUCCESS", details: { id: f.record.id,
          Modified_Time: f.record.Modified_Time } }] });
      } };
  }
  const attempts = Object.freeze({
    async receipt(key) { return structuredClone(f.reservations.find(item => item.key === key) ?? null); },
    async reserve(item) {
      if (f.reservations.some(row => item.key === row.key)) return "duplicate";
      f.reservations.push(structuredClone(item));
      f.onReserve?.();
      return "inserted";
    },
  });
  f.options = { enabled: true, now: () => f.at, environment: env, artifactRevision: REVISION, issuanceKey: opaque(),
    app: app(false), auditor: app(true), crm: providers(false), independent: providers(true), attempts,
    permit: { projectId, sourceRevision: REVISION, formIdentityHash: config.formIdentityHash,
      issuingActorHash: config.issuingActorHash, mode: "issue", priorAttempt: null, launch },
    readAuthority: async () => { f.onGrant?.(); return structuredClone(f.grants); } };
  f.approve = () => {
    f.controller = new AbortController();
    const permission = { purpose: "assisted_form1", status: "verified_active", launch: structuredClone(launch),
      revision: opaque(), visitClaim: opaque(), issuedAt: f.at, expiresAt: f.at + 120000 };
    const claim = { key: hash(JSON.stringify(["lead-action/1", launch.projectId, launch.launchKey, "form1"])),
      owner: randomUUID(), content: opaque() };
    f.context = { permission, claim, signal: f.controller.signal, deadline: f.at + 12000 };
    f.grants = [structuredClone({ permission, claim, permit: f.options.permit })];
  };
  f.recover = () => {
    f.at += 1000;
    f.options.permit.mode = "resume";
    f.options.permit.priorAttempt = f.context.claim.content;
    f.options.crm = providers(true);
    launch.form1.approvalId = opaque();
    launch.launchKey = opaque();
    launch.issuedAt = f.at;
    launch.saved.modifiedTime = f.record.Modified_Time;
    f.approve();
  };
  f.open = () => createSavedForm1Handoff(f.options, (selected, settings, reserve, recheck) => async (table, row) => {
    if (table !== settings.sessionTableName || await reserve(() => {}) !== true || await recheck() !== true) {
      throw new Error("held");
    }
    await selected.datastore().table(table).insertRow(row);
  });
  f.issue = (client = f.open()) => client.issueOrResume(launch.saved.target, launch.saved.modifiedTime, f.context);
  f.verify = (client = f.open()) => client.verifyIssued(launch.saved.target, launch.saved.modifiedTime, f.context);
  f.approve();
  return f;
}

module.exports = { fixture };
