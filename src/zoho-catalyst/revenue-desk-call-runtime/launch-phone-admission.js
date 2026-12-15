'use strict';

const { verifyRetellSignature, callLookupKey, keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');
const { e164, identifier, integer, unixMillis, validateLaunchInboundPayload, validateEventEnvelope }
  = require('./functions/revenue_desk_call_gateway/lib/validation');
const { createLaunchCatchHandoff, launchOperationKey, snapshotBinding, bounded } = require('./launch-catch-handoff');

// Offline composition only. The caller cannot choose a route, mint a carrier
// receipt, supply an office destination or call the normalized sender directly.
const reject = Object.freeze({ call_inbound: Object.freeze({ reject: true }) });
const hold = Object.freeze({ outcome: 'admission_hold', handoffAcceptanceConfirmed: false,
  officeAcknowledged: false, deliveryConfirmed: false, runtimeAuthority: false });

function requireMatch(condition) {
  if (!condition) throw new Error('Launch phone evidence unavailable.');
}

function fields(value, keys) {
  requireMatch(value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function single(records) {
  requireMatch(Array.isArray(records) && records.length === 1);
  return records[0];
}

function approvedRoute(input) {
  fields(input, ['binding', 'authorizationId', 'journeyId', 'routeId', 'agentVersion',
    'testCaller', 'receivingLine', 'noticeVersion', 'noticeDurationMs', 'opensAt', 'expiresAt',
    'inboundWebhookUrl', 'routeModifiedAt', 'purpose']);
  const url = new URL(input.inboundWebhookUrl);
  requireMatch(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    && url.href === input.inboundWebhookUrl);
  requireMatch(input.purpose === 'synthetic_launch_qa' && input.testCaller !== input.receivingLine
    && input.opensAt < input.expiresAt);
  return Object.freeze({
    binding: snapshotBinding(input.binding),
    authorizationId: identifier(input.authorizationId, 'authorization'),
    journeyId: identifier(input.journeyId, 'Journey', 96),
    routeId: identifier(input.routeId, 'approved route'),
    agentVersion: integer(input.agentVersion, 'agent version', 1, 1_000_000),
    testCaller: e164(input.testCaller, 'tester'), receivingLine: e164(input.receivingLine, 'line'),
    noticeVersion: identifier(input.noticeVersion, 'notice'),
    noticeDurationMs: integer(input.noticeDurationMs, 'notice duration', 1, 300_000),
    opensAt: unixMillis(input.opensAt, 'opening'), expiresAt: unixMillis(input.expiresAt, 'expiry'),
    inboundWebhookUrl: url.href, routeModifiedAt: unixMillis(input.routeModifiedAt, 'route revision'),
    purpose: input.purpose,
  });
}

// A pinned agent is returned only as an override. The Free Test route's
// one-default-agent readback cannot qualify this imported-number candidate.
function verifyRoute(route, current) {
  const agentFields = ['inbound_agents', 'outbound_agents', 'inbound_sms_agents', 'outbound_sms_agents'];
  fields(current, [...agentFields, 'phone_number', 'phone_number_type', 'last_modification_timestamp',
    'inbound_webhook_url', 'inbound_sms_webhook_url', 'fallback_number']);
  requireMatch(current.phone_number_type === 'custom' && current.phone_number === route.receivingLine
    && current.last_modification_timestamp === route.routeModifiedAt
    && current.inbound_webhook_url === route.inboundWebhookUrl
    && current.inbound_sms_webhook_url === null && current.fallback_number === null
    && agentFields.every(key => Array.isArray(current[key]) && current[key].length === 0));
}

// Reject duplicate JSON members (including escaped equivalents) before trusting
// a last-value-wins projection. In valid JSON each unquoted colon is one member.
function memberCount(json) {
  return json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
}

function authenticated(request, verificationKey, nowMs) {
  fields(request, ['rawBody', 'signatureHeader']);
  const { rawBody, signatureHeader } = request;
  requireMatch(Buffer.isBuffer(rawBody) && rawBody.length <= 64 * 1024);
  const { timestamp } = verifyRetellSignature({ rawBody, signatureHeader, verificationKey, nowMs });
  const text = rawBody.toString('utf8');
  const payload = JSON.parse(text);
  requireMatch(timestamp <= nowMs && memberCount(text) === memberCount(JSON.stringify(payload)));
  return { timestamp, payload };
}

// The independent carrier reader authenticates and reconciles the complete
// trace, including revocation, before returning it. Never build this record
// from SIP headers, caller statements, a vendor timestamp or absence of logs.
function consent(route, evidence, transferRef, signedAt) {
  fields(evidence, ['route', 'status', 'carrierCallRef', 'transferRef', 'consentReceiptRef',
    'noticeStartedAt', 'noticeCompletedAt', 'preConsentAudio', 'digits', 'transferStartedAt']);
  requireMatch(evidence.status === 'verified_active' && evidence.preConsentAudio === 'discarded'
    && evidence.transferRef === transferRef
    && JSON.stringify(approvedRoute(evidence.route)) === JSON.stringify(route));
  const input = single(evidence.digits);
  fields(input, ['digit', 'at']);
  const start = unixMillis(evidence.noticeStartedAt, 'notice start');
  const end = unixMillis(evidence.noticeCompletedAt, 'notice end');
  const pressed = unixMillis(input.at, 'digit time');
  const transfer = unixMillis(evidence.transferStartedAt, 'transfer start');
  requireMatch(input.digit === '1' && route.opensAt <= start && end - start >= route.noticeDurationMs
    && end < pressed && pressed < transfer && transfer <= signedAt && signedAt < route.expiresAt);
  return Object.freeze({ carrierCallRef: identifier(evidence.carrierCallRef, 'carrier call'),
    consentReceiptRef: identifier(evidence.consentReceiptRef, 'consent receipt'),
    transferRef, start, end, pressed, transfer });
}

function sameMapping(actual, expected) {
  fields(actual, Object.keys(expected));
  requireMatch(Object.keys(expected).every(key => actual[key] === expected[key]));
}

/**
 * One approved synthetic Journey. admissions must atomically reserve every
 * identity, then bind a single answered leg and immutable terminal outcome.
 * Only the offline SQLite fixture supplies this contract. No network listener,
 * number-only resolution, default agent or provider runtime is installed.
 */
function createLaunchPhoneCandidate({ approval, admissions, readRoute, readCarrierEvidence, keySecret, eventSecret,
  verificationKey, now = Date.now, timeoutMs = 5000, store, resolveEligibility, handoff,
  readOfficeAcknowledgment }) {
  const route = approvedRoute(approval);
  const { binding, journeyId, authorizationId, routeId, agentVersion } = route;
  requireMatch(typeof verificationKey === 'string' && verificationKey.length >= 24
    && typeof eventSecret === 'string' && eventSecret.length >= 32
    && new Set([verificationKey, keySecret, eventSecret]).size === 3
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && typeof resolveEligibility === 'function' && typeof handoff === 'function'
    && typeof readRoute === 'function' && typeof readCarrierEvidence === 'function'
    && ['claim', 'find', 'attach'].every(name => typeof admissions?.[name] === 'function'));
  const operationKey = launchOperationKey(keySecret, binding, journeyId);
  const routeKey = keyedDigest(keySecret, 'launch-approved-route/1', [JSON.stringify(route)]);

  function clock() {
    const time = unixMillis(now(), 'clock');
    requireMatch(route.opensAt <= time && time < route.expiresAt);
    return time;
  }

  function mappingFor(callKey, proof, signedAt) {
    const admissionKey = keyedDigest(keySecret, 'launch-phone-admission/1',
      [routeKey, callKey, operationKey, signedAt, JSON.stringify(proof)]);
    return Object.freeze({ authorizationId, journeyId, routeId, routeKey,
      carrierCallRef: proof.carrierCallRef, consentReceiptRef: proof.consentReceiptRef,
      transferRef: proof.transferRef, callKey, signedAt, admissionKey, operationKey });
  }

  // A stalled lookup may never produce an override. If a timed-out insert
  // commits later its unique claim stays consumed, with no continuation.
  function deadline() {
    const end = performance.now() + timeoutMs;
    return async operation => {
      const remaining = Math.floor(end - performance.now());
      requireMatch(remaining > 0);
      const result = await bounded(operation, remaining);
      requireMatch(performance.now() < end);
      return result;
    };
  }

  async function evidenceFor(ref, within) {
    verifyRoute(route, single(await within(() => readRoute(route.routeId))));
    const record = single(await within(() => readCarrierEvidence(ref)));
    fields(record, ['consent', 'transfers']);
    return record;
  }

  async function admit(request) {
    try {
      const within = deadline();
      const { payload, timestamp } = authenticated(request, verificationKey, clock());
      const inbound = validateLaunchInboundPayload(payload);
      requireMatch(inbound.fromNumber === route.testCaller && inbound.toNumber === route.receivingLine
        && (inbound.eventTimestamp === null || (route.opensAt <= inbound.eventTimestamp
          && inbound.eventTimestamp <= timestamp)));
      const record = await evidenceFor(inbound.transferRef, within);
      requireMatch(Array.isArray(record.transfers) && record.transfers.length === 0);
      const proof = consent(route, record.consent, inbound.transferRef, timestamp);
      requireMatch(inbound.eventTimestamp === null || inbound.eventTimestamp >= proof.transfer);
      const mapping = mappingFor(callLookupKey(eventSecret, inbound.callId), proof, timestamp);
      // A duplicate, including a re-signed request, never earns another grant.
      requireMatch(await within(() => admissions.claim(mapping)) === true);
      const saved = await within(() => admissions.find(mapping.callKey));
      sameMapping(saved.mapping, mapping);
      requireMatch(saved.terminalKey === null && saved.legRef === null);
      clock();
      return { call_inbound: { override_agent_id: binding.agentId, override_agent_version: agentVersion,
        metadata: { launch_admission: mapping.admissionKey } } };
    } catch { return reject; }
  }

  async function finish(request, intake) {
    try {
      const within = deadline();
      const { payload, timestamp } = authenticated(request, verificationKey, clock());
      const event = validateEventEnvelope(payload);
      const { call } = event;
      fields(call.metadata, ['launch_admission']);
      requireMatch(event.event === 'call_ended' && event.callStatus === 'ended'
        && event.agentId === binding.agentId && event.agentVersion === agentVersion
        && call.direction === 'inbound' && call.to_number === route.receivingLine
        && call.from_number === route.testCaller && event.endTimestamp > event.startTimestamp
        && event.endTimestamp <= timestamp);
      const input = { action: 'capture_and_handoff', binding, logicalRequestId: journeyId,
        intake: structuredClone(intake) };
      const callKey = callLookupKey(eventSecret, event.callId);
      const { mapping } = await within(() => admissions.find(callKey));
      const record = await evidenceFor(mapping.transferRef, within);
      const proof = consent(route, record.consent, mapping.transferRef, mapping.signedAt);
      sameMapping(mapping, mappingFor(callKey, proof, mapping.signedAt));
      requireMatch(call.metadata.launch_admission === mapping.admissionKey
        && mapping.signedAt <= event.startTimestamp);
      if (call.custom_sip_headers !== undefined) {
        fields(call.custom_sip_headers, ['user-to-user']);
        requireMatch(call.custom_sip_headers['user-to-user'] === mapping.transferRef + ';encoding=hex');
      }
      const leg = single(record.transfers);
      fields(leg, ['status', 'parentCallRef', 'transferRef', 'legRef', 'bridgedAt']);
      const legRef = identifier(leg.legRef, 'transfer leg');
      const bridgedAt = unixMillis(leg.bridgedAt, 'bridge time');
      requireMatch(leg.status === 'bridged' && leg.parentCallRef === mapping.carrierCallRef
        && legRef !== mapping.carrierCallRef && leg.transferRef === mapping.transferRef
        && event.startTimestamp <= bridgedAt && bridgedAt < event.endTimestamp);

      const terminalKey = keyedDigest(keySecret, 'launch-phone-terminal/1',
        [mapping.admissionKey, legRef, bridgedAt, JSON.stringify(payload), JSON.stringify(input.intake)]);
      const office = createLaunchCatchHandoff({ binding, keySecret, now: clock, timeoutMs,
        store, table: 'LaunchQaHandoffs', resolveEligibility, readOfficeAcknowledgment, handoff,
        phoneEvidenceKey: terminalKey });
      const first = await within(() => admissions.attach(callKey, legRef, terminalKey));
      requireMatch(typeof first === 'boolean');
      const saved = await within(() => admissions.find(callKey));
      sameMapping(saved.mapping, mapping);
      requireMatch(saved.legRef === legRef && saved.terminalKey === terminalKey);
      clock();
      return await (first === true ? office.process(input) : office.read(input));
    } catch { return hold; }
  }

  return Object.freeze({ admit, finish });
}

module.exports = { createLaunchPhoneCandidate };
