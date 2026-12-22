"use strict";

// Private composition only. A historical signature proves the original
// scope. It grants no new write, control action or access to the line.
const { createHash } = require("node:crypto");
const { createClaimReview } = require("./private-telnyx-claim");
const { verifyAssistedConversion } = require("./private-voice-evidence");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const sha = value => createHash("sha256").update(value).digest("hex");
function held() { throw new Error("Original report relationship unavailable"); }

/** Use the original signed claim archive and the restricted assisted readers.
 * Never use the pre-staging inventory check after a successor was installed.
 * The Scheduled reader independently checks both physical rows instead.
 */
function createTelnyxReportOriginReader(options, host, access, archive) {
  try {
    const { queryAssistedForm1, conversionReader, now = Date.now } = options;
    const bound = structuredClone({ config: options.config, command: options.command, pinned: options.pinned });
    const { config, pinned: scope } = bound;
    const original = structuredClone(archive);
    const claim = createClaimReview({ ...bound, now }, host, access, original);
    const claimRef = sha(JSON.stringify([claim.rowId, claim.signatureHash, claim.createdAt,
      claim.proposal, original.ticket.attempt]));
    const cutoff = Date.parse(claim.createdAt);
    if (typeof queryAssistedForm1 !== "function" || typeof conversionReader?.readConversion !== "function"
        || !Number.isSafeInteger(config.platformTimeoutMs) || config.platformTimeoutMs < 1
        || config.platformTimeoutMs > 5000 || !Number.isSafeInteger(cutoff)) held();
    const readConversion = conversionReader.readConversion.bind(conversionReader);
    return Object.freeze({ claimRef, async read({ signal, assertActive }) {
      try {
        function current() {
          if (signal.aborted) held();
          assertActive();
          return now();
        }
        const read = async operation => {
          current();
          const result = await withOperationTimeout(() => { current(); return operation(); }, config.platformTimeoutMs);
          current();
          return result;
        };
        // Reuse the exact Form 1 receipt digest and native conversion checks
        // from signed Form 2 preparation. The later observation time is not
        // part of the immutable relationship.
        await verifyAssistedConversion({ config,
          queryAssistedForm1: sql => { current(); return queryAssistedForm1(sql); },
          conversionReader: { readConversion: id => { current(); return readConversion(id); } },
        }, { scope, current }, read, cutoff);
        current();
        return Object.freeze({ originalLeadId: scope.leadId, accountId: scope.accountId, contactId: scope.contactId,
          journeyId: scope.journeyId, dealId: scope.dealId, convertedAt: scope.convertedAt });
      } catch { held(); }
    } });
  } catch { held(); }
}

module.exports = { createTelnyxReportOriginReader };
