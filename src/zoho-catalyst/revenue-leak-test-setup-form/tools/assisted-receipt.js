"use strict";

const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");

// Use the same projection before Issue and in the independent reader.
// Include the original claim owner without loading the private writer.
function assistedForm1Digest(row, material) {
  const { FIELDS, TABLE } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");
  const receipt = Object.fromEntries(FIELDS.map(name => {
    if (!Object.hasOwn(row, name)) throw new Error("Private staging evidence unavailable");
    return [name, row[name]];
  }));
  return fingerprintSnapshot({ domain: "form2-assisted-receipt-v1", table: TABLE, receipt }, material);
}

module.exports = { assistedForm1Digest };
