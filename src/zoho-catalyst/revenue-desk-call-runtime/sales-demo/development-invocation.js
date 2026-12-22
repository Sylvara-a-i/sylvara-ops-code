'use strict';

const { isDeepStrictEqual, types } = require('node:util');

// Enrollment and the Mail challenge use the same invocation checks but
// must never need the local call ledger or its database in their packages.
function check(ok) {
  if (!ok) throw new Error('Development invocation unavailable.');
}

// Keep the HTTP body, Telnyx and Mail headers out of SDK initialization.
// A normalized header alone can hide duplicate values on the original request.
function callbackHost(req, origin, projectId) {
  const { headers, headersDistinct } = req;
  check(req.method === 'POST' && !req.aborted && headers && headersDistinct
    && !types.isProxy(headers) && !types.isProxy(headersDistinct)
    && !('adminType' in headers) && !('adminToken' in headers));
  const single = name => {
    const values = headersDistinct[name];
    check(Object.hasOwn(headers, name) && Object.hasOwn(headersDistinct, name)
      && Array.isArray(values) && values.length === 1 && typeof values[0] === 'string'
      && values[0] && headers[name] === values[0]);
    return values[0];
  };
  check(single('host').toLowerCase().replace(/:443$/, '') === new URL(origin).host
    && single('x-zc-projectid') === projectId && single('x-zc-environment').toLowerCase() === 'development');
  const sdk = Object.create(null);
  for (const name of new Set([...Object.keys(headers), ...Object.keys(headersDistinct)])) {
    if (!/^x-zc-/i.test(name)) continue;
    check(name === name.toLowerCase());
    sdk[name] = single(name);
  }
  return Object.freeze({ headers: Object.freeze(sdk) });
}

// Only the checked HTTP host or the scheduler identity's canonical wrapper
// reaches here. These SDK objects share one project authority. Separation
// of provider grants and the independent readers must be verified elsewhere.
function invocationAdmin(host, projectId, initialize) {
  const headers = host.headers ?? host.catalystHeaders;
  check(Object.isFrozen(host) && Object.isFrozen(headers)
    && ('headers' in host) !== ('catalystHeaders' in host)
    && String(headers['x-zc-projectid']) === projectId
    && headers['x-zc-environment'].toLowerCase() === 'development');
  const app = initialize(host, { scope: 'admin' });
  const { config, credential } = app;
  check(config.projectId === projectId && config.environment.toLowerCase() === 'development'
    && typeof config.projectKey === 'string' && config.projectKey.length > 0
    && credential.strictScope === true && credential.getCurrentUser() === 'admin'
    && credential.getCurrentUserType() === 'admin');
  Object.freeze(config);
  return app;
}

// SDK configuration and methods are mutable. Keep the original writer
// or managed connection bound through the last check before each effect.
function pinAdmin(app, projectId, service, environment = 'Development') {
  check(['datastore', 'connections'].includes(service) && !types.isProxy(app) && !types.isProxy(app.credential));
  const { config, credential, authenticateRequest } = app;
  const method = app[service];
  const { getCurrentUser, getCurrentUserType } = credential;
  check(['Development', 'development'].includes(environment)
    && Object.isFrozen(config) && typeof method === 'function' && typeof authenticateRequest === 'function');
  return function current() {
    check(app.config === config && config.projectId === projectId && config.environment === environment
      && app.credential === credential && app[service] === method
      && app.authenticateRequest === authenticateRequest && credential.strictScope === true
      && credential.getCurrentUser === getCurrentUser && credential.getCurrentUserType === getCurrentUserType
      && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin');
  };
}

// Recheck after the stream ends. Reuse the scoped client instead of
// opening the default SDK app on an unfiltered request.
function callbackReader(req, origin, projectId, invocation, app) {
  return input => {
    check(input === req && isDeepStrictEqual(callbackHost(req, origin, projectId), invocation));
    return app;
  };
}

module.exports = { callbackHost, callbackReader, invocationAdmin, pinAdmin };
