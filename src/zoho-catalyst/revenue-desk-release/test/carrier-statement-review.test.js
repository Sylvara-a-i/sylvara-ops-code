'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { reviewCarrierStatement } = require('../lib/carrier-statement-review');
test.after(() => { assert.deepEqual(guard.blocked, []); guard.restore(); });

const ref = digit => digit.repeat(64);
const close = Date.parse('2032-03-01T00:00:00Z');
const at = close + 2 * 86400000;
const scope = { groupRef: ref('1'), month: '2032-02', currency: 'USD', maxAgeMs: 60000 };
const review = (data, selected = scope) => reviewCarrierStatement(selected, data, () => at);

function fixture() {
  const period = { startOn: '2032-02-01', endOn: '2032-02-29', product: 'voice', currency: scope.currency };
  const common = { ...period, groupRef: scope.groupRef, complete: true };
  const page = { ...common, aggregationPeriod: 'MONTHLY', sourceRef: ref('2'), updatedOn: period.endOn, pageSize: 1 };
  const left = { ...period, categoryRef: ref('3'), unit: 'minutes', quantity: '1.25', amount: '0.1' };
  const right = { ...period, categoryRef: ref('4'), unit: 'calls', quantity: '2', amount: '0.2' };
  return {
    pages: [
      { ...page, observedAtMs: at - 2, pageRef: null, nextRef: ref('5'), items: [left] },
      { ...page, observedAtMs: at - 1, pageRef: ref('5'), nextRef: null, items: [right] },
    ],
    statement: { ...common, kind: 'final_invoice', sourceRef: ref('6'), current: true,
      observedAtMs: at, issuedAtMs: close, voiceSubtotal: '0.30',
      items: [{ ...right, quantity: '2.0' }, { ...left, amount: '0.10' }] },
  };
}

function rejects(...mutations) {
  for (const change of mutations) {
    const data = fixture();
    change(data, data.pages[0], data.pages[1], data.statement);
    const result = review(data);
    assert.equal(result.evidenceStatus, 'held', String(change));
    assert.equal(result.billingAuthority, false);
    assert.equal(result.postingCapability, false);
    assert.equal(result.chargeMinor, null);
    for (const field of ['usageEstimate', 'statementSubtotal', 'difference']) assert.ok(!Object.hasOwn(result, field));
  }
}

test('complete leap month reconciles independent totals without combining units or returning private references', () => {
  const data = fixture();
  const before = structuredClone(data);
  const result = review(data);
  assert.deepEqual(result, { evidenceStatus: 'matched', month: scope.month, currency: scope.currency,
    categories: 2, usageEstimate: '0.3', statementSubtotal: '0.3', difference: '0',
    quantityDifferences: 0, amountDifferences: 0, billingAuthority: false, postingCapability: false,
    synchronizationAttempted: false, chargeMinor: null });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(review(data), result);
  assert.deepEqual(data, before);
  data.statement.kind = 'final_usage_statement';
  assert.deepEqual(review(data), result);
});

test('exact usage and cost differences survive offsetting amounts and integer values beyond Number precision', () => {
  const data = fixture();
  const [right, left] = data.statement.items;
  right.amount = '0.199999999999';
  left.amount = '0.100000000001';
  right.quantity = '3';
  const offset = review(data);
  assert.equal(offset.evidenceStatus, 'variance');
  assert.equal(offset.difference, '0');
  assert.equal(offset.quantityDifferences, 1);
  assert.equal(offset.amountDifferences, 2);
  const beyondExactRange = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
  left.amount = data.pages[0].items[0].amount = String(beyondExactRange);
  data.statement.voiceSubtotal = beyondExactRange + '.199999999999';
  const result = review(data);
  assert.equal(result.usageEstimate, beyondExactRange + '.2');
  assert.equal(result.difference, '-0.000000000001');
  assert.equal(result.billingAuthority, false);
  right.amount = '1';
  data.statement.voiceSubtotal = String(beyondExactRange + 1n);
  assert.equal(review(data).difference, '0.8');
});

test('a single terminal page can support explicit zero usage without inferring it from empty evidence', () => {
  const { pages: [first], statement } = fixture();
  first.nextRef = null;
  first.pageSize = 1000;
  statement.voiceSubtotal = '0';
  first.items[0].amount = first.items[0].quantity = '0';
  statement.items = [{ ...first.items[0] }];
  const data = { pages: [first], statement };
  assert.equal(review(data).evidenceStatus, 'matched');
  statement.items[0].quantity = '1';
  assert.equal(review(data).evidenceStatus, 'variance');
  first.items = [];
  statement.items = [];
  assert.equal(review(data).evidenceStatus, 'held');
});

test('closed UTC month, fresh independent final document and inclusive coverage are mandatory', () => {
  for (const change of [{ month: '2032-13' }, { month: '2032-03' }, { currency: 'EUR' },
    { groupRef: ref('7') }, { maxAgeMs: 0 }, { customer: true }]) {
    assert.equal(review(fixture(), { ...scope, ...change }).evidenceStatus, 'held');
  }
  assert.equal(reviewCarrierStatement(scope, fixture(), () => close - 1).reason, 'open_month');
  rejects(d => { delete d.statement; }, d => { d.statement.kind = 'estimate'; },
    d => { d.statement.current = false; }, d => { d.statement.complete = false; },
    d => { d.statement.issuedAtMs = close - 1; }, d => { d.statement.issuedAtMs = at + 1; },
    d => { d.statement.sourceRef = d.pages[0].sourceRef; }, d => { d.statement.observedAtMs -= 60001; },
    d => { d.statement.voiceSubtotal = '0.29'; }, d => { d.statement.endOn = '2032-02-28'; },
    d => { d.statement.groupRef = ref('7'); }, d => { d.statement.currency = 'EUR'; },
    d => { for (const page of d.pages) page.updatedOn = '2032-02-28'; },
    d => { for (const page of d.pages) page.updatedOn = '2032-02-30'; },
    d => { for (const page of d.pages) page.updatedOn = '2032-03-04'; },
    (d, p) => { p.observedAtMs = at - 60001; }, (d, p) => { p.observedAtMs = at + 1; });
});

test('mixed, incomplete, reordered, repeated or unbounded pages never produce partial totals', () => {
  rejects(d => { d.pages = []; }, d => { d.pages.pop(); }, d => { d.pages.shift(); },
    d => { d.pages.reverse(); }, d => { d.pages.push(d.pages[0]); },
    (d, p) => { p.nextRef = null; }, (d, p) => { p.complete = false; },
    (d, p, q) => { q.pageRef = ref('7'); }, (d, p, q) => { q.nextRef = q.pageRef; },
    (d, p, q) => { q.observedAtMs = p.observedAtMs - 1; }, (d, p, q) => { q.updatedOn = '2032-03-01'; },
    (d, p, q) => { q.pageSize = 2; }, (d, p, q) => { delete q.nextRef; },
    (d, p, q) => { q.sourceRef = ref('8'); }, (d, p, q) => { q.groupRef = ref('9'); },
    (d, p) => { p.aggregationPeriod = 'DAILY'; }, (d, p) => { p.product = 'all'; },
    (d, p) => { p.pageSize = 1001; }, (d, p) => { p.pageSize = 0; },
    (d, p) => { p.items = []; }, (d, p) => { p.items = new Array(1); },
    (d, p) => { p.items.push(p.items[0]); });
});

test('identical totals cannot conceal duplicate categories, scope conflicts, unit substitution or malformed decimals', () => {
  rejects(d => { d.statement.items.push(d.statement.items[0]); },
    (d, p, q) => { q.items[0] = p.items[0]; }, d => { d.statement.items.pop(); },
    d => { d.statement.items[0].categoryRef = ref('7'); }, d => { d.statement.items[0].unit = 'minutes'; },
    d => { d.statement.items[0].currency = 'EUR'; }, (d, p) => { p.items[0].product = 'other'; },
    (d, p) => { p.items[0].startOn = '2032-02-02'; }, (d, p) => { p.items[0].customerRef = ref('9'); },
    (d, p) => { p.items[0].quantity = 2; },
    ...[null, 0.1, '', ' 0.1', '0.1 ', '-1', '1e-1', '01', '0.0000000000001']
      .map(value => (d, p) => { p.items[0].amount = value; }));
});
