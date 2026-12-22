'use strict';

const { development, exact } = require('./development-job/job-identity');
const { check } = require('./ledger');
const { ID } = require('./visit-journal');

function restricted(reader, projectId) {
  exact(reader, ['config', 'credential', 'zcql']);
  const { config, credential, zcql } = reader;
  const { getCurrentUser, getCurrentUserType } = credential;
  check(Object.isFrozen(config) && typeof zcql === 'function');
  return function current() {
    exact(reader, ['config', 'credential', 'zcql']);
    check(reader.config === config && config.projectId === projectId && development(config.environment)
      && reader.credential === credential && reader.zcql === zcql
      && credential.strictScope === true && credential.getCurrentUser === getCurrentUser
      && credential.getCurrentUserType === getCurrentUserType
      && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user');
  };
}

// Catalyst clients can change scope between awaits. No reader may
// continue a lookup or return its result after any identity changes.
function readOnly(client, current) {
  const { config, credential } = client;
  return Object.freeze({ config, credential, zcql: () => ({
    async executeZCQLQuery(sql) {
      current();
      const query = client.zcql();
      current();
      const result = await query.executeZCQLQuery(sql);
      current();
      return result;
    },
  }) });
}

// The host supplies a synchronous assertion for its own authority. Keep it
// separate from the read-only identities. Only arrival needs enrollment.
function bindDirectReaders({ reader, effectAuditor, enrollmentAuditor, projectId }, checkHost = () => {}) {
  check(typeof projectId === 'string' && ID.test(projectId) && typeof checkHost === 'function');
  const identities = [reader, effectAuditor];
  if (enrollmentAuditor !== undefined) identities.push(enrollmentAuditor);
  const guards = identities.map(client => restricted(client, projectId));
  function current() {
    checkHost();
    for (const guard of guards) guard();
    check(new Set(identities.map(client => client.credential)).size === identities.length);
  }
  current();
  return Object.freeze({ reader: readOnly(reader, current), effectAuditor: readOnly(effectAuditor, current),
    ...(enrollmentAuditor !== undefined && { enrollmentAuditor: readOnly(enrollmentAuditor, current) }), current });
}

module.exports = { bindDirectReaders };
