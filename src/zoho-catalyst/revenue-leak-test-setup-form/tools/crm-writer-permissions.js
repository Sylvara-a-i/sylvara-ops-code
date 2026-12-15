"use strict";

// Independent expected projection for the isolated reviewer's single Deal PUT.
const SETUP_FIELDS = Object.freeze([
  "Target_Start_Date", "No_Answer_Delay", "Forwarding_Administrator_Name", "Forwarding_Administrator_Mobile",
  "Approved_Fallback_Destination", "Approved_Fallback_Number", "Rollback_Contact_Name", "Rollback_Contact_Mobile",
  "Urgent_Call_Handling", "Existing_Customer_Call_Handling", "Alert_Recipient_Name", "Alert_Recipient_Email",
  "Authorized_Representative_Confirmed", "Test_Scope_Accepted", "Authority_Confirmed_At", "Test_Scope_Accepted_At",
  "Setup_Form_Submission_ID", "Setup_Form_Version", "Setup_Form_Submitted_At", "Setup_Access_Status",
  "Setup_Access_Issued_At", "Setup_Access_Verified_At", "Configuration_Version",
].sort());

// Offline exclusion check only. Profile flags come from the authorizer's
// profile metadata. Field rows use the same opaque profile ID throughout.
// No result establishes which records the authorizer can reach.
function screenDealWriter(snapshot) {
  const stop = reason => ({ authorized: false, reason });
  if (snapshot?.execution === "direct-function") return stop("ambient_admin");
  const { execution, module, profile, fields } = snapshot ?? {};
  if (execution !== "connection" || module !== "Deals" || typeof profile?.id !== "string" ||
    !profile.id.trim() || !Array.isArray(fields) || !fields.length) return stop("unknown_metadata");
  if (profile.administrator !== false || profile.editDeals !== true || profile.editAllDeals !== false) {
    return stop("profile_ineligible");
  }

  const seen = new Set();
  const writable = new Set();
  for (const field of fields) {
    const name = field?.api_name;
    if (typeof name !== "string" || !name.trim() || seen.has(name) ||
      typeof field.operation_type?.api_update !== "boolean" || typeof field.field_read_only !== "boolean" ||
      !Array.isArray(field.profiles)) return stop("unknown_metadata");
    seen.add(name);
    // read_only describes the metadata reader. allowed_permissions_to_update
    // describes configuration options. Neither grants this profile a write.
    const matches = field.profiles.filter(p => p?.id === profile.id);
    if (matches.length !== 1 || !["read_write", "read_only", "hidden"].includes(matches[0].permission_type)) {
      return stop("unknown_metadata");
    }
    if (field.operation_type.api_update && !field.field_read_only && matches[0].permission_type === "read_write") {
      writable.add(name);
    }
  }
  const missing = SETUP_FIELDS.filter(name => !writable.has(name));
  const outsideCount = [...writable].filter(name => !SETUP_FIELDS.includes(name)).length;
  return { ...stop(missing.length || outsideCount ? "field_mismatch" : "field_match_only"), missing, outsideCount };
}

module.exports = { SETUP_FIELDS, screenDealWriter };
