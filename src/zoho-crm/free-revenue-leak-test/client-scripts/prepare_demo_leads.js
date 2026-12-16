/**
 * Admin-only CRM detail button for one synthetic Lead. Render the exact
 * approved ID privately. ZRC uses the operator's existing CRM session.
 * No record data, visit, token or navigation crosses the CRM boundary.
 */
(async function prepareDemo() {
  const id = "{{DEMO_LEAD_ID}}";
  const fields = ["Company", "Normal_Business_Hours", "Services_Handled", "Primary_Service_Area"];
  const options = ["Drain Cleaning", "Sewer Service", "Leak or Pipe Repair", "Water Heaters",
    "Fixtures & Faucets", "Sump Pumps", "Gas Line Service", "Commercial Plumbing", "Other"];
  const path = "/crm/v8/Leads/" + id;
  const query = "?fields=" + fields.concat(["Modified_Time", "Last_Name", "Converted__s",
    "Entry_Offer", "Free_Test_Contact_Consent", "Intake_Submission_ID"]).join(",");
  let failure = "Review unavailable. Check the approved test Lead and its current details. No update was sent.";

  function requireValue(ok) {
    if (!ok) throw new Error("Review unavailable");
  }

  function selected() {
    requireValue(/^[1-9]\d{9,29}$/.test(id) && $Page.module === "Leads" && $Page.record_id === id);
  }

  function single(response) {
    requireValue(response && response.status === 200 && response.data &&
      Array.isArray(response.data.data) && response.data.data.length === 1);
    return response.data.data[0];
  }

  function values(input) {
    requireValue(Array.isArray(input) && input.length === fields.length);
    const result = {};
    fields.forEach(function (key, index) {
      const v = input[index];
      if (key === "Services_Handled") {
        requireValue(Array.isArray(v) && v.length <= options.length && v.every(function (item, i) {
          return options.indexOf(item) >= 0 && v.indexOf(item) === i;
        }));
        result[key] = v.slice().sort();
      } else {
        const maximum = key === "Company" ? 200 : key === "Normal_Business_Hours" ? 120 : 2000;
        requireValue(typeof v === "string" && v === v.trim() && v.length <= maximum
          && !/[\x00-\x1f\x7f<>\ufffd\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(v));
        result[key] = v;
      }
    });
    requireValue(result.Company.length > 0);
    return result;
  }

  async function read() {
    selected();
    const row = single(await zrc.get(path + query));
    selected();
    requireValue(row.id === id && row.Last_Name === "Fixture RD277" && row.Converted__s === false
      && (row.$converted === undefined || row.$converted === false)
      && row.Entry_Offer === null && row.Free_Test_Contact_Consent === false && row.Intake_Submission_ID === null
      && typeof row.Modified_Time === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(row.Modified_Time)
      && Number.isFinite(Date.parse(row.Modified_Time)));
    return { time: row.Modified_Time, fields: values(fields.map(function (key) {
      if (row[key] !== null) return row[key];
      return key === "Services_Handled" ? [] : "";
    })) };
  }

  try {
    const before = await read();
    const data = before.fields;
    // A second popup failed on changed answers in CRM. This is the only
    // confirmation. Cancel, no changes and invalid changes never dispatch.
    failure = "Check the four business details. Keep existing values filled in. No update was sent.";
    const edits = ZDK.Client.getInput([
      { type: "textarea", label: "Company name", default_value: data.Company },
      { type: "text", label: "Normal business hours", default_value: data.Normal_Business_Hours },
      { type: "multiselectpicklist", label: "Services handled", default_value: data.Services_Handled.slice(),
        list_options: options.map(function (v) { return { actual_value: v, display_value: v }; }) },
      { type: "textarea", label: "Primary service area", default_value: data.Primary_Service_Area }
    ], "Prepare demo · Review changes to this Lead", "Save to Lead", "Cancel");
    if (!edits) return;
    const expected = values(edits);
    const patch = {};
    fields.forEach(function (key) {
      if (JSON.stringify(expected[key]) !== JSON.stringify(data[key])) {
        requireValue(expected[key].length > 0);
        patch[key] = expected[key];
      }
    });
    const changed = Object.keys(patch).length > 0;
    failure = "Could not verify the original Lead version. Refresh before reviewing. No update was sent.";
    const current = await read();
    requireValue(JSON.stringify(before) === JSON.stringify(current));
    if (changed) {
      selected();
      // One conditional request. Never resubmit after a timeout or a stale read.
      failure = "Save unconfirmed. Check the original Lead and its timeline before any further action.";
      patch.id = id;
      const result = single(await zrc.put(path, {
        data: [patch], trigger: [], skip_feature_execution: [{ name: "cadences" }]
      }, { headers: { "If-Unmodified-Since": before.time } }));
      requireValue(result.status === "success" && result.code === "SUCCESS" && result.details && result.details.id === id);
      const after = await read();
      requireValue(result.details.Modified_Time === after.time && Date.parse(after.time) > Date.parse(before.time)
        && JSON.stringify(after.fields) === JSON.stringify(expected));
    }
    ZDK.Client.showMessage(changed
      ? "Corrections verified. Refresh this Lead to see the saved details. No visit was started."
      : "Business details verified. No edits were needed. No visit was started.", { type: "success" });
  } catch (error) {
    ZDK.Client.showMessage(failure, { type: "error" });
  }
})();
