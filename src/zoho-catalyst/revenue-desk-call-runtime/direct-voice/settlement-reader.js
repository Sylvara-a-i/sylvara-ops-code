'use strict';

const { check } = require('../sales-demo/ledger');
const { directSettlementId, exact } = require('../sales-demo/development-job/job-identity');
const { ID } = require('../sales-demo/visit-journal');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');
const { readBody } = require('./http-body');

// The caller has no choice of URL, job, organization or credential. Private
// configuration can name an execution only after the scheduler created it.
// Never use the executing worker's admin client to qualify its own status.
async function readReservedJob({ access, selection, release, job, current, reserved, external, now },
  fetchImpl = globalThis.fetch) {
  try {
    const signal = AbortSignal.any([external, AbortSignal.timeout(4500)]);
    const { organizationId, resolveExecution, getAccessToken } = access;
    const { projectId, opensAt, expiresAt } = job;
    check(typeof organizationId === 'string' && ID.test(organizationId)
      && typeof projectId === 'string' && ID.test(projectId) && projectId === selection.projectId);
    let previous = opensAt;
    function active(until) {
      signal.throwIfAborted();
      current();
      const at = now();
      check(Number.isSafeInteger(at) && at >= previous && at < expiresAt && at < until
        && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
      previous = at;
    }
    active(expiresAt);
    const rows = await resolveExecution(selection, signal);
    check(Array.isArray(rows) && rows.length === 1);
    const [execution] = rows;
    exact(execution, ['organizationId', 'projectId', 'release', 'jobId', 'expiresAt']);
    const { jobId, expiresAt: until } = execution;
    check(execution.organizationId === organizationId && execution.projectId === projectId
      && execution.release === release && Number.isSafeInteger(until)
      && typeof jobId === 'string' && ID.test(jobId));
    // The stored receipt never carries credentials. Resolve a protected
    // read credential only after confirming this execution owns the visit.
    active(until);
    check(reserved(jobId) === true);
    const credential = await getAccessToken(signal);
    active(until);
    check(typeof credential === 'string' && /^[A-Za-z0-9._~+/=-]{16,2048}$/.test(credential));
    const url = 'https://api.catalyst.zoho.com/baas/v1/project/' + projectId + '/job_scheduling/job/' + jobId;
    const response = await fetchImpl(url, {
      method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
      headers: { Authorization: 'Zoho-oauthtoken ' + credential, 'CATALYST-ORG': organizationId,
        Environment: 'Development', Accept: 'application/json', 'Accept-Encoding': 'identity' },
    });
    try {
      active(until);
      check(response.url === url && response.redirected === false && response.status === 200
        && [null, '0'].includes(response.headers.get('age'))
        && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type')));
      const result = parseUniqueJson(await readBody(response, 32768, signal));
      exact(result, ['status', 'data']);
      check(result.status === 'success' && result.data?.job_id === jobId);
      // Discard personal metadata. Apply the executing worker's complete
      // scheduler identity and no-retry checks before returning the ID.
      const verified = directSettlementId(result.data, job);
      active(until);
      return verified;
    } finally {
      if (response.body && !response.body.locked) await response.body.cancel();
    }
  } catch {
    throw new Error('Development request service unconfirmed.');
  }
}

module.exports = { readReservedJob };
