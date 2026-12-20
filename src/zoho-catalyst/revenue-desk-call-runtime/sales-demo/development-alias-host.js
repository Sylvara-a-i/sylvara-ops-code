'use strict';

const { types } = require('node:util');
const { createAliasWebhook } = require('./alias-webhook');
const { TABLE } = require('./catalyst-effect-records');
const { createAliasEffects } = require('./catalyst-effects');
const { insertEffectOnce } = require('./catalyst-effect-insert');
const { developmentSdkReady } = require('./catalyst-insert');
const { exact } = require('./evidence');
const { check } = require('./ledger');

const sdk = Object.freeze({
  ready: developmentSdkReady,
  initialize: request => require('zcatalyst-sdk-node').initialize(request),
  insert: insertEffectOnce,
});

// The reader needs its own effects capability. Copying its settings without
// retaining these checks would hide a host withdrawal during asynchronous reads.
function pin(source) {
  check(source && !types.isProxy(source) && Object.getPrototypeOf(source) === Object.prototype);
  const fields = Object.keys(source);
  const values = fields.map(key => Object.getOwnPropertyDescriptor(source, key).value);
  function current() {
    check(Reflect.ownKeys(source).length === fields.length && fields.every((key, i) => {
      const field = Object.getOwnPropertyDescriptor(source, key);
      return field?.enumerable && Object.hasOwn(field, 'value') && field.value === values[i];
    }));
  }
  current();
  return current;
}

// Private delivery library only. The host supplies pinned clients and a
// protected key reader. No request can select an app, rule or destination.
function createDevelopmentAliasHost(host, transport = sdk) {
  if (host?.settings?.enabled !== true) return undefined;
  exact(host, ['settings', 'qualification', 'writer', 'auditor']);
  exact(transport, ['ready', 'initialize', 'insert']);
  const { settings, qualification, writer, auditor } = host;
  const { now, telnyx, keySecret, timeoutMs } = settings;
  const { ready, initialize, insert } = transport;
  const grant = telnyx?.readback?.grant;
  if (grant) check(grant.app !== writer.app && grant.app !== auditor);
  const pins = [host, transport, settings, telnyx, telnyx?.tablet, writer, qualification].map(pin);
  const roles = [ready, initialize, insert, qualification.readCandidate];
  check(roles.every(fn => typeof fn === 'function') && new Set(roles).size === roles.length
    && typeof now === 'function'
    && settings.mail?.aliasOnly === true && Object.hasOwn(telnyx, 'readback')
    && !Object.hasOwn(telnyx, 'effects') && writer.app !== telnyx.tablet.auditor
    && typeof auditor?.zcql === 'function');
  const current = () => pins.forEach(validate => validate());
  const effects = createAliasEffects({ environment: 'development', table: TABLE, writer, auditor,
    keySecret, timeoutMs }, (target, row, beforeWrite) => {
    function currentInsert() {
      current();
      check(ready() === true && target.app === writer.app && row.KIND === 'alias_arrival');
      return beforeWrite();
    }
    currentInsert();
    return insert(target, row, currentInsert);
  });
  return createAliasWebhook({
    settings: { ...settings, telnyx: { ...telnyx, effects }, now() { current(); return now(); } },
    qualification,
    initialize(request) {
      current();
      check(ready() === true);
      return initialize(request);
    },
  }, ready);
}

module.exports = { createDevelopmentAliasHost };
