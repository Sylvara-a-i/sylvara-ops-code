"use strict";

const crypto = require("node:crypto");

const REPORT_SUMMARY_ACTION = "sync_report_summary";
const REPORT_SUMMARY_DOMAIN = "sylvara.crm-report-summary.v3";
const REPORT_SUMMARY_SCHEMA_VERSION = 3;
// The isolated report reader and the versioned CRM writer must agree on
// fields that remain untouched. This module has no CRM write dependencies.
const PROTECTED_FIELDS = Object.freeze([
  "Results_Review_At", "Subscription_Acceptance_Status", "Subscription_Accepted_At",
  "Subscription_Acceptance_Version", "Subscription_Start_Date", "Subscription_Status",
  "Billing_Customer_ID", "Billing_Subscription_ID", "Plan",
]);
const REPORT_SUMMARY_DOMAINS = Object.freeze({
  1: "sylvara.crm-report-summary.v1",
  2: "sylvara.crm-report-summary.v2",
  3: REPORT_SUMMARY_DOMAIN,
});
const HASH = /^[a-f0-9]{64}$/;
const RECORD_ID = /^[1-9][0-9]{7,29}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const END_REASONS = new Set([
  "Seven-Day Limit Reached", "Call Limit Reached", "Client Requested Stop",
  "Sylvara Stopped", "Technical Failure", "Converted Early", "Other",
]);
const SUMMARY_FIELDS = Object.freeze([
  "schemaVersion", "dealId", "deploymentId", "configurationVersion", "reportSchemaVersion",
  "callSetDigest", "testStatus", "testStartAt", "testEndAt", "testEndReason",
  "callTotalsReconciled", "callsCaptured", "qualifiedOpportunities",
  "existingCustomerCalls",
  "actualAverageCallDurationSeconds", "outOfAreaOrWrongFitCalls", "urgentRequests",
  "bookableOpportunities", "officeFollowUpCalls", "observedWorkflowFailures",
  "recommendedPaidCoverage", "expectedMonthlyConnectedMinutesMin",
  "expectedMonthlyConnectedMinutesMax", "dataConfidenceNotes",
]);
const REVISION_FIELDS = Object.freeze([...SUMMARY_FIELDS, "sourceVersions"]);

function sourceVersions(value) {
  if (!Array.isArray(value) || value.length > 100) fail("Report source versions are invalid");
  let previous = "";
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2
      || !/^c:[a-f0-9]{64}$/.test(entry[0]) || entry[0] <= previous
      || !Number.isSafeInteger(entry[1]) || entry[1] < 1) {
      fail("Report source versions are invalid");
    }
    previous = entry[0];
  }
  return value;
}

// A content hash is not a clock. Only a strict component-wise advance of the
// exact source snapshot can supersede an already confirmed terminal report.
function isNewerReport(previous, next) {
  if (previous.schemaVersion !== 3 || next.schemaVersion !== 3
    || !["dealId", "deploymentId", "configurationVersion", "reportSchemaVersion",
      "testStatus", "testStartAt", "testEndAt", "testEndReason"].every((key) => previous[key] === next[key])) {
    return false;
  }
  sourceVersions(previous.sourceVersions);
  sourceVersions(next.sourceVersions);
  const versions = new Map(next.sourceVersions);
  return previous.sourceVersions.every(([key, version]) => versions.get(key) >= version)
    && (next.sourceVersions.length > previous.sourceVersions.length
      || previous.sourceVersions.some(([key, version]) => versions.get(key) > version));
}

class ReportSummaryError extends Error {
  constructor(message, { ambiguous = false, publicCode = "lifecycle_state_invalid", status = 409 } = {}) {
    super(message);
    this.name = "ReportSummaryError";
    this.ambiguous = ambiguous;
    this.publicCode = publicCode;
    this.status = status;
  }
}

function fail(message, options) {
  throw new ReportSummaryError(message, options);
}

function hmac(secret, purpose, material, schemaVersion) {
  const domain = REPORT_SUMMARY_DOMAINS[schemaVersion];
  if (!domain) fail("CRM report summary schema is unsupported");
  return crypto.createHmac("sha256", secret)
    .update(`${domain}\0${purpose}\0${material}`)
    .digest("hex");
}

function canonicalSummary(summary) {
  const keys = summary && typeof summary === "object" && !Array.isArray(summary)
    ? Object.keys(summary) : [];
  const fields = summary?.schemaVersion === 3 ? REVISION_FIELDS : SUMMARY_FIELDS;
  if (keys.length !== fields.length
    || !fields.every((field, index) => keys[index] === field)) {
    fail("CRM report summary fields are invalid");
  }
  return JSON.stringify(fields.map((field) => [field, summary[field]]));
}

function count(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} is invalid`);
  return value;
}

function nullableNumber(value, name) {
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    fail(`${name} is invalid`);
  }
  return value;
}

function parseReportSummary(value) {
  let summary;
  try {
    summary = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    fail("CRM report summary payload is invalid");
  }
  canonicalSummary(summary);
  if (summary.schemaVersion === 3) {
    sourceVersions(summary.sourceVersions);
    if (summary.sourceVersions.length !== summary.callsCaptured
      || Buffer.byteLength(JSON.stringify(summary), "utf8") > 10000) {
      fail("Report source versions do not match the handled call count");
    }
  }
  if (!Number.isSafeInteger(summary.schemaVersion)
    || !Object.hasOwn(REPORT_SUMMARY_DOMAINS, summary.schemaVersion)
    || summary.reportSchemaVersion !== 2
    || !RECORD_ID.test(summary.dealId)
    || !IDENTIFIER.test(summary.deploymentId)
    || !IDENTIFIER.test(summary.configurationVersion)
    || !HASH.test(summary.callSetDigest)
    || !(summary.testStatus === "Completed" || (summary.schemaVersion === 3 && summary.testStatus === "Rolled Back"
      && new Set(["Client Requested Stop", "Sylvara Stopped", "Technical Failure", "Other"]).has(summary.testEndReason)))
    || !TIMESTAMP.test(summary.testStartAt)
    || !TIMESTAMP.test(summary.testEndAt)
    || Date.parse(summary.testEndAt) < Date.parse(summary.testStartAt)
    || !END_REASONS.has(summary.testEndReason)
    || summary.callTotalsReconciled !== true) fail("CRM report summary identity is invalid");
  for (const [name, candidate] of [
    ["callsCaptured", summary.callsCaptured],
    ["qualifiedOpportunities", summary.qualifiedOpportunities],
    ["existingCustomerCalls", summary.existingCustomerCalls],
    ["outOfAreaOrWrongFitCalls", summary.outOfAreaOrWrongFitCalls],
    ["urgentRequests", summary.urgentRequests],
  ]) count(candidate, name);
  if (summary.schemaVersion === 1) {
    count(summary.observedWorkflowFailures, "observedWorkflowFailures");
  } else if (summary.observedWorkflowFailures !== null) {
    count(summary.observedWorkflowFailures, "observedWorkflowFailures");
  }
  for (const [name, candidate] of [
    ["actualAverageCallDurationSeconds", summary.actualAverageCallDurationSeconds],
    ["bookableOpportunities", summary.bookableOpportunities],
    ["officeFollowUpCalls", summary.officeFollowUpCalls],
    ["expectedMonthlyConnectedMinutesMin", summary.expectedMonthlyConnectedMinutesMin],
    ["expectedMonthlyConnectedMinutesMax", summary.expectedMonthlyConnectedMinutesMax],
  ]) nullableNumber(candidate, name);
  const minutesMin = summary.expectedMonthlyConnectedMinutesMin;
  const minutesMax = summary.expectedMonthlyConnectedMinutesMax;
  if ((minutesMin === null) !== (minutesMax === null)
    || (minutesMin !== null && minutesMin > minutesMax)) {
    fail("Expected monthly connected-minute bounds are invalid");
  }
  if (summary.recommendedPaidCoverage !== null
    && !new Set(["After Hours Only", "No Answer / Overflow Only", "After Hours + Overflow"])
      .has(summary.recommendedPaidCoverage)) fail("Recommended paid coverage is invalid");
  if (typeof summary.dataConfidenceNotes !== "string"
    || !summary.dataConfidenceNotes || summary.dataConfidenceNotes.length > 2000
    || Buffer.byteLength(summary.dataConfidenceNotes, "utf8") > 2000
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(summary.dataConfidenceNotes)) {
    fail("CRM report confidence evidence is invalid");
  }
  return Object.freeze({ ...summary });
}

function reportSummaryOperationKey(config, summary) {
  const revisionDigest = hmac(
    config.analyticsPartitionSecret, "report-revision", canonicalSummary(summary),
    summary.schemaVersion,
  );
  const stable = [config.deploymentEnvironment, summary.dealId, summary.deploymentId,
    summary.configurationVersion, summary.reportSchemaVersion, summary.callSetDigest,
    revisionDigest, REPORT_SUMMARY_ACTION].join("\0");
  return hmac(config.analyticsPartitionSecret, "operation", stable, summary.schemaVersion);
}

function reportSummaryIdentity(config, summary) {
  const canonical = canonicalSummary(summary);
  const revisionDigest = hmac(
    config.analyticsPartitionSecret, "report-revision", canonical, summary.schemaVersion,
  );
  const stable = [config.deploymentEnvironment, summary.dealId, summary.deploymentId,
    summary.configurationVersion, summary.reportSchemaVersion, summary.callSetDigest,
    revisionDigest, REPORT_SUMMARY_ACTION].join("\0");
  return Object.freeze({
    operationKey: reportSummaryOperationKey(config, summary),
    reportRevisionDigest: revisionDigest,
    operationFingerprint: hmac(
      config.analyticsPartitionSecret,
      "fingerprint",
      `${stable}\0${canonical}`,
      summary.schemaVersion,
    ),
  });
}

function validateReportOperation(config, operation, dealId) {
  const summary = parseReportSummary(operation?.OPERATION_PAYLOAD_JSON);
  const identity = reportSummaryIdentity(config, summary);
  if (!operation || operation.OPERATION_KEY !== identity.operationKey
    || operation.OPERATION_FINGERPRINT !== identity.operationFingerprint
    || operation.ACTION !== REPORT_SUMMARY_ACTION
    || String(operation.CRM_DEAL_ID ?? "") !== dealId
    || summary.dealId !== dealId
    || operation.SOURCE_ENVIRONMENT !== config.deploymentEnvironment
    || !/^[a-f0-9]{40}$/.test(String(operation.SOURCE_REVISION ?? ""))) {
    fail("CRM report operation identity is invalid", {
      ambiguous: true, publicCode: "reconciliation_required", status: 503,
    });
  }
  return Object.freeze({ summary, identity });
}

// CRM DateTime fields persist at whole-second resolution; signed evidence does not.
function projectReportCrmDateTime(value) {
  if (typeof value !== "string" || !TIMESTAMP.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    fail("CRM report datetime is invalid");
  }
  return value.slice(0, 19) + "+00:00";
}
function crmSecond(value) {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return NaN;
  const local = Date.parse(match[1] + ".000Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== match[1]) return NaN;
  return Math.floor(Date.parse(value) / 1000);
}
function reportCrmPatchMatches(deal, patch) {
  return Object.entries(patch).every(([field, expected]) => (
    expected === null ? Object.hasOwn(deal, field) && deal[field] === null
      : ["Test_Start_At", "Test_End_At"].includes(field)
        ? crmSecond(deal[field]) === crmSecond(expected)
        : deal[field] === expected
  ));
}

function reportSummaryPatch(config, summary) {
  const boundedInteger = (value, mode = "round") => {
    if (value === null) return null;
    const normalized = mode === "floor" ? Math.floor(value)
      : mode === "ceil" ? Math.ceil(value) : Math.round(value);
    if (!Number.isSafeInteger(normalized) || normalized < 0 || normalized > 999999999) {
      fail("CRM report integer is outside the verified field bound");
    }
    return normalized;
  };
  const normalizedMinutesMin = boundedInteger(
    summary.expectedMonthlyConnectedMinutesMin, "floor",
  );
  const normalizedMinutesMax = boundedInteger(
    summary.expectedMonthlyConnectedMinutesMax, "ceil",
  );
  if ((normalizedMinutesMin === null) !== (normalizedMinutesMax === null)
    || (normalizedMinutesMin !== null && normalizedMinutesMin > normalizedMinutesMax)) {
    fail("Normalized monthly connected-minute bounds are invalid");
  }
  return Object.freeze({
    Test_Status: summary.testStatus === "Rolled Back" ? "Rolled Back" : config.testCompletedStatusValue,
    Test_Start_At: projectReportCrmDateTime(summary.testStartAt),
    Test_End_At: projectReportCrmDateTime(summary.testEndAt),
    Test_End_Reason: summary.testEndReason,
    Call_Totals_Reconciled: true,
    Test_Calls_Reaching_Route: boundedInteger(summary.callsCaptured),
    Test_Qualified_Opportunities: boundedInteger(summary.qualifiedOpportunities),
    Test_Existing_Customer_Calls: boundedInteger(summary.existingCustomerCalls),
    // The verified CRM fields are integers. Average duration uses nearest-second
    // rounding; range bounds round outward so normalization never narrows evidence.
    Test_Actual_Avg_Call_Duration_Seconds: boundedInteger(
      summary.actualAverageCallDurationSeconds,
    ),
    Test_Out_Of_Area_Or_Wrong_Fit_Calls: boundedInteger(summary.outOfAreaOrWrongFitCalls),
    Test_Urgent_Requests: boundedInteger(summary.urgentRequests),
    Test_Bookable_Opportunities: boundedInteger(summary.bookableOpportunities),
    Test_Office_Follow_Up_Calls: boundedInteger(summary.officeFollowUpCalls),
    // Null means the provider did not supply complete workflow-failure evidence;
    // clearing the field prevents CRM from turning unavailable evidence into zero.
    Test_Observed_Workflow_Failures: summary.observedWorkflowFailures === null
      ? null
      : `Observed workflow failure count: ${boundedInteger(summary.observedWorkflowFailures)}.`,
    Recommended_Paid_Coverage: summary.recommendedPaidCoverage,
    Expected_Monthly_Connected_Minutes_Min: normalizedMinutesMin,
    Expected_Monthly_Connected_Minutes_Max: normalizedMinutesMax,
    Test_Data_Confidence_Notes: summary.dataConfidenceNotes,
  });
}

module.exports = {
  REPORT_SUMMARY_ACTION,
  REPORT_SUMMARY_DOMAIN,
  REPORT_SUMMARY_DOMAINS,
  REPORT_SUMMARY_SCHEMA_VERSION,
  PROTECTED_FIELDS,
  SUMMARY_FIELDS,
  REVISION_FIELDS,
  ReportSummaryError,
  canonicalSummary,
  isNewerReport,
  parseReportSummary,
  reportSummaryIdentity,
  reportSummaryOperationKey,
  reportSummaryPatch,
  reportCrmPatchMatches,
  validateReportOperation,
};
