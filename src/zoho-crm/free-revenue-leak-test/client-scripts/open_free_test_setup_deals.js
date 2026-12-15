/**
 * Owning workflow: CRM record-bound Form 2 setup-access issuance.
 * Trigger: Administrator-restricted Deals `Open Free-Test Setup` Client Script button.
 * Security: The server-side CRM function performs the authoritative Deal reads,
 * guarded initialization, Catalyst request, and response checks. This browser
 * boundary independently validates its result before external navigation.
 * Recovery: Only an operator can reopen a validated link in this invocation.
 */

const expectedModule = "Deals";
const functionApiName = "issue_revenue_leak_test_setup_zdk";
const accessUrlPrefix = "{{FORM2_ACCESS_PUBLIC_URL}}#setupToken=";
const recordIdPattern = /^[1-9][0-9]{9,29}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

function validatedAccessUrl(response, recordId) {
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
  if (
    envelope === null ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    JSON.stringify(Object.keys(envelope).sort()) !==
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

  return accessUrl;
}

let recoveryMessage =
  "No link was requested. Reopen the intended Deal in CRM, then tap Open Free-Test Setup.";
try {
  const moduleApiName = typeof $Page.module === "string" ? $Page.module.trim() : "";
  const recordId = typeof $Page.record_id === "string" ? $Page.record_id.trim() : "";
  if (moduleApiName !== expectedModule || !recordIdPattern.test(recordId)) {
    throw new Error("invalid_page_context");
  }
  if (typeof $Client.openURL !== "function" || typeof ZDK.Apps.CRM.Functions.execute !== "function") {
    throw new Error("launcher_unavailable");
  }

  // ZDK requires a plain JSON object to pass the Deal ID to the CRM function.
  const parameters = {
    deal_id: recordId,
  };
  ZDK.Client.showLoader({
    type: "page",
    template: "spinner",
    message: "Preparing secure Free-Test Setup access...",
  });
  let issuedUrl;
  try {
    // A thrown call or unusable reply cannot rule out an already-issued link.
    recoveryMessage =
      "Link issuance is unconfirmed. Stay on this Deal and ask an admin to check Setup Access Status and Setup Access Issued At before retrying.";
    const response = ZDK.Apps.CRM.Functions.execute(functionApiName, parameters);
    issuedUrl = validatedAccessUrl(response, recordId);
    recoveryMessage =
      "A link was issued. Check your open tabs for Free-Test Setup. If it is missing, ask an admin for help with this Deal. Do not request another link.";
  } finally {
    ZDK.Client.hideLoader();
  }

  const openIssuedLink = () => $Client.openURL(issuedUrl);
  try {
    openIssuedLink();
  } catch (error) {
    const reopen = ZDK.Client.showConfirmation(
      "A link was issued for this Deal. Use the Free-Test Setup tab if it opened, or open the same link here.",
      "Open same link",
      "Stay on Deal",
    );
    if (reopen === true) openIssuedLink();
  }
} catch (error) {
  ZDK.Client.showMessage(recoveryMessage, { type: "error" });
}
