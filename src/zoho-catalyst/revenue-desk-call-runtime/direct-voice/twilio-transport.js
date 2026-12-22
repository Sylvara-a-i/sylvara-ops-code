'use strict';

const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');
const { readBody } = require('./http-body');

function credential(input) {
  const { keySid, secret } = input;
  check(typeof keySid === 'string' && /^SK[0-9a-fA-F]{32}$/.test(keySid)
    && typeof secret === 'string' && /^[A-Za-z0-9._-]{20,128}$/.test(secret));
  return 'Basic ' + Buffer.from(keySid + ':' + secret, 'ascii').toString('base64');
}

// Bind the operation and its one credential at construction. A caller can
// supply only a Call SID and cancellation signal, never the HTTP method.
function callOperation(accountSid, key, fetchImpl, command) {
  check(typeof accountSid === 'string' && /^AC[a-fA-F0-9]{32}$/.test(accountSid)
    && typeof fetchImpl === 'function');
  const authorization = credential(key);
  const base = 'https://api.twilio.com/2010-04-01/Accounts/' + accountSid + '/Calls/';

  return async function call(sid, external) {
    try {
      check(external instanceof AbortSignal && !external.aborted && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
        && typeof sid === 'string' && /^CA[a-fA-F0-9]{32}$/.test(sid));
      const signal = AbortSignal.any([external, AbortSignal.timeout(5000)]);
      const url = base + sid + '.json';
      const headers = { Authorization: authorization, Accept: 'application/json', 'Accept-Encoding': 'identity' };
      const init = { method: command ? 'POST' : 'GET', headers, signal, redirect: 'error',
        credentials: 'omit', cache: 'no-store' };
      if (command) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = command.body;
      }
      const response = await fetchImpl(url, init);
      try {
        check(!signal.aborted && response.url === url && !response.redirected);
        // A just-created Call may not be visible yet. Only this exact
        // read-only absence can defer admission. Never retry a command.
        if (!command && response.status === 404) return null;
        check(response.status === 200
          && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type')));
        const data = parseUniqueJson(await readBody(response, 32768, signal));
        check(data.account_sid === accountSid && data.sid === sid && !signal.aborted);
        if (command) {
          // A response cannot prove enforcement or disconnection. Require
          // callback and read-only evidence before settling a completed call.
          check(data.direction === 'inbound' && data.parent_call_sid === null && data.status === command.expectedStatus);
          return 'acknowledged';
        }
        const { account_sid, status, direction, parent_call_sid, from, to, date_created, end_time, duration } = data;
        return Object.freeze({ account_sid, sid, status, direction, parent_call_sid, from, to, date_created,
          end_time, duration });
      } finally {
        if (response.body && !response.body.locked) await response.body.cancel();
      }
    } catch {
      // Even provider error bodies and request URLs can identify the caller.
      throw new Error('Carrier evidence unavailable.');
    }
  };
}

/** A private settlement worker must never receive a disconnect credential. */
function createTwilioReader(options) {
  exact(options, Object.hasOwn(options, 'fetchImpl') ? ['accountSid', 'reader', 'fetchImpl'] : ['accountSid', 'reader']);
  const { accountSid, reader, fetchImpl = globalThis.fetch } = options;
  exact(reader, ['keySid', 'secret']);
  return Object.freeze({ readCall: callOperation(accountSid, reader, fetchImpl) });
}

/** One subaccount, independent read and containment keys. */
function createTwilioTransport(options) {
  const { accountSid, reader, controller, fetchImpl = globalThis.fetch } = options;
  check(reader.keySid !== controller.keySid && reader.secret !== controller.secret);
  const transport = {
    readCall: callOperation(accountSid, reader, fetchImpl),
    endCall: callOperation(accountSid, controller, fetchImpl, { body: 'Status=completed', expectedStatus: 'completed' }),
  };
  // Only an explicit, fixed setting can add this operation. Neither a
  // prototype default nor a per-request argument can change the limit.
  const limit = Object.getOwnPropertyDescriptor(options, 'parentLimitSeconds');
  if (limit) {
    const seconds = limit.value;
    check(Number.isInteger(seconds) && seconds >= 60 && seconds <= 900
      && reader.keySid.toLowerCase() !== controller.keySid.toLowerCase());
    transport.limitParent = callOperation(accountSid, controller, fetchImpl,
      { body: 'TimeLimit=' + seconds, expectedStatus: 'in-progress' });
  }
  return Object.freeze(transport);
}

module.exports = { createTwilioTransport, createTwilioReader };
