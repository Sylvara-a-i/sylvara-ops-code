'use strict';

const ringSeconds = 10;

const { createHmac, timingSafeEqual } = require('node:crypto');
const { check } = require('../sales-demo/ledger');
const { line } = require('../sales-demo/evidence');
const { exact } = require('../sales-demo/development-job/job-identity');

const account = /^AC[a-fA-F0-9]{32}$/;
const call = /^CA[a-fA-F0-9]{32}$/;
const routes = ['inbound', 'notice', 'choice', 'leg', 'screen', 'exit', 'closed'];
const xml = value => '<Response>' + value + '</Response>';
const reject = xml('<Reject/>');
const hangup = xml('<Hangup/>');

// Hangup as the first verb answers a ringing call. Only the initial
// webhook can reject before pickup. Never select this from POST fields.
function refusal(step) {
  return step === 'inbound' ? reject : hangup;
}

// Pick a single verifier at startup. An incoming header can confirm the
// approved key and algorithm, but it cannot select another credential.
function signingCredential(carrier, mode) {
  const shared = Object.hasOwn(carrier, 'webhookKey');
  check(shared !== Object.hasOwn(carrier, 'authToken'));
  if (!shared) {
    const secret = carrier.authToken;
    check(typeof secret === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(secret));
    return { secret, algorithm: 'sha1', settings: null };
  }
  check(mode === 'qualification');
  exact(carrier.webhookKey, ['id', 'secret']);
  const { id, secret } = carrier.webhookKey;
  check(typeof id === 'string' && /^webhooks_sharedkey_[A-Za-z0-9]{26}$/.test(id)
    && typeof secret === 'string' && /^[!-~]{32,256}$/.test(secret));
  return { secret, algorithm: 'sha256', settings: 'key=' + id + ',algorithm=HMAC_SHA256' };
}

// Twilio signs the public URL and *all* decoded POST fields, even ones that
// we do not consume. Never reconstruct the URL from forwarding headers.
function verifyPost(request, url, { secret, algorithm, settings }) {
  const { method, headers, rawBody } = request;
  check(method === 'POST' && request.url === url && headers instanceof Headers
    && /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type'))
    && Buffer.isBuffer(rawBody) && rawBody.length > 0 && rawBody.length <= 16384);
  const supplied = headers.get('x-twilio-webhooks-signature-settings');
  check(supplied === settings || (settings !== null && supplied === settings.replace(',', ', ')));
  const signature = headers.get('x-twilio-signature');
  check(typeof signature === 'string' && /^[A-Za-z0-9+/]+=$/.test(signature)
    && signature.length === (settings === null ? 28 : 44));
  const fields = Object.create(null);
  const names = new Set();
  const data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBody);
  const decode = x => decodeURIComponent(x.replace(/\+/g, ' '));
  for (const pair of data.split('&')) {
    const split = pair.indexOf('=');
    check(split > 0 && names.size < 128);
    const key = decode(pair.slice(0, split));
    const value = decode(pair.slice(split + 1));
    check(/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(key) && !names.has(key.toLowerCase())
      && !/[\p{Cc}\p{Cf}]/u.test(value));
    names.add(key.toLowerCase());
    fields[key] = value;
  }
  const mac = createHmac(algorithm, secret).update(url);
  for (const key of Object.keys(fields).sort()) mac.update(key).update(fields[key]);
  check(timingSafeEqual(Buffer.from(signature), Buffer.from(mac.digest('base64'))));
  return fields;
}

function mediaUrl(value) {
  const url = new URL(line(value, 512));
  check(url.protocol === 'https:' && url.href === value && !url.username && !url.password
    && !url.hash && !url.search && !/[<>"'&]/.test(value));
  return value;
}

function progressTime(value) {
  // Voice status callbacks use RFC 2822 UTC. Do not accept Date.parse
  // normalization of a nonexistent day, a local timestamp or another zone.
  const utc = line(value, 40).replace(/ \+0000$/, ' GMT');
  const ms = Date.parse(utc);
  check(Number.isSafeInteger(ms) && new Date(ms).toUTCString() === utc);
  return ms;
}

/** Fixed subaccount and approved notice for a single private visit. */
function createTwilio(carrier, mode) {
  const { route, accountSid, project, notice, alternative, keypadCue, maxCallSeconds } = carrier;
  const signing = signingCredential(carrier, mode);
  check(typeof accountSid === 'string' && account.test(accountSid)
    && typeof project === 'string' && /^proj_[A-Za-z0-9_-]{1,96}$/.test(project)
    && Number.isSafeInteger(maxCallSeconds) && maxCallSeconds > 0 && maxCallSeconds <= 900
    && route.keypadWindowMs % 1000 === 0 && route.keypadWindowMs <= 30000);
  const base = mediaUrl(route.inboundWebhookUrl);
  check(!base.endsWith('/') && mediaUrl(notice) !== mediaUrl(alternative));
  if (keypadCue) check(![notice, alternative].includes(mediaUrl(keypadCue.url)));
  const url = step => step === 'inbound' ? base : base + '/' + step;

  function read(step, request) {
    try {
      check(routes.includes(step));
      const input = verifyPost(request, url(step), signing);
      check(input.AccountSid === accountSid && call.test(input.CallSid)
        && !Object.keys(input).some(key => /^recording/i.test(key)));
      if (step === 'leg' || step === 'screen') {
        check(call.test(input.ParentCallSid) && input.CallSid !== input.ParentCallSid
          && input.Direction === 'outbound-dial');
      } else {
        check(!input.ParentCallSid && input.Direction === 'inbound'
          && input.To === route.receivingLine && input.From === route.testCaller
          && (!input.Called || input.Called === input.To) && (!input.Caller || input.Caller === input.From));
      }
      if (step === 'leg') {
        check(input.CallbackSource === 'call-progress-events'
          && /^(0|[1-9]\d{0,3})$/.test(input.SequenceNumber));
        input.at = progressTime(input.Timestamp);
      } else if (step !== 'closed') {
        check(input.CallStatus === 'in-progress' || (step === 'inbound' && input.CallStatus === 'ringing')
          || (step === 'exit' && input.CallStatus === 'completed'));
      }
      return input;
    } catch {
      return null; // Auth, format and route failures disclose nothing.
    }
  }

  // The entire notice precedes the signed POST. Only the optional cue
  // may be interrupted by a key after the fresh Gather starts.
  const play = xml('<Play>' + notice + '</Play><Redirect method="POST">' + url('notice') + '</Redirect>');
  const collect = xml('<Gather input="dtmf" finishOnKey="" numDigits="2" timeout="' + route.keypadWindowMs / 1000
    + '" actionOnEmptyResult="true" method="POST" action="' + url('choice') + '"'
    + (keypadCue ? '><Play>' + keypadCue.url + '</Play></Gather>' : '/>') + '<Hangup/>');
  const decline = xml('<Play>' + alternative + '</Play><Hangup/>');

  const address = project + '@sip.api.openai.com';
  const target = 'sip:' + address;
  const destination = link => target + ';transport=tls;secure=true?X-Sylvara-Link=' + link;
  // A Twilio Call resource can show just the SIP address. Only readback
  // accepts the bare form. Dial always sends the full secure URI below.
  const targets = link => [address, target, destination(link)];
  const matchesTarget = (to, link) => targets(link).includes(to);
  function dial(link, seconds) {
    check(typeof link === 'string' && /^[a-f0-9]{64}$/.test(link)
      && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= maxCallSeconds);
    // The called leg must execute screening TwiML before the caller joins.
    // A SIP X-header is only a lookup hint, never a company or permission.
    return xml('<Dial callerId="Sylvara" timeout="' + ringSeconds
      + '" answerOnBridge="true" record="do-not-record" timeLimit="' + seconds
      + '" method="POST" action="' + url('exit') + '"><Sip url="' + url('screen') + '" method="POST"'
      + ' statusCallback="' + url('leg') + '" statusCallbackMethod="POST"'
      + ' statusCallbackEvent="initiated answered completed">' + destination(link) + '</Sip></Dial><Hangup/>');
  }
  return Object.freeze({ read, play, collect, decline, dial, matchesTarget, targets, bridge: xml('') });
}

module.exports = { createTwilio, hangup, reject, refusal, progressTime, ringSeconds, routes: Object.freeze(routes) };
