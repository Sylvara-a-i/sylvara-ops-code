'use strict';

const { check } = require('../sales-demo/ledger');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');
const { readBody } = require('./http-body');

function credential(input) {
  const { keySid, secret } = input;
  check(typeof keySid === 'string' && /^SK[0-9a-fA-F]{32}$/.test(keySid)
    && typeof secret === 'string' && /^[A-Za-z0-9._-]{20,128}$/.test(secret));
  return 'Basic ' + Buffer.from(keySid + ':' + secret, 'ascii').toString('base64');
}

/**
 * One subaccount, independent read and containment keys. The private caller
 * supplies only a bound Call SID. No create, list, redirect or recording API.
 */
function createTwilioTransport({ accountSid, reader, controller, fetchImpl = globalThis.fetch }) {
  check(typeof accountSid === 'string' && /^AC[a-fA-F0-9]{32}$/.test(accountSid)
    && typeof fetchImpl === 'function');
  const read = credential(reader);
  const end = credential(controller);
  check(reader.keySid !== controller.keySid && reader.secret !== controller.secret);
  const base = 'https://api.twilio.com/2010-04-01/Accounts/' + accountSid + '/Calls/';

  async function call(sid, external, terminate) {
    try {
      check(external instanceof AbortSignal && !external.aborted && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
        && typeof sid === 'string' && /^CA[a-fA-F0-9]{32}$/.test(sid));
      const signal = AbortSignal.any([external, AbortSignal.timeout(5000)]);
      const url = base + sid + '.json';
      const headers = { Authorization: terminate ? end : read, Accept: 'application/json', 'Accept-Encoding': 'identity' };
      const init = { method: terminate ? 'POST' : 'GET', headers, signal, redirect: 'error',
        credentials: 'omit', cache: 'no-store' };
      if (terminate) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = 'Status=completed';
      }
      const response = await fetchImpl(url, init);
      try {
        check(!signal.aborted && response.url === url && !response.redirected);
        // A just-created Call may not be visible yet. Only this exact
        // read-only absence can defer admission. Never retry a command.
        if (!terminate && response.status === 404) return null;
        check(response.status === 200
          && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type')));
        const data = parseUniqueJson(await readBody(response, 32768, signal));
        check(data.account_sid === accountSid && data.sid === sid && !signal.aborted);
        if (terminate) {
          // This response acknowledges the command only. Require separate
          // callback and read-only evidence before settling a completed call.
          check(data.direction === 'inbound' && data.parent_call_sid === null && data.status === 'completed');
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
  }

  return Object.freeze({
    readCall: (sid, signal) => call(sid, signal, false),
    endCall: (sid, signal) => call(sid, signal, true),
  });
}

module.exports = { createTwilioTransport };
