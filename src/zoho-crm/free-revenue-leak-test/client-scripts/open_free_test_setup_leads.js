/**
 * Owning workflow: CRM record-bound assisted Form 1 launch.
 * Trigger: Administrator-restricted Leads `Start Free-Test Request` Client Script button.
 * Security: The server-side CRM function validates the Catalyst response. This
 * browser boundary independently validates its versioned result and exact URL
 * grammar before using Zoho's supported external-navigation API.
 * Failure: Give stage-specific guidance without retrying or exposing the link.
 */

const expectedModule = "Leads";
const functionApiName = "open_free_test_setup_zdk";
const accessUrlPrefix = "{{FORM1_ACCESS_PUBLIC_URL}}#journeyToken=";
const recordIdPattern = /^[1-9][0-9]{9,29}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const afterRequest = "Check open tabs and reconcile the original Lead. Do not request another link.";
let failureMessage = "No link was requested. Reopen the intended Lead and check CRM navigation.";
let loaderVisible = false;
let acceptedAccessUrl = "";
let recordId = "";

// CRM can change the selected record during a loader or issuer call.
// Discard a mismatched result even if the original Lead is selected again.
function requireLaunchContext() {
  if (
    typeof $Page.module !== "string" || $Page.module.trim() !== expectedModule ||
    typeof $Page.record_id !== "string" || $Page.record_id.trim() !== recordId ||
    typeof $Client.openURL !== "function"
  ) {
    throw new Error("invalid_page_context");
  }
}

function requireIssuer() {
  requireLaunchContext();
  if (typeof ZDK.Apps.CRM.Functions.execute !== "function") {
    throw new Error("invalid_issuer_context");
  }
}

try {
  recordId = typeof $Page.record_id === "string" ? $Page.record_id.trim() : "";
  if (!recordIdPattern.test(recordId)) {
    throw new Error("invalid_lead");
  }
  requireIssuer();

  // The CRM Lead button binds both named inputs from a Map. A plain object
  // reached Deluge with both values empty during the synthetic check.
  const parameters = new Map(Object.entries({
    record_id: recordId,
    crm_module: expectedModule,
  }));
  ZDK.Client.showLoader({
    type: "page",
    template: "spinner",
    message: "Opening Free-Test Request...",
  });
  loaderVisible = true;

  requireIssuer();
  // The server can issue a link even if the call throws or returns an unusable response.
  failureMessage = "A link may have been issued. " + afterRequest;
  const response = ZDK.Apps.CRM.Functions.execute(functionApiName, parameters);
  requireLaunchContext();
  if (
    response === null ||
    typeof response !== "object" ||
    response.code !== "success" ||
    response.details === null ||
    typeof response.details !== "object" ||
    (Object.prototype.hasOwnProperty.call(response.details, "output_type") &&
      response.details.output_type !== "string") ||
    typeof response.details.output !== "string" ||
    response.details.output.length === 0 ||
    response.details.output.length > 4096
  ) {
    throw new Error("invalid_function_response");
  }

  const envelope = JSON.parse(response.details.output);
  const envelopeKeys = Object.keys(envelope).sort();
  if (
    envelope === null ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    JSON.stringify(envelopeKeys) !==
      JSON.stringify(["accessUrl", "ok", "schemaVersion"]) ||
    envelope.schemaVersion !== "crm-launch-v1" ||
    envelope.ok !== true ||
    typeof envelope.accessUrl !== "string"
  ) {
    throw new Error("invalid_navigation_envelope");
  }

  const accessUrl = envelope.accessUrl;
  const token = accessUrl.slice(accessUrlPrefix.length);
  if (
    accessUrl.length !== accessUrlPrefix.length + 43 ||
    !accessUrl.startsWith(accessUrlPrefix) ||
    accessUrl.includes("?") ||
    accessUrl.includes("&") ||
    /\s/.test(accessUrl) ||
    accessUrl.includes(recordId) ||
    !tokenPattern.test(token)
  ) {
    throw new Error("invalid_access_url");
  }

  failureMessage = "Link issued. Opening the form is unconfirmed. " + afterRequest;
  acceptedAccessUrl = accessUrl;
} catch (error) {
  acceptedAccessUrl = "";
} finally {
  if (loaderVisible) {
    try {
      ZDK.Client.hideLoader();
    } catch (error) {
      acceptedAccessUrl = "";
    }
  }
}

if (acceptedAccessUrl !== "") {
  try {
    requireLaunchContext();
    $Client.openURL(acceptedAccessUrl);
  } catch (error) {
    acceptedAccessUrl = "";
  }
}

if (acceptedAccessUrl === "") {
  ZDK.Client.showMessage(failureMessage, { type: "error" });
}
