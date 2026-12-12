'use strict';

const QUERY = 'SELECT ROWID FROM LaunchQaHandoffs LIMIT 1';
const READ_TIMEOUT_MS = 5000;

function validId(id) {
  return typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id) && id === id.trim();
}

// A fresh deployment has no read window. IDs and the UTC deadline come only
// from private function configuration. Job parameters cannot select any target.
function createReadJob(env, initialize, now = Date.now) {
  return async function readLaunchQaTable(job, context) {
    let timer;
    try {
      const at = now();
      const until = Date.parse(env.LAUNCH_QA_READ_UNTIL);
      if (env.X_ZOHO_CATALYST_ENVIRONMENT !== 'Development' || !Number.isFinite(until)
        || until <= at || until - at > 15 * 60_000
        || !validId(env.LAUNCH_QA_PROJECT_ID) || !validId(env.LAUNCH_QA_POOL_ID)) {
        throw new Error('Disabled');
      }
      const project = job.getProjectDetails();
      const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
      const params = job.getAllJobParams();
      if (!project || String(project.id) !== env.LAUNCH_QA_PROJECT_ID
        || !pool || String(pool.id) !== env.LAUNCH_QA_POOL_ID || pool.type !== 'Function'
        || !params || Object.getPrototypeOf(params) !== Object.prototype
        || Object.keys(params).length !== 1 || params.mode !== 'read_empty_table') {
        throw new Error('Binding mismatch');
      }
      const app = initialize(context);
      const remaining = Math.min(READ_TIMEOUT_MS, until - now());
      if (remaining <= 0) throw new Error('Read window ended');
      const rows = await Promise.race([
        app.zcql().executeZCQLQuery(QUERY),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Read timed out')), remaining); }),
      ]);
      // Only an empty result is accepted. Neither returned rows nor provider
      // exceptions belong in job logs or job output.
      if (!Array.isArray(rows) || rows.length !== 0 || now() >= until) throw new Error('Read unconfirmed');
    } catch {
      context.closeWithFailure();
      return;
    } finally {
      clearTimeout(timer);
    }
    context.closeWithSuccess();
  };
}

module.exports = { createReadJob };
