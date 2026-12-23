'use strict';

const { locationFixture } = require('./launch-setup');
const { officeFixture } = require('./office-follow-through');
const { reviewOfficeShift, reviewMonthlyPerformance } = require('../../lib/managed-office-review');

// One completed service period. The last callback is still open at month end.
async function monthlyFixture(companyId = 'example-company', locationId = 'example-site') {
  const startAt = Date.parse('2027-01-01T00:00:00-06:00');
  const endAt = Date.parse('2027-02-01T00:00:00-06:00');
  let at = startAt;
  const now = () => at;
  const site = locationFixture({ companyId, locationId, now });
  at = endAt - 15 * 60000;
  const { scope, reportDestinationId, coverage } = await site.verify();
  const period = { scope, startAt, endAt, periodId: 'first-month', reportDestinationId };
  const office = officeFixture({ scope, periodId: period.periodId, now });
  Object.assign(office.source, { startAt, endAt, lineRef: coverage.mainRef, scheduleRef: coverage.routeRef });
  at = endAt;
  const plan = await site.verify();
  const shift = await reviewOfficeShift(plan, await office.snapshot());
  const report = await reviewMonthlyPerformance({ shift, period });
  async function refresh() {
    const current = await reviewOfficeShift(await site.verify(), await office.snapshot());
    return reviewMonthlyPerformance({ shift: current, period });
  }
  return { site, office, now, advance(ms) { at += ms; }, period, plan, shift, report, refresh };
}

module.exports = { monthlyFixture };
