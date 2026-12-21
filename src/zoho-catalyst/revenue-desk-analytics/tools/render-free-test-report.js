'use strict';

// Local review drafts only. Never send, import, initialize a provider, or render
// raw input objects: the existing report builder must reconcile the evidence first.
const fs = require('node:fs');
const path = require('node:path');
const { buildFreeTestReport } = require('./build-free-test-report');

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const TITLE = '7-Day Revenue Leak Test';
const DRAFT = 'Draft — Operator review only — Not for delivery';
const CLIENT_DRAFT_RENDERER_VERSION = 'free-test-client-v6';
const COVERAGE = Object.freeze({
  after_hours_only: 'After-hours only', no_answer_overflow_only: 'No-answer / overflow only',
  after_hours_and_overflow: 'After-hours and overflow',
});
const NOTIFICATION_LABELS = Object.freeze({
  Pending: 'Pending — not yet attempted', Sending: 'Sending — outcome unresolved',
  RetryRequired: 'Retry required — bounded retry pending',
  DryRunRecorded: 'Dry run recorded — nothing sent', Sent: 'Provider accepted — inbox delivery not verified',
  Ambiguous: 'Ambiguous — reconcile before any resend',
  ReconciliationRequired: 'Reconciliation required — operator review',
  Succeeded: 'Legacy succeeded state — delivery not verified',
  TerminalFailure: 'Terminal failure — automatic retries stopped',
});

function fail(code) { const error = new Error(code); error.code = code; throw error; }

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

const available = (value) => value !== null && value !== undefined;
const text = (value) => available(value) ? String(value) : 'Not available';
const count = (value) => available(value) ? String(value) : 'Not available';
const percent = (value) => available(value) ? `${value}%` : 'Not available';
const amount = (value, currency) => available(value) && currency === 'USD'
  ? opportunityAmount(value, currency) : 'Not available';
const instant = (value) => available(value) ? `${value.replace('T', ' ').replace('.000Z', '').replace(/Z$/, '')} UTC` : 'Not available';
const titleCase = (value) => available(value)
  ? value.split('_').map((word) => word[0].toUpperCase() + word.slice(1)).join(' ') : 'Not available';

function table(caption, headers, rows) {
  return `<table><caption>${escapeHtml(caption)}</caption><thead><tr>${headers.map((header) =>
    `<th scope="col">${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) =>
    `<tr><th scope="row">${escapeHtml(row[0])}</th>${row.slice(1).map((value) =>
      `<td>${escapeHtml(text(value))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function renderCallDetails(details) {
  if (!details) return '';
  const unknown = (value) => value === null || value === undefined ? 'Unknown' : value;
  const notification = (value) => {
    if (!value) return 'Unknown';
    const key = Object.keys(NOTIFICATION_LABELS).find((state) =>
      state.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() === value);
    return key === 'DryRunRecorded' ? 'Preview Only — Not Sent' : NOTIFICATION_LABELS[key] || 'Unknown';
  };
  return `<section aria-labelledby="call-detail"><h2 id="call-detail">Individual call details</h2>
<p>References apply to this draft only. Each record is one observed call, not necessarily a distinct job. Unknown means evidence is unavailable. An alert accepted by the provider is not proof of inbox receipt or completed office work.</p>
${details.length === 0 ? '<p>No observed calls in the reconciled test.</p>' : details.map((call) =>
    `<section class="call-detail">${table(`${call.callReference} — Call record`, ['Detail', 'Observed evidence'], [
      ['Date/time (UTC)', instant(call.startedAtUtc)],
      ['Connection', call.connected ? 'Connected' : 'Unconnected / unhandled attempt'],
      ['Approved route', COVERAGE[call.route] || 'Unknown'],
      ['Observed trigger', call.trigger === 'AfterHours' ? 'After Hours'
        : call.trigger === 'NoAnswerOverflow' ? 'No Answer / Overflow' : unknown(call.trigger)],
      ['Caller request', call.contentWithheld ? 'Withheld — sensitive-data minimization' : unknown(call.callerIntent)],
      ['Issue summary', call.contentWithheld ? 'Withheld — sensitive-data minimization' : unknown(call.issueSummary)],
      ['Outcome', titleCase(call.outcome)], ['Urgency', call.urgency === null ? 'Unknown' : titleCase(call.urgency)],
      ...(Object.hasOwn(call, 'callbackRequested') ? [['Callback requested', call.callbackRequested ? 'Yes' : 'No']] : []),
      ['Flagged for Office Follow-Up', call.officeFollowUpRequired === null ? 'Unknown' : call.officeFollowUpRequired ? 'Yes' : 'No'],
      ['Office alert', call.providerAccepted === true ? 'Provider accepted' : notification(call.notificationState)],
      ['Inbox Receipt', call.inboxDelivery === true ? 'Verified' : 'Unknown'],
      ['Office Acknowledgment', call.businessAcknowledgment === true ? 'Verified' : 'Unknown'],
      ['Completed Follow-Up', unknown(call.completedFollowUp)],
    ])}</section>`).join('')}</section>`;
}

function opportunityAmount(value, currency) {
  if (value === null || currency === null) return 'Unknown';
  if (!Number.isSafeInteger(value) || value < 0
    || !Intl.supportedValuesOf('currency').includes(currency)) fail('REPORT_VALUE_CURRENCY_UNSUPPORTED');
  const digits = new Intl.NumberFormat('en-US', { style: 'currency', currency })
    .resolvedOptions().maximumFractionDigits;
  // Integer minor units remain exact even near Number.MAX_SAFE_INTEGER. The
  // currency owns the scale: JPY has no decimal places, while KWD has three.
  const scale = 10n ** BigInt(digits);
  const units = BigInt(value);
  const fraction = units % scale;
  // CLDR's symbol display disambiguates dollars (for example CA$ and A$).
  // Format the whole integer as BigInt, then substitute exact minor units;
  // converting to a floating Number would round large documented valuations.
  const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency,
    currencyDisplay: 'symbol', minimumFractionDigits: fraction ? digits : 0,
    maximumFractionDigits: digits });
  return formatter.formatToParts(units / scale).map(part => part.type === 'fraction'
    ? String(fraction).padStart(digits, '0') : part.value).join('').replace(/\u00a0/g, ' ');
}

function renderOpportunitySummary(value) {
  if (!value) return '';
  return `<section class="value-summary" aria-labelledby="value-summary"><h2 id="value-summary">${escapeHtml(value.label)}${value.status === 'partial' ? ' — Partial coverage' : ''}</h2>
${value.subtotals.length ? value.subtotals.map((subtotal) =>
    `<p class="value-subtotal"><strong>${escapeHtml(opportunityAmount(subtotal.amountMinorUnits, subtotal.currency))}${value.status === 'partial' ? ' — Partial Subtotal' : ''}</strong> · ${subtotal.valuedGroupCount} valued group(s)</p>`).join('')
    : '<p><strong>Unknown</strong> — no applicable documented value is available.</p>'}
<p>Valued groups: ${value.valuedGroupCount} · Unknown / incomplete groups excluded: ${value.unknownGroupCount} · Potential new-job calls not yet grouped: ${value.ungroupedQualifiedCallCount}.</p>
<p>Each reviewed group is counted once. Currencies are kept separate. This is an estimate, not revenue; unknown values are excluded, not treated as zero.</p></section>`;
}

function renderOpportunityValue(value, callDetails) {
  if (!value) return '';
  const basisLabels = { contractor_known_job: 'Contractor-documented known job value',
    contractor_average_job: 'Contractor-documented applicable average job value' };
  const unknownLabels = { group_review_incomplete: 'Unknown — group review incomplete',
    value_not_available: 'Unknown — documented value unavailable' };
  // Descriptions are verbatim, minimized summaries from the already joined
  // member calls. A renderer must not invent a new job description or grouping.
  const calls = new Map(callDetails.map((call) => [call.callReference, call]));
  const description = (group) => [...new Set(group.callReferences.map((reference) => {
    const call = calls.get(reference);
    return call.contentWithheld ? 'Withheld — sensitive-data minimization' : call.issueSummary ?? 'Unknown';
  }))].join(' / ');
  return `<section class="opportunity-section" aria-labelledby="opportunity-value"><h2 id="opportunity-value">${escapeHtml(value.label)}</h2>
<p>This estimate counts each explicitly reviewed opportunity group once, even when it contains repeat calls. It uses a documented contractor known-job value first, otherwise a documented applicable contractor average. No generic price or assumed close rate is used.</p>
${value.status === 'not_available' ? '<p>Unknown — no reviewed opportunity group has an applicable documented value. No monetary zero has been inferred.</p>'
    : `<p>${value.status === 'partial' ? 'Partial coverage — the amounts below are documented subtotals, not a complete test value.'
      : 'All qualifying calls are grouped and valued for this review. The amounts remain estimates, not revenue.'}</p>`}
${value.groups.length ? `<div class="opportunity-groups">${table('Opportunity groups — document-local call references',
    ['Group / request summary', 'Related calls', 'Value basis', 'Estimated value'], value.groups.map((group) => [
      `${group.groupReference} — ${description(group)}`, group.callReferences.join(', '),
      basisLabels[group.basisType] || unknownLabels[group.unknownReason],
      opportunityAmount(group.amountMinorUnits, group.currency),
    ]))}</div>` : '<p>No explicit opportunity groups are recorded. The individual calls below are preserved; distinct calls have not been assumed to be distinct jobs.</p>'}
<div class="summary-section"><h3>Value limitations</h3><p>${escapeHtml(value.limitation)}</p><p>Method version ${escapeHtml(value.methodVersion)}. Grouping and value applicability are reviewed as part of the results review; this report does not approve a workflow or trigger follow-up.</p></div></section>`;
}

// Presentation-only projection of the same reconciled result. Never accept raw
// names, IDs or supplemental totals here: the minimized source has no approved
// business display name. That delivery prerequisite stays visibly unresolved.
function renderClientSummary(report, { now, synthetic }) {
  const during = report.duringTest;
  const opportunities = during.callMix.find((group) => group.category === 'new_job_opportunities').calls;
  const needsReview = during.callMix.find((group) => group.category === 'needs_review').calls;
  const notes = [];
  if (!report.evidence.analysisComplete) notes.push('Call analysis is incomplete. Some classifications or flags may change after review.');
  if (needsReview > 0) notes.push(`${needsReview} connected call(s) are incomplete or need review; do not treat them as confirmed opportunities.`);
  const configurationFailures = during.outcomeDetail.find((item) => item.outcome === 'configuration_failure').calls;
  if (configurationFailures > 0) notes.push(`${configurationFailures} call(s) ended with a setup failure. Review those requests before relying on the results.`);
  if (during.observedWorkflowFailures === null) notes.push('The total number of workflow failures is not available; this does not mean zero failures.');
  else if (during.observedWorkflowFailures > 0) notes.push(`${during.observedWorkflowFailures} call(s) had a recorded workflow failure. These may overlap the calls needing review.`);
  if (during.unhandledAttempts > 0) notes.push(`${during.unhandledAttempts} unconnected or unhandled attempt(s) are excluded from Calls Handled.`);
  if (during.inFlightOvershoot > 0) notes.push(`${during.inFlightOvershoot} already-admitted call(s) finished above the ${during.callLimit}-call limit and are included in the total.`);
  else if (during.inFlightOvershoot === null) notes.push('Evidence of calls finishing above the limit is not available.');

  // Preserve each existing state count, without calculating a second alert
  // total or implying that provider acceptance proves delivery or human work.
  const alertNotes = {
    Pending: 'office alert(s) were waiting to be sent',
    Sending: 'office alert(s) had an unconfirmed send outcome',
    RetryRequired: 'office alert(s) required delivery recovery',
    DryRunRecorded: 'office alert(s) were preview-only; nothing was sent for those calls',
    Sent: 'office alert(s) were accepted by the mail provider; inbox receipt is not verified',
    Ambiguous: 'office alert(s) had an uncertain outcome; check before any resend',
    ReconciliationRequired: 'office alert(s) needed operator investigation',
    Succeeded: 'office alert(s) had a legacy success status without verified delivery',
    TerminalFailure: 'office alert(s) failed; operator follow-up is required',
  };
  for (const { state, calls } of during.handoff.notificationStates) {
    if (calls > 0) notes.push(`${calls} ${alertNotes[state]}.`);
  }
  const office = require('./report-packet-layout').officeEvidence(during.handoff);
  if (office) {
    notes.push(office);
  } else if (during.handoff.missingNotificationEvidenceCalls > 0) {
    notes.push(`Office-alert evidence is not available for ${during.handoff.missingNotificationEvidenceCalls} call(s).`);
  }
  if (!office && during.callsCaptured > 0) notes.push('Inbox receipt, office acknowledgment and completed callbacks are not verified by this report.');
  const baseline = report.beforeTest.values
    ? 'Pre-test context is not a like-for-like comparison. These results do not establish measured improvement.'
    : 'No pre-test baseline is available, so improvement over previous call handling cannot be measured.';
  const interpretation = during.callsCaptured === 0
    ? 'No connected calls were captured on this test route. There is no observed call sample from which to judge demand.'
    : `${opportunities} of ${during.callsCaptured} connected calls were classified as potential new-job calls. This describes requests, not unique customers, confirmed appointments, jobs or revenue.`;
  const stopReasons = {
    seven_day_limit_reached: 'Seven-day limit reached',
    call_limit_reached: 'Call limit reached; not necessarily seven completed days',
    client_requested_stop: 'Stopped at the business’s request',
    sylvara_stopped: 'Stopped by Sylvara', technical_failure: 'Stopped because of a technical failure',
    converted_early: 'Ended early', other: 'Other recorded reason; review with Sylvara',
  };
  const metric = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(count(value))}</dd></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${TITLE} — Client Summary Draft</title><style>
@page { size: Letter; margin: .80in 1in .78in;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
  @top-left { content: "Sylvara | 7-Day Revenue Leak Test"; font-size: 9pt; }
  @top-right { content: "${synthetic ? 'Synthetic draft — No live calls' : 'Draft — Not for delivery'}"; font-size: 9pt; }
  @bottom-left { content: "Draft — Not for delivery | Rev. ${new Date(now).toISOString().slice(0, 10)}"; font-size: 9pt; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font-size: 9pt; }
}
* { box-sizing: border-box; }
body { margin: 0 auto; padding: .4in; max-width: 8.5in; color: #161616; background: white;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; font-size: 10pt; line-height: 1.25; }
h1 { font-size: 18pt; margin: 8pt 0; } h2 { font-size: 12pt; margin: 12pt 0 5pt; }
h1, h2, h3, caption { break-after: avoid; } p, li { orphans: 3; widows: 3; }
p { margin: 0 0 5pt; } header { border-bottom: 2px solid; padding-bottom: 8pt; }
.status { font-size: 9pt; font-weight: bold; } .synthetic { border: 2px solid; padding: 6pt; font-weight: bold; }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10pt; margin: 12pt 0; break-inside: avoid; }
.metrics div { display: grid; grid-template-rows: 1fr auto; border-bottom: 1px solid #777; padding-bottom: 6pt; } dt { font-size: 10pt; } dd { margin: 4pt 0 0; font-size: 22pt; font-weight: bold; }
.summary-overview, .value-summary, .summary-section, .opportunity-section, .opportunity-groups { break-inside: avoid; }
/* Keep the full introduction intact and with the first record when it fits. */
#call-detail { page-break-after: avoid; }
#call-detail + p { break-inside: avoid; page-break-inside: avoid; break-after: avoid; page-break-after: avoid; }
.value-summary { border: 1px solid #777; padding: 8pt; margin-bottom: 8pt; } .value-summary h2 { margin-top: 0; }
.value-subtotal strong { font-size: 14pt; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; font-size: 10pt; }
caption { text-align: left; font-weight: bold; margin-bottom: 5pt; } th, td { text-align: left; border-bottom: 1px solid #aaa; padding: 4pt; }
thead { display: table-header-group; } table, tr { break-inside: avoid; } td { width: 20%; }
.opportunity-groups th:first-child { width: 35%; } .opportunity-groups td { width: auto; }
ul { padding-left: 16pt; margin: 5pt 0; } li { margin-bottom: 4pt; } footer { border-top: 1px solid; margin-top: 12pt; padding-top: 5pt; font-size: 9pt; }
@media screen and (max-width: 520px) { body { padding: 16px; } .metrics { grid-template-columns: 1fr; } }
@media print { body { max-width: none; padding: 0; } footer { display: none; } }
${report.callDetails ? '.call-detail { break-inside: avoid; } .call-detail table { table-layout: fixed; } .call-detail th { width: 32%; } .call-detail td { width: 68%; overflow-wrap: anywhere; }' : ''}
</style></head><body>
<header><p>Sylvara | 7-Day Revenue Leak Test</p><p class="status">Private Review Draft - Not for delivery</p>
${synthetic ? '<p class="synthetic">Synthetic Demo — No Live Calls</p>' : ''}
<h1>${TITLE}</h1><p><strong>Business name:</strong> Not supplied</p>
<p><strong>${synthetic ? 'Illustrative test period' : 'Test period'}:</strong> ${escapeHtml(instant(during.startedAtUtc))} to ${escapeHtml(instant(during.endedAtUtc))}</p>
<p><strong>Coverage:</strong> ${escapeHtml(COVERAGE[during.coverage] || 'Not available')}. Only this route was measured, not all calls to the business.</p>
<p><strong>Why it ended:</strong> ${escapeHtml(stopReasons[during.endReason])}. The actual dates above apply.</p></header>
<main><div class="summary-overview"><dl class="metrics">
${metric('Calls Handled', during.callsCaptured)}${metric('Potential New-Job Calls', opportunities)}${metric('Reviewed Opportunity Groups', report.opportunityValue?.reviewedGroupCount)}
</dl>${renderOpportunitySummary(report.opportunityValue)}</div>
<p>Calls Handled counts unique connected calls. Potential New-Job Calls are call classifications; reviewed opportunity groups can contain repeat calls about the same job.</p>
${Object.hasOwn(during, 'callbackRequests') ? '<p>Calls requesting a callback (' + escapeHtml(count(during.callbackRequests)) + '). Completed callbacks and unhandled attempts remain unknown.</p>' : ''}<p><strong>Flagged for Office Follow-Up:</strong> ${escapeHtml(count(during.officeFollowUpCalls))} calls. A follow-up flag does not establish whether office work is still outstanding.</p>
${table('Connected-call breakdown — each call appears once', ['Call category', 'Calls'], [
    ...during.callMix.map((group) => [group.category === 'new_job_opportunities' ? 'Potential New-Job Calls' : group.label, group.calls]), ['Total', during.callsCaptured],
  ])}
<p>Urgent requests: ${escapeHtml(count(during.urgentRequests))}. Urgency and follow-up flags overlap these categories and each other; do not add them to the total.</p>
<section class="summary-section" aria-labelledby="meaning"><h2 id="meaning">What the results mean</h2><p>${escapeHtml(interpretation)}</p><p>${escapeHtml(baseline)}</p></section>
<section class="summary-section" aria-labelledby="limits"><h2 id="limits">What needs attention</h2><ul>${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>
<p>Missing evidence means Not available, not zero. No recovered revenue, savings or measured improvement is calculated.</p>
${synthetic ? '<p>All results are illustrative. This preview proves no live call, delivery or customer outcome.</p>' : ''}</section>
<section class="summary-section" aria-labelledby="next"><h2 id="next">Next practical action</h2><p>Review the call mix and any flagged requests with your office. Confirm what has already been handled and what needs a callback. Resolve uncertain or failed alerts with Sylvara before resending anything.</p>
<p>The recorded test stop does not prove that original phone handling was restored; confirm restoration separately.</p></section>
${renderOpportunityValue(report.opportunityValue, report.callDetails)}${renderCallDetails(report.callDetails)}</main><footer>Draft — Not for delivery | Sylvara | Version 4 | Rev. ${escapeHtml(new Date(now).toISOString().slice(0, 10))}</footer>
</body></html>`;
}

/** Produce self-contained HTML only after the fixed-test report gate passes.
 * All source IDs/hashes remain in private evidence, not visible or hidden HTML.
 * Fonts use the local standards stack; no font is downloaded or bundled. Print
 * pagination and actual font substitution still require operator visual review.
 */
function renderFreeTestReport(input, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some((key) => !['now', 'synthetic', 'audience', 'callDetails', 'opportunityReview', 'documentRevisionAt', 'packetRole'].includes(key))) fail('REPORT_RENDER_OPTIONS_INVALID');
  const { now = Date.now(), synthetic = false, audience = 'internal', callDetails = null,
    opportunityReview = null, documentRevisionAt = now, packetRole = null } = options;
  if (!Number.isSafeInteger(now) || typeof synthetic !== 'boolean'
    || !['internal', 'client'].includes(audience)
    || (packetRole !== null && (!['summary','supporting'].includes(packetRole) || audience !== 'client'))
    || (callDetails !== null && audience !== 'client')
    || (opportunityReview !== null && (audience !== 'client' || callDetails === null))
    || !Number.isSafeInteger(documentRevisionAt) || documentRevisionAt < 0
    || documentRevisionAt > now) fail('REPORT_RENDER_OPTIONS_INVALID');
  const report = buildFreeTestReport(input, now, callDetails, opportunityReview);
  if (Object.hasOwn(report.duringTest, 'callbackRequests') && (!synthetic || (packetRole !== null
    && !require('./read-reconciled-free-test-input').telnyxPacketContext(input, callDetails, opportunityReview)))) {
    fail('REPORT_RENDER_OPTIONS_INVALID');
  }
  if (packetRole === 'summary') return require('./report-packet-layout').renderSummaryPacket(report, { now: documentRevisionAt, synthetic, money: opportunityAmount });
  if (audience === 'client') {
    const html = renderClientSummary(report, { now: documentRevisionAt, synthetic });
    if (packetRole !== 'supporting') return html;
    return html.replace('Client Summary Draft', 'Complete Supporting Packet')
      .replace('<h1>7-Day Revenue Leak Test</h1>', '<header class="packet-brand"><div style="width:42pt;height:42pt">'+require('./report-brand').logoSvg().replace('<svg ', '<svg style="width:100%;height:100%" ')+'</div></header><h1>7-Day Revenue Leak Test</h1><p><strong>Complete supporting packet</strong></p>');
  }
  const before = report.beforeTest;
  const during = report.duringTest;
  const evidence = report.evidence;
  const baselineRows = before.values ? [
    ['Current call handling', before.values.currentCallHandling],
    ['Monthly inbound calls', count(before.values.monthlyInboundCalls)],
    ['Monthly inbound call range', before.values.monthlyInboundCallBand],
    ['After-hours call range', before.values.afterHoursCallBand],
    ['After-hours call share', percent(before.values.afterHoursCallShare)],
    ['Estimated unanswered-call rate', percent(before.values.estimatedUnansweredCallRate)],
    ['Average job value (business supplied)', amount(before.values.averageJobValueMinorUnits, before.currency)],
    ['Average job value range', before.values.averageJobValueBand],
    ['Monthly answering cost (business supplied)', amount(before.values.currentMonthlyAnsweringCostMinorUnits, before.currency)],
  ] : [];
  const baseline = before.values
    ? `<p>Evidence: ${escapeHtml(before.evidenceClass === 'customer_supplied_estimate'
      ? 'Business-supplied estimate' : 'Business records identified in the captured evidence')}.</p>
      <p>Source period: ${escapeHtml(instant(before.sourcePeriod.start))} to ${escapeHtml(instant(before.sourcePeriod.end))}.</p>
      <p>Captured: ${escapeHtml(instant(before.capturedAt))}. Source last modified: ${escapeHtml(instant(before.sourceModifiedAt))}.</p>
      ${table('Business baseline — context, not measured improvement', ['Measure', 'Supplied value'], baselineRows)}`
    : '<p>Not available. No pre-test baseline is attached to this test; it has not been reconstructed from later data.</p>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${TITLE}</title><style>
@page { size: Letter; margin: .80in 1in .78in; }
* { box-sizing: border-box; }
body { margin: 0 auto; padding: .5in; max-width: 8.5in; color: #161616; background: white;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; font-size: 10pt; line-height: 1.3; }
h1 { font-size: 18pt; } h2 { font-size: 15pt; margin-top: 18pt; } h3 { font-size: 12pt; }
h1, h2, h3, caption { break-after: avoid; } p, li { orphans: 3; widows: 3; }
p { margin: 0 0 5pt; } header { border-bottom: 2px solid; padding-bottom: 10pt; }
.status { font-size: 9pt; font-weight: bold; } .synthetic { border: 2px solid; padding: 8pt; font-weight: bold; }
table { border-collapse: collapse; width: 100%; margin: 10pt 0; font-size: 8.8pt; table-layout: fixed; }
caption { text-align: left; font-weight: bold; margin-bottom: 5pt; }
th, td { border: 1px solid #777; padding: 5pt; text-align: left; overflow-wrap: anywhere; }
thead { display: table-header-group; } tr { break-inside: avoid; }
footer { margin-top: 18pt; border-top: 1px solid; padding-top: 6pt; font-size: 9pt; }
@media print { body { max-width: none; padding: 0; } }
</style></head><body>
<header><p>Sylvara | 7-Day Revenue Leak Test</p><p class="status">${DRAFT}</p>
${synthetic ? '<p class="synthetic">Synthetic Demo — No Live Calls</p>' : ''}
<h1>${TITLE}</h1><p>One test, one business. Review the evidence and limitations before deciding next steps.</p>
<p>Owner: Sylvara operator | Document version 1 | Rev. ${escapeHtml(new Date(now).toISOString().slice(0, 10))}</p></header>
<main>
<section aria-labelledby="period"><h2 id="period">Test period and coverage</h2>
${table('Terminal test summary', ['Measure', 'Result'], [
    ['Started', instant(during.startedAtUtc)], ['Ended', instant(during.endedAtUtc)],
    ['Stop reason', titleCase(during.endReason)], ['Coverage', COVERAGE[during.coverage] || 'Not available'],
    ['Unique connected calls captured', count(during.callsCaptured)], ['Connected-call limit', count(during.callLimit)],
    ['In-flight calls above the limit', count(during.inFlightOvershoot)],
    ['Unconnected / unhandled attempts', count(during.unhandledAttempts)],
    ['Average connected call duration', available(during.averageCallDurationSeconds)
      ? `${during.averageCallDurationSeconds} seconds` : 'Not available'],
  ])}
${during.inFlightOvershoot > 0 ? '<p>In-flight overshoot records calls already admitted before the stored call-limit threshold became visible. It is not proof of an exact concurrency cap.</p>'
    : during.inFlightOvershoot === null ? '<p>In-flight overshoot evidence is not available; it has not been inferred from the displayed totals.</p>' : ''}
<p>The stop reason is recorded workflow evidence, not proof that carrier forwarding or original handling was restored. Restoration evidence requires separate operator review.</p></section>
<section aria-labelledby="baseline"><h2 id="baseline">Before the test</h2>${baseline}
<p>Baseline values and observed route calls are context, not a like-for-like before-and-after comparison.</p></section>
<section aria-labelledby="calls"><h2 id="calls">Call results</h2>
${table('Six non-overlapping groups of connected calls', ['Call group', 'Calls'],
    during.callMix.map((group) => [group.label, group.calls]))}
${table('Daily connected calls — UTC dates', ['Date (UTC)', 'Calls'], during.dailyCallsUtc.length
    ? during.dailyCallsUtc.map((day) => [day.dateUtc, day.calls]) : [['No connected calls', 0]])}</section>
<section aria-labelledby="flags"><h2 id="flags">Follow-up and exceptions</h2>
<p>These flags overlap the six call groups and each other. Do not add them to the connected-call total.</p>
${table('Overlapping flags and observed failures', ['Measure', 'Calls'], [
    ['Urgent requests', count(during.urgentRequests)],
    ['Bookable opportunities (not confirmed bookings)', count(during.bookableOpportunities)],
    ['Calls requiring office follow-up', count(during.officeFollowUpCalls)],
    ['Observed workflow failures', count(during.observedWorkflowFailures)],
  ])}
<h3 id="handoff">Call-to-business handoff</h3>
<p>These states describe the same unique connected calls, not additional calls or completed business work. Missing notification evidence stays separate from every known state.</p>
${table('Recorded alert states — connected calls only', ['State', 'Calls'], [
    ...during.handoff.notificationStates.map(({ state, calls }) => [NOTIFICATION_LABELS[state], calls]),
    ['Notification evidence not available', during.handoff.missingNotificationEvidenceCalls],
  ])}
${table('Delivery and human follow-up evidence', ['Evidence', 'Calls / state'], [
    ['Inbox delivery verified', count(during.handoff.inboxDeliveryVerifiedCalls)],
    ['Business acknowledgment', count(during.handoff.businessAcknowledgmentCalls)],
    ['Completed business callbacks', count(during.handoff.completedCallbackCalls)],
    ['Structured analysis completion', evidence.analysisComplete ? 'Complete' : 'Incomplete / Not available'],
  ])}
<p>DryRunRecorded is a preview, not a send. Sent records provider acceptance only; it does not prove inbox arrival, reading, acknowledgment or a callback. Per-call missing-analysis counts are not available in this minimized report.</p>
<p>The business owns manual follow-up. A Sylvara operator reviews failed or uncertain delivery before recovery; this report triggers no retry, message or callback. Existing report readiness and reconciliation gates still apply.</p></section>
<section aria-labelledby="limitations"><h2 id="limitations">Evidence and limitations</h2>
${table('Evidence completeness', ['Evidence', 'State'], [
    ['Structured call analysis', evidence.analysisComplete ? 'Complete' : 'Incomplete / Not available'],
    ['Connected-call duration', evidence.durationComplete ? 'Complete' : 'Incomplete / Not available'],
    ['Source last modified', instant(evidence.sourceModifiedAt)],
  ])}
<ul>${evidence.limits.map((limit) => `<li>${escapeHtml(limit)}</li>`).join('')}</ul>
${synthetic ? '<p>All displayed outcomes are illustrative synthetic data. No live voice quality, delivery, forwarding, fallback or customer results are proved by this demo.</p>' : ''}
</section>
<section aria-labelledby="next"><h2 id="next">Next steps</h2>
${table('Evidence-based review prompts', ['Measure', 'Result'], [
    ['Coverage to review', COVERAGE[report.nextSteps.supportedCoverage] || 'Not available'],
    ['Estimated monthly connected minutes — lower estimate', count(report.nextSteps.estimatedMonthlyConnectedMinutesMin)],
    ['Estimated monthly connected minutes — upper estimate', count(report.nextSteps.estimatedMonthlyConnectedMinutesMax)],
  ])}<p>${escapeHtml(report.nextSteps.label)}</p>
<p>No recovered revenue, confirmed jobs, savings or improvement is calculated from these call counts.</p>
<p>Verify the single-test scope and restoration evidence, resolve unknowns, then approve any next action separately. No publication or delivery is authorized.</p></section>
</main><footer><p>${DRAFT}</p><p>Local HTML draft. Inter is used only if installed; the native/local fallback may differ. Printed pages, font substitution and pagination have not been visually verified. No fonts or assets are downloaded.</p></footer>
</body></html>`;
}

function localAbsolute(value, extension) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value)
    || path.extname(value).toLowerCase() !== extension
    || (process.platform === 'win32' && value.slice(2).includes(':'))) fail('REPORT_PRIVATE_PATH_REQUIRED');
  return value;
}

function outsideGit(directory) {
  let current = directory;
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) fail('REPORT_PRIVATE_PATH_REQUIRED');
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** Read only the explicitly selected bounded JSON file; never load environment
 * files. Existing/link outputs are refused, and validation precedes creation.
 * A local process with filesystem write access is outside this path boundary.
 */
function run(argv, now = Date.now()) {
  try {
    if (!Array.isArray(argv) || argv.length < 2 || argv.length > 4
      || argv.slice(2).some((flag) => !['--synthetic', '--audience=client'].includes(flag))
      || new Set(argv.slice(2)).size !== argv.length - 2) fail('REPORT_ARGUMENTS_INVALID');
    const inputPath = localAbsolute(argv[0], '.json');
    const outputPath = localAbsolute(argv[1], '.html');
    const inputMetadata = fs.lstatSync(inputPath);
    if (!inputMetadata.isFile() || inputMetadata.isSymbolicLink() || inputMetadata.nlink !== 1
      || inputMetadata.size < 1 || inputMetadata.size > MAX_INPUT_BYTES) fail('REPORT_INPUT_FILE_INVALID');
    const physicalInput = fs.realpathSync(inputPath);
    localAbsolute(physicalInput, '.json');
    outsideGit(path.dirname(physicalInput));
    const parent = fs.realpathSync(path.dirname(outputPath));
    if (/^[\\/]{2}/.test(parent)) fail('REPORT_PRIVATE_PATH_REQUIRED');
    outsideGit(parent);
    const physicalOutput = path.join(parent, path.basename(outputPath));
    if (fs.existsSync(physicalOutput)) fail('REPORT_OUTPUT_EXISTS');
    let input;
    try { input = JSON.parse(fs.readFileSync(physicalInput, 'utf8')); }
    catch { fail('REPORT_INPUT_JSON_INVALID'); }
    const html = renderFreeTestReport(input, { now, synthetic: argv.includes('--synthetic'),
      audience: argv.includes('--audience=client') ? 'client' : 'internal' });
    fs.writeFileSync(physicalOutput, html, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return Object.freeze({ status: 'draft_created_not_for_delivery' });
  } catch {
    // Parser, filesystem and validator diagnostics can contain private paths or
    // payload bytes. The CLI exposes one fixed failure, never the original error.
    fail('REPORT_RENDER_FAILED');
  }
}

if (require.main === module) {
  try { run(process.argv.slice(2)); process.stdout.write('Local report draft created; delivery is not authorized.\n'); }
  catch { process.stderr.write('Report render failed; no delivery is authorized.\n'); process.exitCode = 1; }
}

module.exports = { escapeHtml, renderFreeTestReport, run, CLIENT_DRAFT_RENDERER_VERSION };
