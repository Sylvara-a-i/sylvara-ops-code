'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { exact, records, reference } = require('./carrier-evidence');
const { isCurrentMonthlyPerformance } = require('./managed-office-review');
const { isReportAttemptBudget } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');

const instant = value => Number.isSafeInteger(value) && value >= 0;
const empty = Object.freeze({ sentAt: null, receivedAt: null, inspectedAt: null,
  deliveryAuthorized: false, resubmit: false });
const held = Object.freeze({ ...empty, status: 'reconciliation_required' });
const envelope = ['period', 'source', 'observedAt', 'validUntil', 'access', 'complete', 'records'];
const binding = ['revision', 'documentRef', 'fileDigest', 'recipientRef'];

function check(ok) {
  if (!ok) throw new Error('Monthly delivery evidence unavailable.');
}

// Only the period is a lookup key. The private file, exact recipient, message
// and artifact identity must come back independently from each source.
function observation(page, period, source, since, now) {
  check(exact(page, envelope) && page.source === source && page.access === 'approved' && page.complete === true
    && instant(page.observedAt) && since <= page.observedAt && page.observedAt <= now
    && instant(page.validUntil) && now < page.validUntil
    && exact(page.period, Object.keys(period)) && exact(page.period.scope, Object.keys(period.scope))
    && same(page.period, period));
  const required = source === 'approved_recipient' || source === 'private_document';
  const [row] = records(page.records, 1, required ? 1 : 0);
  if (!page.records.length) return null;
  if (source === 'approved_recipient') {
    // A misdirected file, notification and receipt can agree perfectly.
    // Check the office's independent approval for this destination first.
    check(exact(row, ['destinationId', 'recipientRef', 'approvalRef', 'approvedAt', 'purpose', 'status'])
      && row.destinationId === period.reportDestinationId && row.purpose === 'monthly_performance_report'
      && row.status === 'approved' && reference(row.recipientRef) && reference(row.approvalRef)
      && instant(row.approvedAt) && row.approvedAt <= page.observedAt);
    return Object.freeze({ ...row });
  }
  const message = source === 'provider_send' || source === 'recipient_inbox';
  check(exact(row, [...binding, 'at', 'status', ...(message ? ['messageRef'] : [])])
    && binding.every(name => reference(row[name])) && (!message || reference(row.messageRef))
    && instant(row.at) && row.at >= period.endAt && row.at <= page.observedAt);
  return Object.freeze({ ...row });
}

function reconcile(document, sent, receipt, inspection, revision) {
  check(document.revision === revision && document.status === 'private_verified');
  for (const row of [sent, receipt, inspection]) {
    if (row) check(binding.every(name => row[name] === document[name]) && row.at >= document.at);
  }
  // A provider acknowledgment alone is not a sent message. A verified
  // owner review of the private document need not come through an inbox.
  if (sent) check(sent.status === 'sent');
  if (receipt) check(receipt.status === 'received' && sent && sent.messageRef === receipt.messageRef
    && sent.at <= receipt.at);
  if (inspection) check(inspection.status === 'owner_inspected');
  return Object.freeze({ ...empty, status: receipt && inspection ? 'matched' : 'incomplete',
    revision, sentAt: sent?.at ?? null, receivedAt: receipt?.at ?? null, inspectedAt: inspection?.at ?? null });
}

/** Read existing private reporting evidence only. A missing or ambiguous
 * record never permits creating, delivering or replaying a report.
 */
async function reviewMonthlyDelivery(options) {
  try {
    check(exact(options, ['report', 'readRecipient', 'readDocument', 'readSend', 'readReceipt',
      'readInspection', 'budget', 'now']));
    const { report, readRecipient, readDocument, readSend, readReceipt, readInspection, budget, now } = options;
    const readers = [readRecipient, readDocument, readSend, readReceipt, readInspection];
    check(isReportAttemptBudget(budget) && typeof now === 'function'
      && readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length);
    let last = 0, expiry = Infinity;
    function clock() {
      budget.assertActive();
      const at = now();
      check(instant(at) && last <= at && at < expiry);
      return (last = at);
    }
    async function read(source, reader, resource = 'source_read') {
      const since = clock();
      budget.consume(resource);
      const { signal } = budget;
      let cancel;
      try {
        const aborted = new Promise((_, reject) => {
          cancel = () => reject(new Error('Read expired.'));
          signal.addEventListener('abort', cancel, { once: true });
        });
        signal.throwIfAborted();
        const pending = source === 'office' ? isCurrentMonthlyPerformance(report) : reader(report.period, signal);
        const page = await Promise.race([pending, aborted]);
        if (source === 'office') {
          check(page === true && report.summary.asOf <= clock());
          return;
        }
        const row = observation(page, report.period, source, since, clock());
        expiry = Math.min(expiry, page.validUntil);
        if (source === 'private_document') check(row.revision === report.revision && row.status === 'private_verified');
        return row;
      } finally { signal.removeEventListener('abort', cancel); }
    }

    await read('office');
    const recipient = await read('approved_recipient', readRecipient);
    const document = await read('private_document', readDocument, 'workdrive_read');
    check(document.recipientRef === recipient.recipientRef && document.at >= recipient.approvedAt);
    const sent = await read('provider_send', readSend, 'report_run_read');
    const receipt = await read('recipient_inbox', readReceipt);
    const inspection = await read('owner_review', readInspection);
    const result = reconcile(document, sent, receipt, inspection, report.revision);
    // A correction, revocation or changed receipt during a slow inspection
    // invalidates the whole comparison, even if the monthly counts match.
    check(same(sent, await read('provider_send', readSend, 'report_run_read')));
    check(same(receipt, await read('recipient_inbox', readReceipt)));
    check(same(inspection, await read('owner_review', readInspection)));
    check(same(document, await read('private_document', readDocument, 'workdrive_read')));
    check(same(recipient, await read('approved_recipient', readRecipient)));
    await read('office');
    clock();
    return result;
  } catch { return held; }
}

module.exports = { reviewMonthlyDelivery };
