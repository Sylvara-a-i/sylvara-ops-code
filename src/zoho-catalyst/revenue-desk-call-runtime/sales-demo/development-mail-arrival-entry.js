'use strict';

const { types } = require('node:util');
const { createDevelopmentAliasHost } = require('./development-alias-host');
const { loadPrivateSource } = require('./development-private-source');
const { check } = require('./ledger');
const { json } = require('../functions/revenue_desk_call_gateway/lib/http');

function frozen(value, names) {
  check(value && !types.isProxy(value) && Object.isFrozen(value)
    && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === names.length
    && names.every(name => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

// Replace the challenge receiver only after independent qualification.
// The protected host selects a single active assignment. The Mail event
// never chooses the operator, destination, connection or configuration.
module.exports = async function receive(req, res) {
  try {
    check(req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(req.url));
    const { binding, host } = loadPrivateSource('demo_mail_arrival');
    const source = host.resolveArrival();
    frozen(source, ['sourceRevision', 'settings', 'qualification', 'writer', 'auditor']);
    const { settings, qualification, writer, auditor } = source;
    frozen(settings, ['enabled', 'binding', 'timeoutMs', 'keySecret', 'eventSecret', 'plans',
      'readConfirmation', 'mail', 'telnyx']);
    const { readback, tablet } = settings.telnyx;
    check(source.sourceRevision === binding.sourceRevision
      && settings.enabled === true && settings.binding.origin === binding.origin
      && settings.binding.job.projectId === binding.projectId && writer.projectId === binding.projectId
      && qualification.binding.origin === binding.origin && qualification.binding.projectId === binding.projectId
      && readback.grant?.app && readback.selector?.projectId === binding.projectId
      && Array.isArray(settings.plans) && settings.plans.length === 1);
    const readers = [auditor, tablet.auditor];
    const clients = [...readers, writer.app, readback.grant.app];
    const credentials = clients.map(client => client.credential).filter(value => value !== undefined);
    check(new Set(clients).size === clients.length && new Set(credentials).size === credentials.length);
    for (const { credential } of readers) {
      if (credential !== undefined) check(credential?.strictScope === true
        && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user');
    }
    const handler = createDevelopmentAliasHost({ writer, auditor, qualification,
      settings: { ...settings, env: process.env, now: Date.now } });
    await handler(req, res);
  } catch {
    if (!res.headersSent && !res.writableEnded) json(res, 409, { accepted: false });
  }
};
