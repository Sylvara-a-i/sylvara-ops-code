'use strict';

const { HEX, ID, requireState } = require('./visit-journal');

// A warm instance can serve successive visits. Never evict an older Job
// to make room: its late replay could otherwise consume the next visit.
// Scheduler verification and durable effect ownership still apply on
// every invocation, including a cold worker with empty local sets.
const MAX_JOBS = 4096;

function visitAttempts() {
  const jobs = new Set(), revisions = new Set(), visits = new Set();
  return function begin(job) {
    const details = job.getJobDetails();
    const id = details.job_id;
    requireState(typeof id === 'string' && ID.test(id) && jobs.size < MAX_JOBS && !jobs.has(id));
    jobs.add(id);
    requireState([undefined, null, '', id].includes(details.parent_job_id)
      && [undefined, null, 0].includes(details.retried_count));
    let used = false;
    return function consume(revision, visitKey, expiresAt, now) {
      requireState(!used);
      used = true;
      requireState(job.getJobDetails().job_id === id
        && typeof revision === 'string' && HEX.test(revision)
        && typeof visitKey === 'string' && HEX.test(visitKey)
        && !revisions.has(revision) && !visits.has(visitKey));
      // Spend both dimensions together before the timing and startup
      // checks. A failed start is never authority to try again.
      revisions.add(revision);
      visits.add(visitKey);
      requireState(Number.isSafeInteger(now) && now > 0 && Number.isSafeInteger(expiresAt) && now < expiresAt);
    };
  };
}

module.exports = { visitAttempts };
