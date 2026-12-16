"use strict";

// Private composition only. The authenticated host supplies the frozen pins,
// full permission snapshot, live revocation reader and bound resolvers. There
// is no request flag, environment switch, credential fallback or HTTP entry.
const { isDeepStrictEqual: same } = require("node:util");
const { createHash, randomUUID } = require("node:crypto");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { normalizeUsPhone } = require("../functions/revenue_leak_test_setup_form/lib/us-phone-policy");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { SETUP_FIELDS } = require("./crm-writer-permissions");

const ACTION = "commit-form2-single-use-v1";
const KIND = "form2-single-use-authorization-v1";
const WRITER = "form2-private-writer-v1";
const STAGING = "form2-inactive-review-v1";
const TABLES = Object.freeze({
  sessionTableName: "Form2SessionsV3Runtime", prefillTableName: "Form2PrefillsV3",
  submissionTableName: "Form2SubmissionsV3", proofTableName: "Form2VerificationProofsV3",
});
const MODULES = ["Accounts", "Contacts", "Deals"];
const TARGET = { Accounts: "accountId", Contacts: "contactId", Deals: "dealId" };
// Mirror Voice's configuration-conversion-reader before Issue. An incompatible
// identity cannot be repaired by replaying the single-use Deal write.
const crmId = value => typeof value === "string" && /^[1-9][0-9]{9,29}$/.test(value);
const journeyId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value);
const MINIMUM = ["ZohoCRM.modules.deals.UPDATE", "ZohoCRM.org.READ"];
const COMPOSITE = ["ZohoCRM.org.READ", "ZohoCRM.composite_requests.CUSTOM",
  ...MODULES.map(name => "ZohoCRM.modules." + name.toLowerCase() + ".UPDATE")].sort();
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function check(ok) {
  if (!ok) throw new Error("Single-use authorization unavailable");
}

function exact(object, keys) {
  check(object && Object.getPrototypeOf(object) === Object.prototype &&
    same(Reflect.ownKeys(object).sort(), [...keys].sort()));
}

// The ordinary prefill accepts incomplete linked records. The Deal-only writer
// cannot fill a missing field or persist even a trim performed during Submit.
// Voice also requires single-line source text and a reconciled business phone.
function requireReadyPreimage({ contact, account, deal }, scope, approvedBands) {
  const frozen = value => typeof value === "string" && value.length > 0 && value === value.trim()
    && !/[\x00-\x1f\x7f]/.test(value);
  check(contact.id === scope.contactId && account.id === scope.accountId && deal.id === scope.dealId &&
    deal.Intake_Submission_ID === scope.journeyId &&
    [contact.First_Name, contact.Last_Name, contact.Decision_Maker_Role, contact.Decision_Authority,
      account.Account_Name, account.Legal_Business_Name, account.Phone_System_Provider,
      account.Primary_Service_Area, account.Normal_Business_Hours, account.Field_Team_Size_Band].every(frozen) &&
    (contact.Title === null || frozen(contact.Title)) &&
    Array.isArray(approvedBands) && approvedBands.includes(account.Field_Team_Size_Band) &&
    account.Account_Name.length <= 120 && account.Normal_Business_Hours.length <= 500 &&
    account.Primary_Service_Area.length <= 2000 &&
    account.Phone === normalizeUsPhone(account.Phone, { countryCode: "US", required: true }) &&
    Array.isArray(account.Services_Handled) && account.Services_Handled.length > 0 &&
    account.Services_Handled.every(frozen) && !account.Services_Handled.includes("Other") &&
    account.Other_Service_Details === null &&
    deal.Test_Status === "Not Started" &&
    [deal.Test_Start_At, deal.Test_End_At, deal.Test_End_Reason, deal.Rollback_Completed_At,
      deal.Approved_Configuration_Version, deal.Alert_Recipient_Mobile,
      deal.Authority_Confirmed_At, deal.Test_Scope_Accepted_At, deal.Setup_Form_Version]
      .every(value => value === null || value === "") &&
    [deal.Authorized_Representative_Confirmed, deal.Test_Scope_Accepted]
      .every(value => value === null || value === false));
}

// Account and Contact UPDATE and Composite are optional residual powers.
// Never infer the effective record or field reach from OAuth scopes alone.
// The protected inventory digest covers the complete record membership,
// sharing, profile, layout and permission evidence, including other records.
function grantClass(grant) {
  exact(grant, ["binding", "scopes", "effective", "complete", "administrative", "shared", "otherPrivileges"]);
  check(grant.complete === true && grant.administrative === false && grant.shared === false &&
    same(grant.otherPrivileges, []) && (same(grant.scopes, MINIMUM) || same(grant.scopes, COMPOSITE)));
  exact(grant.effective, MODULES);
  for (const module of MODULES) {
    const reach = grant.effective[module];
    exact(reach, ["inventoryDigest", "recordCount", "fields", "allWritableFields", "targetId", "targetIncluded"]);
    const fields = list => Array.isArray(list) && list.every(name =>
      typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(name)) &&
      same(list, [...new Set(list)].sort());
    check(hash(reach.inventoryDigest) && Number.isSafeInteger(reach.recordCount) && reach.recordCount >= 0 &&
      crmId(reach.targetId) && typeof reach.targetIncluded === "boolean" &&
      fields(reach.fields) && fields(reach.allWritableFields) &&
      (reach.recordCount === 0) === (reach.allWritableFields.length === 0) &&
      reach.fields.every(name => reach.allWritableFields.includes(name)) &&
      (reach.targetIncluded ? reach.recordCount > 0 && reach.fields.length > 0 : reach.fields.length === 0) &&
      (!reach.targetIncluded || reach.recordCount !== 1 || same(reach.fields, reach.allWritableFields)));
  }
  check(grant.effective.Deals.targetIncluded && SETUP_FIELDS.every(name => grant.effective.Deals.fields.includes(name)));
  const { Accounts, Contacts, Deals } = grant.effective;
  if (same(grant.scopes, MINIMUM)) {
    check(Accounts.recordCount === 0 && Contacts.recordCount === 0);
    if (Deals.recordCount === 1 && same(Deals.fields, SETUP_FIELDS)) return "minimum";
  }
  return "residual";
}

function grantDigest(grant, material) {
  return fingerprintSnapshot({ domain: WRITER, mode: grantClass(grant), grant }, material);
}

function bindPins({ pinned, material }) {
  const scope = structuredClone(pinned);
  exact(scope, ["action", "environment", "projectHash", "organizationHash", "sourceRevision", "artifactHash",
    "leadId", "dealId", "contactId", "accountId", "journeyId", "journeyBindingDigest", "issueRequestKey", "preimageDigest",
    "form1ReceiptDigest", "convertedAt", "formIdentityHash", "formVersion", "reviewerPrincipalHash", "auditorPrincipalHash",
    "reader", "writer", "grantDigest",
    "grantMode", "storageDigest", "verifierKeyHash", "epoch", "start", "end", "expiresAt"]);
  check(scope.action === ACTION && scope.environment === "development" &&
    [scope.projectHash, scope.organizationHash, scope.artifactHash, scope.journeyBindingDigest,
      scope.issueRequestKey, scope.preimageDigest, scope.form1ReceiptDigest, scope.formIdentityHash, scope.grantDigest, scope.storageDigest,
      scope.verifierKeyHash, scope.epoch, scope.reviewerPrincipalHash, scope.auditorPrincipalHash].every(hash) &&
    typeof scope.sourceRevision === "string" && /^[0-9a-f]{40}$/.test(scope.sourceRevision) &&
    [scope.leadId, scope.dealId, scope.contactId, scope.accountId].every(crmId) &&
    new Set([scope.leadId, scope.dealId, scope.contactId, scope.accountId]).size === 4 &&
    journeyId(scope.journeyId) && typeof scope.convertedAt === "string" &&
    Number.isFinite(Date.parse(scope.convertedAt)) && new Date(scope.convertedAt).toISOString() === scope.convertedAt &&
    typeof scope.formVersion === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(scope.formVersion) &&
    [scope.start, scope.end, scope.expiresAt].every(Number.isSafeInteger) &&
    scope.start < scope.end && scope.end - scope.start <= 300_000 &&
    scope.end < scope.expiresAt && scope.expiresAt <= scope.end + 60_000 &&
    ["minimum", "residual"].includes(scope.grantMode));
  for (const binding of [scope.writer, scope.reader]) {
    exact(binding, ["organizationHash", "principalHash", "connectionHash", "versionHash"]);
    check(binding.organizationHash === scope.organizationHash && Object.values(binding).every(hash));
    Object.freeze(binding);
  }
  // An independent audit principal may also perform the read-only CRM comparison.
  check(new Set([scope.reader.principalHash, scope.writer.principalHash, scope.reviewerPrincipalHash]).size === 3 &&
    ![scope.writer.principalHash, scope.reviewerPrincipalHash].includes(scope.auditorPrincipalHash) &&
    scope.reader.connectionHash !== scope.writer.connectionHash);
  Object.freeze(scope);
  const approval = Object.freeze({ authorityDigest: fingerprintSnapshot({ scope, fields: SETUP_FIELDS,
    tables: TABLES, kind: KIND }, material), grantDigest: scope.grantDigest,
    grantMode: scope.grantMode, acceptBroaderGrant: scope.grantMode === "residual",
    onlyOperation: "one-conditional-deal-put", transition: "manual-after-inactive-verification" });

  function validateGrant(grant) {
    check(same(grant.binding, scope.writer) && grantClass(grant) === scope.grantMode &&
      grantDigest(grant, material) === scope.grantDigest &&
      MODULES.every(name => grant.effective[name].targetId === scope[TARGET[name]]));
  }
  function decisionAt(intent, at) {
    check(same(intent.residualApproval, approval) && intent.action === ACTION &&
      intent.reviewerPrincipalHash === scope.reviewerPrincipalHash && intent.projectHash === scope.projectHash &&
      intent.environment === scope.environment && intent.sourceRevision === scope.sourceRevision &&
      intent.issueRequestKey === scope.issueRequestKey && intent.journeyBindingDigest === scope.journeyBindingDigest &&
      intent.dealId === scope.dealId && intent.journeyId === scope.journeyId &&
      Number.isSafeInteger(intent.issuedAt) && intent.issuedAt >= scope.end &&
      Number.isSafeInteger(intent.expiresAt) && intent.expiresAt <= scope.expiresAt &&
      Number.isSafeInteger(at) && intent.issuedAt <= at && at < intent.expiresAt);
  }
  return { scope, approval, validateGrant, decisionAt };
}

function boundedReads({ readCanonical, now }, scope, deadline) {
  check(typeof readCanonical === "function" && typeof now === "function");
  let last = scope.start;
  function current() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < deadline());
    last = at;
    return at;
  }
  const read = fn => withOperationTimeout(fn, Math.min(5000, deadline() - current()));
  async function observe(fn) {
    const before = current();
    const value = structuredClone(await read(fn));
    check(Number.isSafeInteger(value.observedAt) && before <= value.observedAt && value.observedAt <= current());
    return value;
  }
  // Compare the signed projection with a separate, exact canonical read.
  // Never pass an unverified projection through to the Voice consumer.
  async function canonical(bundle) {
    const id = bundle.submission.ROWID;
    check(typeof id === "string" && /^[1-9][0-9]{0,29}$/.test(id));
    const actual = structuredClone(await read(() => readCanonical(id)));
    exact(actual, ["submission", "prefill", "session", "proof"]);
    for (const part of Object.keys(actual)) {
      for (const [field, value] of Object.entries(bundle[part])) {
        check(Object.hasOwn(actual[part], field) && same(actual[part][field], value));
      }
    }
    current();
  }
  return { current, read, observe, canonical };
}

function createPolicy(options) {
  const { readGrant, readAuthority, readCanonical } = options;
  check([readAuthority, readGrant, readCanonical].every(fn => typeof fn === "function") &&
    new Set([readAuthority, readGrant, readCanonical]).size === 3);
  const { scope, approval, validateGrant, decisionAt } = bindPins(options);
  const { current, observe, canonical } = boundedReads(options, scope, () => scope.expiresAt);
  async function confirm() {
    const disclosure = await observe(readGrant);
    check(disclosure.principalHash === scope.auditorPrincipalHash && same(disclosure.reader, scope.reader) &&
      disclosure.readerReadOnly === true && disclosure.readerAdministrative === false && disclosure.readerShared === false);
    validateGrant(disclosure.grant);
    const { observedAt, ...status } = await observe(readAuthority);
    check(same(status, { authorityDigest: approval.authorityDigest, epoch: scope.epoch, kind: KIND,
      artifactHash: scope.artifactHash, storageDigest: scope.storageDigest,
      expiresAt: scope.expiresAt, active: true, revoked: false, routeInactive: true,
      legacyWriterDenied: true, unsignedV3ConsumptionDenied: true, manualTransitionPending: true }));
    current();
    // For the private review surface only. Show effective reach instead of
    // asking the reviewer to approve an opaque digest or a code allowlist.
    const { scopes, effective } = disclosure.grant;
    return { mode: scope.grantMode, scopes, effective: Object.fromEntries(MODULES.map(name => {
      const { targetId, ...access } = effective[name];
      return [name, access];
    })) };
  }
  return Object.freeze({ scope, approval, current, confirm, bindDecision: intent => decisionAt(intent, current()),
    canonical });
}

// Expiry is a write deadline. A new, independently authenticated, revocable
// read may inspect only this committed seal after the writer is shut down.
// Never resolve the old writer or substitute its former active grant.
function createStagingPolicy(options) {
  const { readStagingAuthority, readCurrentContext, readCanonical } = options;
  const readers = [readStagingAuthority, readCurrentContext, readCanonical];
  check(readers.every(fn => typeof fn === "function") && new Set(readers).size === readers.length);
  const { scope, approval, validateGrant, decisionAt } = bindPins(options);
  let ticket;
  const { current, read, observe, canonical } = boundedReads(options, scope, () => ticket?.expiresAt ?? Infinity);
  async function fresh(reader) {
    const challenge = randomUUID();
    const { challenge: echoed, ...result } = await observe(() => reader(challenge));
    check(echoed === challenge);
    return result;
  }
  async function confirm(intent, { body, signature }) {
    decisionAt(intent, body.recordedAt);
    check(body.epoch === scope.epoch && body.recordedAt < body.expiresAt &&
      typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature));
    const { observedAt, archivedGrant, ...state } = await fresh(readStagingAuthority);
    const { issuedAt, expiresAt, committedAt, closedAt } = state;
    check([issuedAt, expiresAt, committedAt, closedAt].every(Number.isSafeInteger) &&
      body.recordedAt <= committedAt && committedAt < body.expiresAt && committedAt <= closedAt &&
      closedAt <= issuedAt && issuedAt <= observedAt && current() < expiresAt);
    validateGrant(archivedGrant);
    check(same(state, { kind: STAGING, principalHash: scope.auditorPrincipalHash, reader: scope.reader,
      authorityDigest: approval.authorityDigest, epoch: scope.epoch, storageDigest: scope.storageDigest,
      sealDigest: createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex"),
      issuedAt, expiresAt, committedAt, closedAt, active: true, revoked: false, readOnly: true,
      writerDisabled: true, routeInactive: true, unsignedV3ConsumptionDenied: true, manualTransitionPending: true }));
    ticket ??= state;
    check(same(ticket, state));
    current();
  }
  async function readContext() {
    check(ticket);
    const { reader, context } = await fresh(readCurrentContext);
    check(same(reader, scope.reader));
    return context;
  }
  return Object.freeze({ scope, current, read, confirm, readContext, canonical });
}

function bindTransport({ fetchImpl, resolveReader, resolveWriter }, policy) {
  check([fetchImpl, resolveReader, resolveWriter].every(fn => typeof fn === "function") &&
    resolveReader !== resolveWriter);
  function provider(resolve, expected) {
    return async () => {
      const { authorization, binding } = await withOperationTimeout(resolve, 5000);
      check(same(binding, expected));
      policy.current();
      return authorization;
    };
  }
  return Object.freeze({ fetchImpl, readAuthorizationProvider: provider(resolveReader, policy.scope.reader),
    writeAuthorizationProvider: provider(resolveWriter, policy.scope.writer) });
}

module.exports = { ACTION, KIND, WRITER, STAGING, TABLES, grantDigest, createPolicy, createStagingPolicy,
  bindTransport, requireReadyPreimage };
