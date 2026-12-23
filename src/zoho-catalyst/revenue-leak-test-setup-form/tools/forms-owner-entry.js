"use strict";

// Offline boundary for the owner's Forms v1 Get form details and Search records
// responses. The transport belongs to the owner connection, never the webhook.
// https://www.zoho.com/forms/help/restapi/v1/forms/
// https://www.zoho.com/forms/help/restapi/v1/records/
const { createHmac } = require("node:crypto");
const { CLIENT_KEYS } = require("../functions/revenue_leak_test_setup_form/lib/form-contract");

const WIRE_FIELDS = Object.freeze(["submissionId", "prefillId", "configurationRevision", ...CLIENT_KEYS]);
const SYSTEM_FIELDS = ["ADDED_TIME", "MODIFIED_TIME"];
const validId = value => typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);

function requireEvidence(condition) {
  if (!condition) throw new Error("Forms owner evidence unavailable");
}

function instant(value) {
  requireEvidence(typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  const canonical = value.includes(".") ? value : value.slice(0, -1) + ".000Z";
  requireEvidence(Number.isFinite(ms) && new Date(ms).toISOString() === canonical);
  return ms;
}

function success(response) {
  requireEvidence(response?.status === "success" && response.code === "SUCCESS" &&
    response.data && Object.getPrototypeOf(response.data) === Object.prototype);
  return response.data;
}

// API names are a reviewed, private mapping from the exact form revision.
// Never guess them from labels, or let the incoming payload select a column.
function bindOwnerForm(config, pins) {
  const form = structuredClone(pins.nativeForm);
  const signature = pins.signatureField;
  requireEvidence(validId(form?.id) && validId(form.signatureId) &&
    form.formIdentityHash === config.formIdentityHash && form.version === config.form2FormVersion &&
    instant(form.modifiedTime) < config.oneDealProbe.start);
  const map = form.apiNames;
  requireEvidence(map && Object.getPrototypeOf(map) === Object.prototype &&
    Object.keys(map).length === WIRE_FIELDS.length && WIRE_FIELDS.every(key => Object.hasOwn(map, key)));
  const fields = [...WIRE_FIELDS.map(key => map[key]), signature, ...SYSTEM_FIELDS];
  requireEvidence(fields.every(name => typeof name === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(name) && !Object.hasOwn(Object.prototype, name)) &&
    new Set(["id", ...fields].map(name => name.toLowerCase())).size === fields.length + 1);

  function validateDetails(response) {
    const current = success(response).form;
    requireEvidence(current?.id === form.id && current.modified_time === form.modifiedTime &&
      current.skip_validation === false && Array.isArray(current.pages) && current.pages.length > 0);
    const controls = new Map();
    for (const page of current.pages) {
      requireEvidence(Array.isArray(page.fields));
      for (const field of page.fields) {
        requireEvidence(typeof field.api_name === "string" && !controls.has(field.api_name));
        controls.set(field.api_name, field);
      }
    }
    // Fail closed for a nested/subfield mapping until its actual owner-side
    // representation is established. An empty or inferred field is unsafe.
    const control = controls.get(signature);
    requireEvidence(WIRE_FIELDS.every(key => controls.has(map[key])) &&
      control?.id === form.signatureId && control.mandatory === true &&
      typeof control.type === "string" && control.type.toLowerCase() === "signature");
  }

  async function findByPrefill(reader, read, prefillId) {
    requireEvidence(typeof prefillId === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(prefillId));
    validateDetails(await read(() => reader.getForm(form.id)));
    // Filtering by signature, Unique ID or revision would hide a conflicting
    // second entry for this prefill. A second page is itself a conflict.
    const request = {
      search: { conditions: [{ api_name: map.prefillId, operator: "equals", value: prefillId }] },
      fields: [...fields], page: 1, limit: 2, status: "submitted",
    };
    const { records, info } = success(await read(() => reader.searchRecords(form.id, request)));
    // Save and Resume drafts can have a record ID. Require the owner response
    // to confirm the submitted partition before comparing entry evidence.
    requireEvidence(info && Object.getPrototypeOf(info) === Object.prototype &&
      Object.hasOwn(info, "status") && info.status === "submitted" &&
      info.page === 1 && info.limit === 2 && info.has_more === false &&
      Array.isArray(records) && records.length === 1);
    const row = records[0];
    requireEvidence(validId(row?.id) && Object.getPrototypeOf(row) === Object.prototype &&
      fields.every(key => Object.hasOwn(row, key)) && row[map.prefillId] === prefillId);
    const added = instant(row.ADDED_TIME);
    requireEvidence(added === instant(row.MODIFIED_TIME) && added >= config.oneDealProbe.start &&
      added < config.oneDealProbe.end);
    // Keep exactly the provider reference in the HMAC input. Never resolve it,
    // retrieve a file, pass it to the caller or include it in a receipt.
    const reference = row[signature];
    requireEvidence(typeof reference === "string" && reference.length <= 1024 &&
      /^\/[A-Za-z0-9_./-]+\.png$/i.test(reference) && !reference.includes("//") &&
      !reference.split("/").some(segment => segment === ".." || segment === "."));
    const signatureRefDigest = createHmac("sha256", config.workflowKeyMaterial)
      .update("sylvara.form2.native-reference.v1\0")
      .update(JSON.stringify([form.id, row.id, form.signatureId, reference])).digest("hex");
    const body = Object.fromEntries(WIRE_FIELDS.map(key => [key, row[map[key]]]));
    // Forms can return decision boxes as JSON booleans, while the saved webhook
    // sends literal lowercase strings. Never coerce arbitrary truthy values.
    for (const key of ["authorizedRepresentativeConfirmed", "testScopeAccepted"]) {
      if (typeof body[key] === "boolean") body[key] = String(body[key]);
    }
    return Object.freeze({ id: row.id, uniqueId: body.submissionId, body: structuredClone(body),
      signatureRefDigest, added, precisionMs: row.ADDED_TIME.includes(".") ? 1 : 1000 });
  }

  return Object.freeze({ id: form.id, modifiedTime: form.modifiedTime, signatureId: form.signatureId,
    validateDetails, findByPrefill });
}

module.exports = { bindOwnerForm };
