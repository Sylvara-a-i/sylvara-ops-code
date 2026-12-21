'use strict';

const { isDeepStrictEqual, types } = require('node:util');
const { json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { challengeScope, createAliasChallenge } = require('./alias-challenge');
const { developmentSdkReady } = require('./catalyst-insert');
const { loadPrivateSource } = require('./development-private-source');
const { callbackHost, invocationAdmin } = require('./development-invocation');

const target = 'demo_mail_challenge';

function check(ok) {
  if (!ok) throw new Error('Mail challenge unavailable.');
}

function frozenRecord(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Object.isFrozen(value) && Reflect.ownKeys(value).length === names.length
    && names.every(name => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function open({ binding: installed, host }) {
  const { currentChallenge, readCandidate } = host;
  check(!types.isAsyncFunction(currentChallenge) && currentChallenge !== readCandidate);

  // Deployment is independent of the short challenge window. The private
  // source must synchronously attest the same scope on every SDK guard.
  function scope() {
    const decision = currentChallenge();
    frozenRecord(decision, ['target', 'sourceRevision', 'binding']);
    const { binding } = decision;
    check(decision.target === target && decision.sourceRevision === installed.sourceRevision
      && !types.isProxy(binding) && Object.isFrozen(binding));
    challengeScope(binding);
    const at = Date.now();
    check(Object.keys(binding).length === Reflect.ownKeys(binding).length
      && binding.projectId === installed.projectId && binding.origin === installed.origin
      && at >= binding.opensAt && at < binding.expiresAt);
    return binding;
  }
  const binding = scope();
  return createAliasChallenge({
    settings: Object.freeze({ enabled: true, env: process.env, binding, timeoutMs: 4500 }),
    readCandidate,
    ready: () => developmentSdkReady() && isDeepStrictEqual(scope(), binding),
    initialize(req) {
      // Open a client only after signature and challenge verification.
      // A warm delivery must use its own Catalyst context.
      const invocation = callbackHost(req, installed.origin, installed.projectId);
      const sdk = require('zcatalyst-sdk-node');
      return invocationAdmin(invocation, installed.projectId, sdk.initialize.bind(sdk));
    },
  });
}

// Keep the handler's spent flag through warm deliveries, including an
// uncertain write. Cold workers still check the original enrollment slot.
let opened;
module.exports = async function challenge(req, res) {
  try {
    check(req.method === 'POST' && ['/arrival', '/server/demo_mail/arrival'].includes(req.url)
      && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && developmentSdkReady());
    const source = loadPrivateSource(target);
    callbackHost(req, source.binding.origin, source.binding.projectId);
    opened ??= { source, handler: open(source) };
    check(opened.source.binding === source.binding && opened.source.host === source.host);
    await opened.handler(req, res);
  } catch {
    if (!res.headersSent) json(res, 409, { accepted: false });
  }
};
