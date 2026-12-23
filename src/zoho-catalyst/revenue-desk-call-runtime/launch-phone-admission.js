'use strict';

const { verifyRetellSignature, callLookupKey, keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');
const { e164, identifier, integer, unixMillis, validateLaunchInboundPayload, validateInboundPayload, validateEventEnvelope }
  = require('./functions/revenue_desk_call_gateway/lib/validation');
const { createLaunchCatchHandoff, launchOperationKey, snapshotBinding, snapshotDemoBinding, bounded } = require('./launch-catch-handoff');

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

function approvedRoute(input, demo = false) {
  fields(input, ['binding', 'authorizationId', 'journeyId', 'routeId', 'agentVersion',
    'testCaller', 'receivingLine', 'noticeVersion', 'noticeDurationMs', 'opensAt', 'expiresAt',
    'inboundWebhookUrl', 'routeModifiedAt', 'purpose', ...(demo ? ['visitKey', 'keypadWindowMs'] : [])]);
  const url = new URL(input.inboundWebhookUrl);
  requireMatch(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    && url.href === input.inboundWebhookUrl);
  requireMatch(input.purpose === (demo ? 'synthetic_demo_qa' : 'synthetic_launch_qa') && input.testCaller !== input.receivingLine
    && input.opensAt < input.expiresAt);
  return Object.freeze({
    binding: demo ? snapshotDemoBinding(input.binding) : snapshotBinding(input.binding),
    ...(demo ? { visitKey: identifier(input.visitKey, 'visit binding', 64),
      keypadWindowMs: integer(input.keypadWindowMs, 'keypad window', 1, input.expiresAt - input.opensAt) } : {}),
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
function consent(route, evidence, transferRef, signedAt, demo) {
  fields(evidence, ['route', 'status', 'carrierCallRef', 'transferRef', 'consentReceiptRef',
    'noticeStartedAt', 'noticeCompletedAt', 'preConsentAudio', 'digits', 'transferStartedAt']);
  requireMatch(evidence.status === 'verified_active' && evidence.preConsentAudio === 'discarded'
    && evidence.transferRef === transferRef
    && JSON.stringify(approvedRoute(evidence.route, demo)) === JSON.stringify(route));
  const input = single(evidence.digits);
  fields(input, ['digit', 'at']);
  const start = unixMillis(evidence.noticeStartedAt, 'notice start');
  const end = unixMillis(evidence.noticeCompletedAt, 'notice end');
  const pressed = unixMillis(input.at, 'digit time');
  const transfer = unixMillis(evidence.transferStartedAt, 'transfer start');
  requireMatch(input.digit === '1' && route.opensAt <= start && end - start >= route.noticeDurationMs
    && (!demo || pressed - end <= route.keypadWindowMs)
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
function createLaunchPhoneCandidate(config) {
  return phoneCandidate(config, false);
}

// The demo has its own approved profile and two signed Zoho correlation
// headers. These identify a lookup only. Neither header is a consent receipt.
function demoHeaders(headers) {
  fields(headers, ['x-logid', 'x-aibridgeuuid']);
  return Object.freeze({ carrierCallRef: identifier(headers['x-logid'], 'carrier call'),
    carrierLegRef: identifier(headers['x-aibridgeuuid'], 'carrier bridge') });
}

function demoInbound(payload) {
  const inbound = validateInboundPayload(payload);
  requireMatch(inbound.agentId === null && inbound.agentVersion === null);
  return { ...inbound, callId: identifier(payload.call_inbound.call_id, 'call ID'),
    ...demoHeaders(payload.call_inbound.custom_sip_headers) };
}

function createDemoPhoneCandidate(config) {
  return phoneCandidate(config, true);
}

function phoneCandidate({ approval, admissions, readRoute, readCarrierEvidence, keySecret, eventSecret,
  verificationKey, now = Date.now, timeoutMs = 5000, store, resolveEligibility, handoff,
  readOfficeAcknowledgment }, demo) {
  const route = approvedRoute(approval, demo);
  const tag = demo ? 'demo_admission' : 'launch_admission';
  const { binding, journeyId, authorizationId, routeId, agentVersion } = route;
  requireMatch(typeof verificationKey === 'string' && verificationKey.length >= 24
    && typeof eventSecret === 'string' && eventSecret.length >= 32
    && new Set([verificationKey, keySecret, eventSecret]).size === 3
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && (demo || (typeof resolveEligibility === 'function' && typeof handoff === 'function'))
    && typeof readRoute === 'function' && typeof readCarrierEvidence === 'function'
    && (demo ? ['claim', 'find'] : ['claim', 'find', 'attach']).every(name => typeof admissions?.[name] === 'function'));
  const operationKey = launchOperationKey(keySecret, binding, journeyId);
  const routeKey = keyedDigest(keySecret, 'launch-approved-route/1', [JSON.stringify(route)]);

  function clock() {
    const time = unixMillis(now(), 'clock');
    requireMatch(route.opensAt <= time && time < route.expiresAt);
    return time;
  }

  function mappingFor(callKey, proof, signedAt, carrierLegRef) {
    const admissionKey = keyedDigest(keySecret, 'launch-phone-admission/1',
      [routeKey, callKey, operationKey, signedAt, JSON.stringify(proof), ...(demo ? [carrierLegRef] : [])]);
    return Object.freeze({ authorizationId, journeyId, routeId, routeKey,
      carrierCallRef: proof.carrierCallRef, consentReceiptRef: proof.consentReceiptRef,
      transferRef: proof.transferRef, callKey, signedAt, admissionKey, operationKey,
      ...(demo ? { carrierLegRef } : {}) });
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

  async function evidenceFor(ref, within, closed = false) {
    // After the line is released its current configuration may belong to a
    // different operator. Only a stored demo admission can settle privately.
    if (!closed) verifyRoute(route, single(await within(() => readRoute(route.routeId))));
    const record = single(await within(() => readCarrierEvidence(ref)));
    fields(record, ['consent', 'transfers']);
    return record;
  }

  async function admit(request) {
    try {
      const within = deadline();
      const { payload, timestamp } = authenticated(request, verificationKey, clock());
      const inbound = demo ? demoInbound(payload) : validateLaunchInboundPayload(payload);
      requireMatch(inbound.fromNumber === route.testCaller && inbound.toNumber === route.receivingLine
        && (inbound.eventTimestamp === null || (route.opensAt <= inbound.eventTimestamp
          && inbound.eventTimestamp <= timestamp)));
      const record = await evidenceFor(demo ? demoHeaders(payload.call_inbound.custom_sip_headers)
        : inbound.transferRef, within);
      requireMatch(Array.isArray(record.transfers) && record.transfers.length === 0);
      const proof = consent(route, record.consent, demo ? inbound.carrierLegRef : inbound.transferRef, timestamp, demo);
      if (demo) requireMatch(proof.carrierCallRef === inbound.carrierCallRef
        && inbound.carrierLegRef !== inbound.carrierCallRef);
      requireMatch(inbound.eventTimestamp === null || inbound.eventTimestamp >= proof.transfer);
      const mapping = mappingFor(callLookupKey(eventSecret, inbound.callId), proof, timestamp, inbound.carrierLegRef);
      // A duplicate, including a re-signed request, never earns another grant.
      requireMatch(await within(() => admissions.claim(mapping)) === true);
      const saved = await within(() => admissions.find(mapping.callKey));
      sameMapping(saved.mapping, mapping);
      requireMatch(saved.terminalKey === null && saved.legRef === null);
      clock();
      return { call_inbound: { override_agent_id: binding.agentId, override_agent_version: agentVersion,
        metadata: { [tag]: mapping.admissionKey } } };
    } catch { return reject; }
  }

  async function verifyTerminal(request, within = deadline()) {
    const closed = demo && admissions.isClosed();
    const currentTime = closed ? () => unixMillis(now(), 'settlement time') : clock;
    const { payload, timestamp } = authenticated(request, verificationKey, currentTime());
    const event = validateEventEnvelope(payload);
    const { call } = event;
    fields(call.metadata, [tag]);
    requireMatch((event.event === 'call_ended' || (demo && event.event === 'call_analyzed')) && event.callStatus === 'ended'
      && event.agentId === binding.agentId && event.agentVersion === agentVersion
      && call.direction === 'inbound' && call.to_number === route.receivingLine
      && call.from_number === route.testCaller && event.endTimestamp > event.startTimestamp
      && event.endTimestamp <= timestamp);
    const callKey = callLookupKey(eventSecret, event.callId);
    const { mapping } = await within(() => admissions.find(callKey));
    const record = await evidenceFor(demo
      ? { carrierCallRef: mapping.carrierCallRef, carrierLegRef: mapping.carrierLegRef }
      : mapping.transferRef, within, closed);
    const proof = consent(route, record.consent, mapping.transferRef, mapping.signedAt, demo);
    sameMapping(mapping, mappingFor(callKey, proof, mapping.signedAt, mapping.carrierLegRef));
    requireMatch(call.metadata[tag] === mapping.admissionKey
      && mapping.signedAt <= event.startTimestamp && event.startTimestamp < route.expiresAt);
    if (demo && call.custom_sip_headers !== undefined) {
      const headers = demoHeaders(call.custom_sip_headers);
      requireMatch(headers.carrierCallRef === mapping.carrierCallRef && headers.carrierLegRef === mapping.carrierLegRef);
    } else if (call.custom_sip_headers !== undefined) {
      fields(call.custom_sip_headers, ['user-to-user']);
      requireMatch(call.custom_sip_headers['user-to-user'] === mapping.transferRef + ';encoding=hex');
    }
    const leg = single(record.transfers);
    fields(leg, ['status', 'parentCallRef', 'transferRef', 'legRef', 'bridgedAt']);
    const legRef = identifier(leg.legRef, 'transfer leg');
    const bridgedAt = unixMillis(leg.bridgedAt, 'bridge time');
    requireMatch(leg.status === 'bridged' && leg.parentCallRef === mapping.carrierCallRef
      && (!demo || legRef === mapping.carrierLegRef) && legRef !== mapping.carrierCallRef && leg.transferRef === mapping.transferRef
      && event.startTimestamp <= bridgedAt && bridgedAt < event.endTimestamp);
    currentTime();
    return { payload, event, callKey, mapping, legRef, bridgedAt };
  }

  async function terminalFor(request, intake, within) {
    const input = { action: 'capture_and_handoff', binding, logicalRequestId: journeyId,
      intake: structuredClone(intake) };
    const { payload, event, callKey, mapping, legRef, bridgedAt } = await verifyTerminal(request, within);
    const terminalKey = keyedDigest(keySecret, 'launch-phone-terminal/1',
      [mapping.admissionKey, legRef, bridgedAt, JSON.stringify(payload), JSON.stringify(input.intake)]);
    return { input, event, callKey, mapping, legRef, terminalKey };
  }

  function officeFor(terminalKey) {
    return createLaunchCatchHandoff({ binding, keySecret, now: clock, timeoutMs,
      store, table: 'LaunchQaHandoffs', resolveEligibility, readOfficeAcknowledgment,
      handoff, phoneEvidenceKey: terminalKey });
  }

  async function requireAttachment({ callKey, mapping, legRef, terminalKey }, within) {
    const saved = await within(() => admissions.find(callKey));
    sameMapping(saved.mapping, mapping);
    requireMatch(saved.legRef === legRef && saved.terminalKey === terminalKey);
    clock();
  }

  async function finish(request, intake) {
    try {
      const within = deadline();
      const terminal = await terminalFor(request, intake, within);
      const { input, callKey, legRef, terminalKey } = terminal;
      const office = officeFor(terminalKey);
      const first = await within(() => admissions.attach(callKey, legRef, terminalKey));
      requireMatch(typeof first === 'boolean');
      await requireAttachment(terminal, within);
      return await (first ? office.process(input) : office.read(input));
    } catch { return hold; }
  }

  // Private QA observation only. The original admission must already own this
  // exact terminal and intake. Never attach a missing leg, settle or send here.
  // Neither keypad assent nor a handoff permits transcript retention or access.
  async function readHistory(request, intake) {
    try {
      const within = deadline();
      const observedAt = clock();
      const terminal = await terminalFor(request, intake, within);
      const { input, event, callKey, terminalKey } = terminal;
      // The earliest observation cannot predate the selected call's end even
      // if the clock moves forward between the start and signature checks.
      requireMatch(event.endTimestamp <= observedAt);
      await requireAttachment(terminal, within);
      const office = officeFor(terminalKey);
      const result = await within(() => office.readHistory(input));
      requireMatch(result.outcome === 'adapter_accepted' && result.operationKey === operationKey);

      // A delayed office read can race withdrawal, a route change or expiry.
      // Verify the signed terminal and current carrier evidence again within
      // the same deadline. Re-observing unchanged facts keeps the same revision.
      const latest = await terminalFor(request, input.intake, within);
      requireMatch(latest.terminalKey === terminalKey);
      await requireAttachment(latest, within);
      // Conversely, the carrier lookup may race a pause or a new receipt.
      // A changed observation requires a new view, never another send.
      const current = await within(() => office.readHistory(input));
      requireMatch(current.outcome === 'adapter_accepted' && current.operationKey === operationKey
        && current.callRevision === result.callRevision && current.handoffStatus === result.handoffStatus);
      const end = clock();
      requireMatch(end >= observedAt && end - observedAt < timeoutMs);
      return Object.freeze({
        schemaVersion: 1, environment: binding.environment, clientId: binding.companyId,
        configurationVersion: binding.configurationVersion, callKey: callKey.slice('call_'.length),
        startedAt: new Date(event.startTimestamp).toISOString(), endedAt: new Date(event.endTimestamp).toISOString(),
        observedAt: new Date(observedAt).toISOString(),
        // A late office acknowledgment changes operational status. Retain
        // the approved copy only while the underlying call remains identical.
        callRevision: result.callRevision,
        historyRevision: keyedDigest(keySecret, 'launch-call-history/1',
          [result.callRevision, result.handoffStatus]),
        handoffStatus: result.handoffStatus, officeAcknowledged: result.officeAcknowledged,
      });
    } catch { return null; }
  }

  return Object.freeze(demo ? { admit, verifyTerminal } : { admit, finish, readHistory });
}

module.exports = { createLaunchPhoneCandidate, createDemoPhoneCandidate, authenticated,
  approvedDemoRoute: input => approvedRoute(input, true) };
