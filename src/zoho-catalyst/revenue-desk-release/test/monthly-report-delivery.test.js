'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { createReportAttemptBudget } = require(
  '../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');
const { monthlyFixture } = require('./helpers/managed-office-review');
const { reviewMonthlyDelivery } = require('../lib/monthly-report-delivery');

const digest = tag => createHash('sha256').update('example/' + tag).digest('hex');
const limits = { source_read: 8, report_run_read: 2, workdrive_read: 2,
  analytics_read: 0, workdrive_write: 0, checkpoint_write: 0, report_run_write: 0 };

async function fixture(t, changes = {}) {
  const f = await monthlyFixture();
  const { report, now, advance } = f;
  const at = now();
  advance(100);
  const controller = new AbortController();
  const budget = createReportAttemptBudget({ timeoutMs: 2000, now, signal: controller.signal,
    limits: { ...limits, ...changes } });
  t.after(() => budget.close());
  const document = { revision: report.revision, documentRef: digest('file'), fileDigest: digest('bytes'),
    recipientRef: digest('recipient') };
  const messageRef = digest('message');
  const rows = {
    approved_recipient: { destinationId: f.period.reportDestinationId, recipientRef: digest('recipient'),
      approvalRef: digest('approval'), approvedAt: at - 1, purpose: 'monthly_performance_report', status: 'approved' },
    private_document: { ...document, status: 'private_verified', at: at + 1 },
    provider_send: { ...document, status: 'sent', messageRef, at: at + 2 },
    recipient_inbox: { ...document, status: 'received', messageRef, at: at + 3 },
    owner_review: { ...document, status: 'owner_inspected', at: at + 4 },
  };
  const counts = {}, during = {};
  function source(name) {
    return async (key, signal) => {
      assert.deepEqual(key, report.period);
      assert.equal(signal, budget.signal);
      counts[name] = (counts[name] ?? 0) + 1;
      const page = { period: structuredClone(f.period), source: name, observedAt: now(), validUntil: now() + 1000,
        complete: true, access: 'approved', records: rows[name] ? [structuredClone(rows[name])] : [] };
      await during[name]?.(page, counts[name]);
      return page;
    };
  }
  const input = { report, now, budget, readRecipient: source('approved_recipient'),
    readDocument: source('private_document'), readSend: source('provider_send'),
    readReceipt: source('recipient_inbox'), readInspection: source('owner_review') };
  return { ...f, input, controller, rows, counts, during, read: () => reviewMonthlyDelivery(input) };
}

async function holds(f) {
  assert.deepEqual(await f.read(), { status: 'reconciliation_required', deliveryAuthorized: false,
    sentAt: null, receivedAt: null, inspectedAt: null, resubmit: false });
}

test('one owner report compares the approved file, send, receipt and inspection without exposing identifiers', async t => {
  const f = await fixture(t);
  const { rows, input } = f;
  assert.deepEqual(await f.read(), { status: 'matched', revision: f.report.revision,
    sentAt: rows.provider_send.at, receivedAt: rows.recipient_inbox.at, inspectedAt: rows.owner_review.at,
    deliveryAuthorized: false, resubmit: false });
  assert.deepEqual(input.budget.snapshot(), limits);
  await holds(f);
  assert.equal(f.counts.provider_send, 2);
});

test('a missing observation is unknown and no stage creates the next', async t => {
  for (const [sent, received, inspected] of [[false, false, false], [true, false, false],
    [true, true, false], [true, false, true], [false, false, true]]) {
    const f = await fixture(t);
    if (!sent) delete f.rows.provider_send;
    if (!received) delete f.rows.recipient_inbox;
    if (!inspected) delete f.rows.owner_review;
    const result = await f.read();
    assert.equal(result.status, 'incomplete');
    assert.equal(result.sentAt, f.rows.provider_send?.at ?? null);
    assert.equal(result.receivedAt, f.rows.recipient_inbox?.at ?? null);
    assert.equal(result.inspectedAt, f.rows.owner_review?.at ?? null);
    assert.equal(result.deliveryAuthorized || result.resubmit, false);
  }
});

test('a review cannot use an unrelated period, company, recipient, attachment or conflicting chronology', async t => {
  for (const alter of [
    f => { f.input.report = { ...f.report }; },
    f => { f.input.readInspection = f.input.readReceipt; },
    f => { f.rows.private_document.status = 'link_only'; },
    f => { f.rows.private_document.revision = digest('earlier'); },
    f => { f.rows.provider_send.status = 'accepted'; },
    f => { f.rows.provider_send.at = f.period.endAt; },
    f => { f.rows.recipient_inbox.at = f.rows.private_document.at; },
    f => { f.rows.recipient_inbox.messageRef = digest('other-send'); },
    f => { f.rows.owner_review.status = 'portal_login'; },
    f => { f.rows.owner_review.at = f.now() + 1; },
    f => { f.rows.owner_review.recipientRef = digest('other-recipient'); },
    f => { f.rows.owner_review.fileDigest = digest('other-bytes'); },
    f => { delete f.rows.private_document; },
    f => { delete f.rows.provider_send; },
    f => { f.during.recipient_inbox = page => page.records.push(page.records[0]); },
    f => { f.during.owner_review = page => { page.period.scope.companyId = 'other'; }; },
    f => { f.during.provider_send = page => { page.period.startAt -= 1; }; },
    f => { f.during.private_document = page => { page.period.reportDestinationId = 'other'; }; },
    f => { f.during.owner_review = page => { page.access = 'withdrawn'; }; },
    f => { f.during.recipient_inbox = page => { page.complete = false; }; },
    f => { f.during.owner_review = page => { page.observedAt -= 1; }; },
    f => { f.during.provider_send = page => { page.source = 'owner_review'; }; },
  ]) {
    const f = await fixture(t);
    alter(f);
    await holds(f);
  }
});

test('even a consistent delivery history must match a prior independent monthly recipient approval', async t => {
  for (const change of [
    f => { f.rows.approved_recipient.destinationId = 'other'; },
    f => { f.rows.approved_recipient.purpose = 'test_results'; },
    f => { f.rows.approved_recipient.status = 'revoked'; },
    f => { f.rows.approved_recipient.approvedAt = f.rows.provider_send.at; },
    f => { delete f.rows.approved_recipient; },
    f => { f.during.approved_recipient = page => page.records.push(page.records[0]); },
    f => {
      for (const [source, row] of Object.entries(f.rows)) {
        if (source !== 'approved_recipient') row.recipientRef = digest('misdirected');
      }
    },
  ]) {
    const f = await fixture(t);
    change(f);
    await holds(f);
    assert.equal(f.counts.provider_send, undefined);
  }
});

test('a changed recipient, correction or revoked access while checking a report cannot survive the final read', async t => {
  for (const change of [
    f => { f.site.release.permission = 'withdrawn'; },
    f => { f.office.source.calls[0].details.contactRef = 'corrected'; },
    f => { f.rows.private_document.recipientRef = digest('replacement'); },
    f => { f.rows.approved_recipient.approvalRef = digest('replacement'); },
    f => { f.rows.provider_send.messageRef = digest('replacement'); },
    f => { f.rows.recipient_inbox.at++; },
    f => { delete f.rows.owner_review; },
    f => { f.advance(1000); },
  ]) {
    const f = await fixture(t);
    f.during.owner_review = (_, iteration) => { if (iteration === 1) change(f); };
    await holds(f);
  }
});

test('an exhausted budget, lost acknowledgment or stalled observer stays held without sending or retrying', async t => {
  const out = await fixture(t, { workdrive_read: 0 });
  await holds(out);
  assert.deepEqual(out.counts, { approved_recipient: 1 });
  const lost = await fixture(t);
  lost.during.provider_send = () => { throw new Error('private detail'); };
  await holds(lost);
  assert.equal(lost.counts.provider_send, 1);
  const slow = await fixture(t);
  slow.during.recipient_inbox = () => {
    slow.controller.abort();
    return new Promise(() => {});
  };
  await holds(slow);
  assert.equal(slow.counts.recipient_inbox, 1);
  assert.equal(slow.counts.owner_review, undefined);
});
