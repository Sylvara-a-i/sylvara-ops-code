'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { bindDeliveryAudit, isAliasEffects } = require('./catalyst-effects');

function pin(record, keys) {
  check(!types.isProxy(record));
  exact(record, keys);
  const values = keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(record, key);
    check(Object.hasOwn(field, 'value'));
    return field.value;
  });
  function verify() {
    check(Reflect.ownKeys(record).length === keys.length && keys.every((key, i) =>
      Object.getOwnPropertyDescriptor(record, key)?.value === values[i]));
  }
  verify();
  return verify;
}

// Construct the bound client here. A caller-supplied function could send
// before checking the owner, read another inbox, or verify another audience.
function bindMailRole(settings, dependencies) {
  const names = ['submit', 'authenticateArrival', 'readInbox'].filter(name => Object.hasOwn(settings, name));
  const [name] = names;
  const offline = dependencies !== undefined;
  const listener = name === 'authenticateArrival';
  const verifySettings = pin(settings, ['enabled', 'effects', 'keySecret', 'mailFrom', 'qaMailbox', 'now', 'timeoutMs',
    'confirmCurrent', ...names, ...(Object.hasOwn(settings, 'mode') ? ['mode'] : []),
    ...(listener && !offline ? ['origin'] : [])]);
  const { effects, keySecret, mailFrom, qaMailbox, now, timeoutMs, mode = 'alias' } = settings;
  const { projectId } = effects;
  const qualification = mode === 'qualification';
  // This release can only display an independently read request. It may
  // never be given a sender, mailbox, receipt listener or inbox reader.
  if (qualification) check(!name && mailFrom === undefined && qaMailbox === undefined);
  else check(['alias', 'dedicated'].includes(mode) && names.length <= 1);
  if (!name || listener) check(isAliasEffects(effects, listener) && (!listener || mode === 'alias'));
  else if (name === 'submit') check(typeof effects.claimNotification === 'function');
  else check(mode === 'dedicated' && typeof effects.reserveInboxCheck === 'function');
  const requireNoSubmission = bindDeliveryAudit(effects, keySecret, offline);
  const role = settings[name];
  let verifyRole, recheck, client;
  if (offline) {
    pin(dependencies, ['offline']);
    check(dependencies.offline === true && !process.env.X_ZOHO_CATALYST_ENVIRONMENT
      && (qualification || [mailFrom, qaMailbox].every(address => address.endsWith('.invalid')))
      && (!name || typeof role === 'function'));
    client = name && { [name]: role };
  } else if (name === 'submit') {
    verifyRole = pin(role, ['app', 'approval']);
    const { app, approval } = role;
    check(approval.projectId === projectId && approval.mailFrom === mailFrom && approval.qaMailbox === qaMailbox);
    const { createDevelopmentMailSender } = require('./development-mail-transport');
    client = createDevelopmentMailSender({ enabled: true, aliasOnly: true, app, approval, keySecret, now, timeoutMs });
    recheck = (signal, route) => check(approval.visitKey === route.visitKey
      && approval.opensAt === route.opensAt && approval.expiresAt === route.expiresAt);
  } else if (listener) {
    verifyRole = pin(role, ['qualification', 'auditor', 'separateKeys']);
    const { qualification, auditor, separateKeys } = role;
    const { origin } = settings;
    const { createAliasVerifier } = require('./alias-challenge');
    const { developmentHost, requireArrivalHeaders } = require('./alias-arrival');
    const host = developmentHost(origin, projectId);
    check(Array.isArray(separateKeys) && separateKeys.every(k => Buffer.isBuffer(k) && k.length >= 32));
    const verifier = createAliasVerifier({ qualification, auditor, projectId, origin, mailFrom, qaMailbox, now,
      separateKeys: [Buffer.from(keySecret), ...separateKeys.map(k => Buffer.from(k))] });
    const { credential, zcql } = auditor;
    recheck = signal => {
      check(auditor.credential === credential && auditor.zcql === zcql);
      verifier.active(signal);
    };
    client = { authenticateArrival(raw, headers, signal) {
      requireArrivalHeaders(headers, host, projectId);
      return verifier.authenticate(raw, headers, signal);
    } };
  } else if (name === 'readInbox') {
    verifyRole = pin(role, ['projectId', 'orgId', 'mailFrom', 'qaMailbox', 'inboxAccountId', 'inboxFolderId', 'audit']);
    check(role.projectId === projectId && role.mailFrom === mailFrom && role.qaMailbox === qaMailbox);
    const { createZohoMailAdapter } = require('./zoho-mail');
    client = createZohoMailAdapter({ ...role, enabled: true, readerOnly: true, environment: 'Development',
      dataCenter: 'US', keySecret, now, timeoutMs });
    recheck = client.verifyInbox;
  }

  function current(signal, route) {
    signal.throwIfAborted();
    verifySettings();
    verifyRole?.();
    recheck?.(signal, route);
    if (offline) bindDeliveryAudit(effects, keySecret, true);
  }
  return { submit: client?.submit, authenticateArrival: client?.authenticateArrival,
    readInbox: client?.readInbox, requireNoSubmission, current };
}

module.exports = { bindMailRole };
