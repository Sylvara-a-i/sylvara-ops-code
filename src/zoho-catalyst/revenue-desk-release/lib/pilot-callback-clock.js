'use strict';

const { isPilotSchedule } = require('./pilot-plan');
const { inWindow } = require('./coverage-rules');

const minute = 60000;
const week = 168 * 60 * minute;
const instant = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;

/**
 * Compute the office review deadline from the first verified request save.
 * The host must independently confirm that business hours describe actual
 * staffing through the deadline. The receptionist's hours can differ.
 * A bounded lookahead from the save can extend beyond the end of the test.
 * If it cannot prove a deadline, keep the request for manual review.
 */
function pilotCallbackDue(plan, firstSavedAt, staffedThrough) {
  if (!isPilotSchedule(plan) || !instant(firstSavedAt) || !instant(staffedThrough)
    || staffedThrough <= firstSavedAt) return null;
  const { deadline } = plan.followUp;
  let needed = { next_opening: 0, staffed_30: 30, staffed_60: 60 }[deadline] * minute;
  const limit = Math.min(staffedThrough, firstSavedAt + week);
  // Work in elapsed time at each local minute boundary. A spring clock
  // jump adds no fictitious staffed time. A repeated fall hour is real.
  for (let at = firstSavedAt; at < limit;) {
    const next = Math.min(limit, at - at % minute + minute);
    if (inWindow(plan.businessHours, at)) {
      if (needed <= next - at) return at + needed;
      needed -= next - at;
    }
    at = next;
  }
  return null;
}

module.exports = { pilotCallbackDue };
