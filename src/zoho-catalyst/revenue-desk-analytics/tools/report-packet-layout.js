'use strict';

// Counts and descriptions are projections of the existing reconciled report.
// No classification, grouping, timing inference or valuation takes place here.
const { logoSvg } = require('./report-brand');
const { outcome_groups } = require('../config/free-test-report-contract.json');
const newJobOutcomes = new Set(outcome_groups.find((group) => group.key === 'new_job_opportunities').outcomes);
const escape = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function categoryChart(mix) {
  const total = mix.reduce((n, g) => n + g.calls, 0);
  if (total < 5) return `<p class="quiet">${total} connected calls. This small sample is shown as numbers rather than a chart.</p><div class="small-counts">${mix.filter(g => g.calls).map(g => `<p>${escape(g.category === 'new_job_opportunities' ? 'Potential new-job inquiries' : g.label)}: <strong>${g.calls}</strong></p>`).join('')}</div>`;
  const maximum = Math.max(...mix.map(g => g.calls), 1);
  return `<div class="call-chart" aria-label="Why people called: connected-call counts">${mix.filter(g => g.calls > 0).map(g => `<div class="bar-row"><span>${escape(g.category === 'new_job_opportunities' ? 'Potential new-job inquiries' : g.label)}</span><strong>${g.calls}</strong><div class="track"><div class="bar" style="width:${g.calls / maximum * 100}%"></div></div></div>`).join('')}</div><p class="quiet">Each connected call appears once. Call counts are not unique jobs. Zero-count categories omitted. Chart shown for five or more connected calls.</p>`;
}
// Use ledger order and explicit group membership only. Descriptions of
// repeated calls may differ and matching descriptions can be unrelated.
function requestExamples(report) {
  const groupByCall = new Map();
  for (const group of report.opportunityValue?.groups || []) {
    for (const ref of group.callReferences) groupByCall.set(ref, group.groupReference);
  }
  const selected = new Set();
  const examples = [];
  for (const call of report.callDetails || []) {
    if (call.connected !== true || call.contentWithheld !== false || !call.issueSummary?.trim()
      || !newJobOutcomes.has(call.outcome)) continue;
    const reference = groupByCall.get(call.callReference) || call.callReference;
    if (selected.has(reference)) continue;
    selected.add(reference);
    examples.push(call);
    if (examples.length === 3) break;
  }
  return examples;
}

// Both documents must describe the same evidence. Counts can overlap.
function officeEvidence(handoff) {
  if (!handoff.inboxDeliveryVerifiedCalls) return null;
  return `Verified inbox receipts (${handoff.inboxDeliveryVerifiedCalls}). `
    + `Verified office acknowledgments (${handoff.businessAcknowledgmentCalls ?? 'Unknown'}). `
    + `Verified provider acceptances (${handoff.providerAcceptancesVerifiedCalls ?? 'Unknown'}). `
    + (handoff.reviewOnlyCalls ? `Calls flagged for review without a service request (${handoff.reviewOnlyCalls}). ` : '')
    + 'These counts can overlap. Completed callbacks remain unknown.';
}

function renderSummaryPacket(report, { now, synthetic, money }) {
  const d = report.duringTest, value = report.opportunityValue;
  const count = v => v === null || v === undefined ? 'Unknown' : String(v);
  const examples = requestExamples(report);
  const states = d.handoff.notificationStates.filter(s => s.calls > 0);
  const office = officeEvidence(d.handoff);
  const callbacks = Object.hasOwn(d, 'callbackRequests')
    ? `<p>Calls requesting a callback (${count(d.callbackRequests)}). Completed callbacks and unhandled attempts remain unknown.</p>` : '';
  const alerts = {Pending:'queued',Sending:'send outcome unresolved',RetryRequired:'retry pending',DryRunRecorded:'preview-only; nothing sent',Sent:'provider-accepted',Ambiguous:'outcome uncertain',ReconciliationRequired:'reconciliation required',Succeeded:'legacy success; receipt unverified',TerminalFailure:'failed'};
  const legacy = states.map(s => `${s.calls} ${s.state === 'DryRunRecorded'
    ? 'preview-only alerts; nothing sent' : (alerts[s.state] || 'Unknown') + ' alerts'}`).join('; ');
  const alertEvidence = office ?? (legacy || 'Alert evidence: Unknown')
    + '. Provider acceptance does not prove inbox receipt, reading or completed follow-up.';
  const endings = { seven_day_limit_reached:'Seven-day limit reached', call_limit_reached:'Call limit reached', client_requested_stop:'Business requested stop', sylvara_stopped:'Stopped by Sylvara', technical_failure:'Technical failure', converted_early:'Ended early', other:'Other recorded reason' };
  const coverage = {after_hours_only:'After-hours only', no_answer_overflow_only:'No-answer / overflow only', after_hours_and_overflow:'After-hours and overflow'};
  const date = v => new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'}).format(new Date(v))+' UTC';
  const eov = value?.subtotals.length ? value.subtotals.slice(0,3).map(s => `<div class="estimate ${money(s.amountMinorUnits,s.currency).length > 15 ? 'long-money' : ''}">${escape(money(s.amountMinorUnits,s.currency))}${value.status === 'partial' ? '<span>Partial subtotal</span>' : ''}</div>`).join('') + (value.subtotals.length > 3 ? `<p class="quiet">${value.subtotals.length-3} additional currency subtotal(s) in the supporting packet; never combined.</p>` : '') : '<div class="estimate">Unknown</div>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>7-Day Revenue Leak Test - Client Summary</title><style>
@page {size:Letter; margin:.7in .8in; font-family:"Inter",sans-serif; @bottom-left {content:"Private draft | Rev. ${new Date(now).toISOString().slice(0,10)}";font-size:8pt;color:#657078;} @bottom-right {content:"Page " counter(page) " of " counter(pages);font-size:8pt;color:#657078;}}
*{box-sizing:border-box}body{margin:0;color:#172126;background:white;font-family:"Inter",sans-serif;font-size:10pt;line-height:1.4}h1{font-size:27pt;line-height:1.15;letter-spacing:-.7pt;margin:18pt 0 10pt}h2{font-size:15pt;margin:18pt 0 10pt}p{margin:0 0 10pt}header{display:flex;align-items:center;gap:8pt;font-size:14pt;font-weight:700}.logo{width:42pt;height:42pt;flex-shrink:0}.logo svg{width:100%;height:100%}.quiet{color:#657078;font-size:9pt}.kicker{color:#008fa8;font-size:9pt;letter-spacing:1pt;margin-top:15pt}.page{break-after:page}.page:last-child{break-after:auto}.metrics{display:grid;grid-template-columns:1fr 1fr;gap:25pt;margin:18pt 0}.number{font-size:28pt;font-weight:700;line-height:1.2}.label{color:#657078;margin-top:5pt;font-size:9pt}.value{border-top:2pt solid #00a6c1;padding-top:15pt;margin:16pt 0}.estimate{font-size:28pt;font-weight:700;line-height:1.2;margin:5pt 0}.estimates{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8pt}.estimates .estimate{font-size:20pt}.estimates .long-money{font-size:13pt}.estimates .estimate:only-child{grid-column:1/4;font-size:28pt}.estimates .long-money:only-child{font-size:20pt}.estimates .quiet{grid-column:1/4}.estimate span{font-size:10pt;display:block;color:#657078;font-weight:400}.bar-row{display:grid;grid-template-columns:1fr 25pt;gap:3pt 10pt;margin:0 0 8pt;font-size:9pt}.bar-row strong{text-align:right}.track{grid-column:1/3;background:#edf1f3;height:7pt}.bar{height:7pt;background:#00a6c1}.example{border-left:2pt solid #d9e3e7;padding:0 0 0 12pt;margin:14pt 0}.example p{margin-bottom:5pt;font-size:10pt;overflow-wrap:anywhere}.example .quiet{font-size:8pt}.next{background:#f3f6f7;padding:15pt;margin-top:20pt}.small-counts{font-size:10pt}.small-counts p{margin:5pt 0}section,h2,.example,.value{break-inside:avoid}footer{font-size:8pt;color:#657078;margin-top:20pt}
</style></head><body><section class="page"><header><div class="logo">${logoSvg()}</div><span>Sylvara</span></header><p class="kicker">YOUR TEST RESULTS</p><h1>7-Day Revenue Leak Test</h1><p class="quiet">${synthetic ? 'Synthetic preview - no live calls. ' : ''}Private review draft. Business name: Not supplied.</p><p class="quiet">${escape(date(d.startedAtUtc))} to ${escape(date(d.endedAtUtc))}<br>${escape(endings[d.endReason] || 'Unknown stop reason')}. The actual test period applies.</p><div class="metrics"><div><div class="number">${count(d.callsCaptured)}</div><div class="label">Connected calls handled</div></div><div><div class="number">${count(value?.reviewedGroupCount)}</div><div class="label">Reviewed opportunity groups</div></div></div><p class="quiet">Groups can contain repeat calls about one opportunity. A reviewed group does not prove a booked job.</p><div class="value"><p>Estimated Opportunity Value</p><div class="estimates">${eov}</div><p class="quiet">One documented estimate per reviewed opportunity. ${count(value?.valuedGroupCount)} valued; ${count(value?.unknownGroupCount)} unknown/incomplete groups excluded. Currencies remain separate. This is not recovered revenue.</p></div><h2>Why people called</h2>${categoryChart(d.callMix)}</section>
<section class="page"><header><div class="logo">${logoSvg()}</div><span>Sylvara</span></header><h1>What happened next</h1>${callbacks}<p>Office follow-up was flagged on <strong>${count(d.officeFollowUpCalls)}</strong> calls. A flag does not prove follow-up was completed.</p><p class="quiet">${escape(alertEvidence)}</p>
<h2>Examples of potential new-job calls</h2>
${examples.length ? examples.map(c => `<div class="example"><p>${escape(c.issueSummary.length > 180 ? c.issueSummary.slice(0,177)+'...' : c.issueSummary)}</p><p class="quiet">${escape(c.callReference)}. ${c.officeFollowUpRequired === true ? 'Office follow-up flagged.' : c.officeFollowUpRequired === false ? 'No follow-up flag recorded.' : 'Follow-up requirement: Unknown.'} Full record in supporting packet.</p></div>`).join('') : '<p>No eligible new-job call summaries are available.</p>'}
<h2>What this tells us</h2><p>${d.callsCaptured ? 'The totals count connected calls on the test route. Only reviewed groups establish distinct opportunities. Bookings and revenue remain unverified.' : 'No connected-call sample was captured. Demand and opportunity value cannot be inferred.'}</p><p class="quiet">Call analysis: ${report.evidence.analysisComplete ? 'complete' : 'incomplete - classifications may change'}. Ungrouped potential new-job calls: ${count(value?.ungroupedQualifiedCallCount)}. Coverage: ${escape(coverage[d.coverage] || 'Unknown')}. Only the approved test route was measured.</p><div class="next"><strong>Next practical step</strong><p>Review the requests with your office. Confirm what has already been handled and what needs follow-up, then discuss appropriate coverage with Sylvara.</p></div><footer>The supporting packet preserves every individual call, reviewed group, valuation basis and limitation. Test stop is not independent proof that original telephone handling was restored. Missing evidence means Unknown, not zero.</footer></section></body></html>`;
}
module.exports = { categoryChart, renderSummaryPacket, officeEvidence };
