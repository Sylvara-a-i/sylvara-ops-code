'use strict';

const { exact } = require('./development-job/job-identity');
const { check } = require('./ledger');
const { ID } = require('./visit-journal');

function restricted(reader, projectId) {
  exact(reader, ['config', 'credential', 'zcql']);
  const { config, credential, zcql } = reader;
  const { getCurrentUser, getCurrentUserType } = credential;
  check(Object.isFrozen(config) && typeof zcql === 'function');
  return function current() {
    exact(reader, ['config', 'credential', 'zcql']);
    check(reader.config === config && config.projectId === projectId && config.environment === 'Development'
      && reader.credential === credential && reader.zcql === zcql
      && credential.strictScope === true && credential.getCurrentUser === getCurrentUser
      && credential.getCurrentUserType === getCurrentUserType
      && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user');
  };
}

// Catalyst clients can change scope between awaits. Neither user reader
// may continue a lookup or return its result after either identity changes.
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
// separate from the two independent, read-only Catalyst identities.
function bindDirectReaders({ reader, effectAuditor, projectId }, checkHost = () => {}) {
  check(typeof projectId === 'string' && ID.test(projectId) && typeof checkHost === 'function');
  const checkReader = restricted(reader, projectId);
  const checkAuditor = restricted(effectAuditor, projectId);
  function current() {
    checkHost();
    checkReader();
    checkAuditor();
    check(reader.credential !== effectAuditor.credential);
  }
  current();
  return Object.freeze({ reader: readOnly(reader, current), effectAuditor: readOnly(effectAuditor, current), current });
}

module.exports = { bindDirectReaders };
