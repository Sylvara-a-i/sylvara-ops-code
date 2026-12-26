'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { createJournal } = require('./journal');
const { signingMaterial } = require('./wire-fixture');
const { progressCodec } = require('../sales-demo/telnyx-progress');
const { intake } = require('../sales-demo/telnyx-intake');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');
const { demoEffects, company, NOW, keySecret, mailFrom, qaMailbox, finalNumber } = require('../sales-demo/demo-fixture');
const { linkFor } = require('../sales-demo/tablet-binding');
const { hash, visitRecord } = require('../sales-demo/visit-journal');
const { takeAliasDispatch } = require('../sales-demo/notifications');
const { authenticateAliasEvent } = require('../sales-demo/alias-event');
const { directVisit, createVisitGuard, deliveryVisit } = require('./visit');
const { createDirectAssignment } = require('./assignment');
const { createDirectVoice, createVisitDelivery } = require('./index');

const disputed = '+12025550104';
const data = { caller_name: 'Alex Sample', customer_type: 'new', callback_number: finalNumber, callback_confirmed: true,
  service_address: '15 Fiction Lane 00010', zip: '00010', service: 'Drains', issue: 'Slow drain', urgency: 'routine',
  summary: 'Fictional visit', requested_action: 'callback', sensitive_data_detected: false };
const originalParent = 'CA' + '1'.repeat(32);

function fixture(id = 'a', db = demoEffects(), { prepared = true, mode = 'alias', secondLine = false, started, ingress,
  material = signingMaterial(), laterVisit = 0, previous, deferAnswer = false, parentBudgetSeconds, applyParentLimit,
  keypadCue, conversation, handset = false, timing, backendTerms } = {}) {
  const source = company(id);
  const { route } = source;
  if (conversation) route.noticeVersion = conversation.noticeVersion;
  if (ingress) route.inboundWebhookUrl = ingress + '/server/demo_direct_carrier/admit';
  const base = NOW + laterVisit;
  const secondCall = secondLine || laterVisit > 0;
  if (id === 'c') source.companyName = 'Orchard Plumbing';
  route.opensAt += laterVisit;
  route.expiresAt += laterVisit;
  if (secondLine) Object.assign(route, { receivingLine: '+12025550103', routeId: 'second-route',
    inboundWebhookUrl: 'https://demo.example.invalid/other' });
  const accountSid = 'AC' + (secondLine ? 'b' : 'a').repeat(32);
  const [parentCode, childCode, label] = id === 'c' ? ['5', '6', 'third']
    : secondCall ? ['3', '4', 'other'] : ['1', '2', 'test'];
  const parent = 'CA' + parentCode.repeat(32);
  const child = 'CA' + childCode.repeat(32);
  const sip = secondCall ? label + '@example.invalid' : 'leg@example.invalid';
  const sessionId = 'live_' + label;
  const webhookId = 'msg_' + label;
  const eventId = 'evt_' + label;
  const project = secondLine ? 'proj_other' : 'proj_test';
  const { bytes: secret, twilio: authToken, openai: webhookSecret, webhookKey } = material;
  const mailKey = randomBytes(32);
  const carrier = { accountSid, project, ...(webhookKey ? { webhookKey } : { authToken }),
    notice: 'https://media.example.invalid/disclose', alternative: 'https://media.example.invalid/fallback',
    maxCallSeconds: 60, ...(parentBudgetSeconds !== undefined && { parentBudgetSeconds }),
    ...(applyParentLimit !== undefined && { applyParentLimit }), ...(keypadCue !== undefined && { keypadCue }),
    ...(conversation !== undefined && { conversation }) };
  const policy = { enabled: true, instructions: 'synthetic-' + id, voice: 'marin',
    backendModel: 'fixture-model', backendInstructions: 'synthetic-workflow', ...backendTerms };
  const state = { at: base, requests: [], messages: [], commands: [], end: [], sequence: 0,
    grant: {}, confirmed: {}, approval: true, active: true };
  const now = () => state.at;
  const selected = { companyName: source.companyName, hours: source.hours, services: [source.services[0]],
    serviceArea: [source.serviceArea[0]] };
  const visit = { companyName: selected.companyName, hours: selected.hours, preset: id === 'a' ? 'drain' : 'heater',
    services: selected.services, serviceArea: selected.serviceArea, expiresAt: base - 5 + 900000 };
  const operator = hash('operator-' + (laterVisit ? 'a' : id));
  const start = started ?? { ROWID: previous ? '4' : '1', EVENT_KIND: 'visit', OPERATION_KEY: previous ?? hash('visit-v1:' + operator),
    CONTENT: JSON.stringify({ operator, at: base - 5, visit }) };
  if (!started) start.REVISION_KEY = hash(JSON.stringify(['visit', start.OPERATION_KEY, start.CONTENT]));
  const { revision, visit: recorded } = visitRecord(start, operator, now);
  assert.deepEqual(recorded, visit);
  const selector = { operator, revision, projectId: '101' };
  if (handset) carrier.handset = require('./handset').prepareHandsetCheck(keySecret, revision, disputed, finalNumber, timing);
  const scope = { ...selector, visit };
  const settings = { source, selected, selector, keySecret, carrier, policy, mode };
  const { plan, release, review } = directVisit(settings);
  const assigned = { ROWID: '2', ...linkFor(scope, plan, keySecret) };
  const link = JSON.parse(assigned.CONTENT);
  state.assigned = prepared ? assigned : null;
  if (prepared) {
    const effects = db.open();
    const { seal } = createJournal({ effects, keySecret, release });
    const permit = seal('permit', selector.projectId, operator, revision);
    const codec = progressCodec({ projectId: effects.projectId, seal, release });
    const { callOperation, progressRow } = createEffectRows(keySecret);
    for (const kind of ['prepare_owner', 'prepared']) {
      const key = 'call_' + seal('journal', kind, permit);
      const operation = callOperation(effects.projectId, 'progress/direct_event', key);
      const content = codec.encode(key, 'direct_event', { owner: randomUUID(), value: { release, visitKey: plan.route.visitKey } });
      const row = progressRow(operation, { content, command: null }, randomUUID());
      db.rows.set(operation, { ...row, ROWID: String(db.rows.size + 1) });
    }
  }
  const reader = { config: Object.freeze({ projectId: '101', environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
    zcql: () => ({ executeZCQLQuery(sql) {
      assert.match(sql, / FROM DemoDirectVisitsV1 WHERE /);
      if (sql.startsWith('SELECT REVISION_KEY, CREATEDTIME')) {
        return [{ REVISION_KEY: state.head ?? revision, CREATEDTIME: new Date(base - 5).toISOString().replace('T', ' ').slice(0, -1) }];
      }
      if (sql.startsWith('SELECT ROWID, OPERATION_KEY')) {
        return sql.includes(' OR OPERATION_KEY') && state.assigned ? [start, state.assigned] : [start];
      }
      if (sql.startsWith('SELECT * FROM DemoDirectVisitsV1 WHERE OPERATION_KEY')) {
        return state.assigned && sql.includes(state.assigned.OPERATION_KEY) ? [state.assigned] : [];
      }
      if (sql.startsWith('SELECT ROWID FROM')) return state.active ? [{ ROWID: '1' }] : [{ ROWID: '1' }, { ROWID: '3' }];
      throw new Error('Unexpected operator read');
    } }) };
  const options = { ...settings, enabled: true, now, timeoutMs: 4000, reader,
    suspendVisit: (target, expected) => {
      assert.equal(expected, release);
      assert.equal(target.revision, revision);
      state.suspended = true;
    },
    readApproval: () => state.approval ? [{ release, status: state.suspended ? 'suspended' : 'verified_active', observedAt: now(),
      expiresAt: route.expiresAt, preMediaIsolation: true, noticeVerified: true, alternativeVerified: true,
      recordingDisabled: true, internalOnly: true, ...state.grant }] : [],
    readConfirmation: target => [{ ...target, status: 'final_confirmed', revision: 2, callbackNumber: finalNumber,
      connectedAtMs: base + 12500, closedAtMs: base + 31500, confirmedAt: base + 21000, ...state.confirmed }] };
  if (handset) {
    Object.assign(state.grant, { handset: carrier.handset, handsetApproved: true });
    const observation = timing === 'hold' ? { status: 'callback_preselected' }
      : { status: 'media_observed', connectedAtMs: base + 12500, closedAtMs: base + 31500 };
    options.readConfirmation = target => state.missing ? [] : [
      { ...target, ...observation, callbackNumber: finalNumber, ...state.confirmed },
    ];
  }
  const privateOptions = () => ({ ...options, effects: db.open(), webhookSecret });
  function voiceOptions(change = {}) {
    return { ...privateOptions(),
      transport: {
        request(input) {
          state.requests.push(input);
          if (input.path.endsWith('/accept')) {
            const { type, ...approved } = input.body.session;
            assert.equal(type, 'live');
            state.snapshot = { ...approved, id: sessionId, status: 'active', expires_at: now() / 1000 + 60, triggers: [] };
          }
          return { status: 200 };
        },
        attach(input) {
          state.socket = input;
          return { send(raw) {
            state.commands.push(JSON.parse(raw));
            return state.afterReply?.();
          }, close() {} };
        },
      },
      readCall: sid => ({ account_sid: accountSid, sid,
        status: sid === parent || state.snapshot ? 'in-progress' : 'ringing', parent_call_sid: sid === parent ? null : parent,
        to: sid === parent ? route.receivingLine : 'sip:' + project + '@sip.api.openai.com',
        from: route.testCaller, date_created: new Date(base + (sid === parent ? 0 : 10000)).toUTCString(),
        direction: sid === parent ? 'inbound' : 'outbound-dial', ...state.rest,
        ...(sid === parent ? state.completed : state.child) }),
      endCall: sid => state.end.push(sid),
      ...(applyParentLimit && { limitParent(sid, signal) {
        assert.equal(sid, parent);
        signal.throwIfAborted();
        state.limits = (state.limits ?? 0) + 1;
        return state.onLimit ? state.onLimit() : 'acknowledged';
      } }), ...change };
  }
  const voice = change => createDirectVoice(voiceOptions(change));
  function twilio(step, fields = {}) {
    const url = route.inboundWebhookUrl + (step === 'inbound' ? '' : '/' + step);
    const leg = step === 'screen' || step === 'leg';
    const progress = step === 'leg';
    const params = { AccountSid: accountSid, CallStatus: 'in-progress',
      ...(leg ? { CallSid: child, ParentCallSid: parent, Direction: 'outbound-dial' }
        : { CallSid: parent, Direction: 'inbound', From: route.testCaller, To: route.receivingLine }),
      ...(progress && { CallbackSource: 'call-progress-events', SequenceNumber: '0', Timestamp: new Date(now()).toUTCString() }),
      ...fields };
    const hmac = webhookKey ? createHmac('sha256', webhookKey.secret) : createHmac('sha1', authToken);
    hmac.update(url + Object.keys(params).sort().map(key => key + params[key]).join(''));
    const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': hmac.digest('base64') });
    if (webhookKey) headers.set('x-twilio-webhooks-signature-settings', 'key=' + webhookKey.id + ',algorithm=HMAC_SHA256');
    return { method: 'POST', url, rawBody: Buffer.from(new URLSearchParams(params).toString()), headers };
  }
  const post = (step, fields, worker = voice()) => worker.twilio(step, twilio(step, fields));
  function incoming(hint = state.hint, headers = [], mediaSecurity = 'srtp') {
    const seconds = Math.floor(now() / 1000);
    const rawBody = Buffer.from(JSON.stringify({ object: 'event', type: 'live.transport.incoming', id: eventId,
      created_at: seconds, data: { type: 'sip', session_id: sessionId, sip_media_security: mediaSecurity, sip_headers: [
        { name: 'X-Sylvara-Link', value: hint }, { name: 'Call-ID', value: sip }, ...headers,
      ] } }));
    const signature = createHmac('sha256', secret).update(webhookId + '.' + seconds + '.').update(rawBody).digest('base64');
    return { rawBody, headers: new Headers({ 'content-type': 'application/json', 'webhook-id': webhookId,
      'webhook-timestamp': String(seconds), 'webhook-signature': 'v1,' + signature }) };
  }
  const send = (type, fields) => state.socket.receive(JSON.stringify({ event_id: 'e_' + ++state.sequence, type, ...fields }));
  async function consent(digits = '1') {
    const play = await post('inbound');
    assert.match(play, /<Play>.*<\/Play><Redirect/);
    assert.doesNotMatch(play, /Gather|Dial/);
    state.at += 5000;
    assert.match(await post('notice'), /<Gather input="dtmf" finishOnKey="" numDigits="2"/);
    state.at += 5000;
    return post('choice', { Digits: digits });
  }
  async function dial() {
    const xml = await consent();
    assert.match(xml, /;transport=tls;secure=true\?X-Sylvara-Link=/);
    assert.doesNotMatch(xml, /Conference|1202555/);
    state.hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
    await post('leg', { CallStatus: 'initiated' });
    state.at += 1000;
  }
  async function screen() {
    state.at = base + 12000;
    assert.equal(await send('session.started', { session: state.snapshot }), 'ready');
    if (deferAnswer) state.answer = twilio('leg', { SequenceNumber: '1' });
    else await post('leg', { SequenceNumber: '1' });
    assert.equal(await post('screen', { SipCallId: sip }), '<Response></Response>');
  }
  async function connect(worker = voice()) {
    await dial();
    assert.equal(await worker.incoming(incoming()), 'attached');
    await screen();
    return worker;
  }
  async function tool(revision, terminal, changes = {}, name = 'submit_intake') {
    const id = 'r_' + state.sequence;
    const delegation = 'd_' + id;
    const response = (type, input) => send('response.event', { delegation_id: delegation, event: { type, ...input } });
    const from = state.commands.length;
    assert.equal(await send('session.delegation.created', { delegation: {
      type: 'delegation', id: delegation, target: 'responses', response_id: id,
    } }), 'pending');
    assert.equal(await response('response.created', { response: { id } }), 'pending');
    const args = name === 'withdraw_consent' ? {} : { ...data, revision, terminal, ...changes };
    const result = await response('response.output_item.done', { item: { type: 'function_call', status: 'completed',
      call_id: 'c_' + id, name, arguments: JSON.stringify(args) } });
    if (result === 'received') {
      const complete = responseId => response('response.completed', { response: {
        ...state.responseTerms, id: responseId, status: 'completed',
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10, input_tokens_details: state.inputTokenDetails } } });
      const outcome = await complete(id);
      if (outcome === 'hold') return outcome;
      assert.equal(outcome, 'completed');
      if (state.commands.slice(from).some(command => command.type === 'response.create')) {
        const next = id + '_next';
        assert.equal(await response('response.created', { response: { id: next } }), 'pending');
        assert.equal(await complete(next), 'completed');
      }
    }
    return result;
  }
  async function corrected(host) {
    const worker = await connect(host);
    state.at = base + 15000;
    assert.equal(await tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
    state.at = base + 22000;
    assert.equal(await tool(2, true), 'received');
    state.at = base + 32000;
    return worker;
  }
  const close = (overrides = {}) => send('session.closed', {
    session: state.snapshot, reason: 'remote_hangup', usage: { seconds: 20 }, ...overrides });
  async function hangup(changes = {}) {
    state.completed = { status: 'completed', end_time: new Date(now()).toUTCString(), duration: '32' };
    state.child = { ...state.completed, duration: '20' };
    await post('closed', { CallStatus: 'completed', CallDuration: '32' });
    await post('exit', { DialCallStatus: 'completed', DialCallSid: child, DialSipCallId: sip, DialBridged: 'true', ...changes });
    await post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  }
  const delivery = { enabled: true, source, selected, selector, keySecret, review, mode, mailFrom, qaMailbox, reader, now,
    timeoutMs: options.timeoutMs, readApproval: options.readApproval, readConfirmation: options.readConfirmation };
  const offline = { offline: true };
  const read = (s = scope, l = link) => createVisitDelivery({ ...delivery, effects: db.alias(false) }, offline).readResult(s, l);
  const sender = () => createVisitDelivery({ ...delivery, effects: db.open(), async submit(packet, context) {
    await takeAliasDispatch(packet, context, plan.route.visitKey)(context.signal);
    state.messages.push(packet);
    if (state.lost) throw new Error('Unknown result');
    return { status: state.rejected ? 'rejected' : 'accepted', operationKey: packet.operationKey,
      messageKey: packet.messageKey, receiptRef: 'synthetic-acceptance' };
  } }, offline);
  const dispatch = () => sender().dispatch();
  function receive(message = state.messages[0]) {
    const raw = Buffer.from(JSON.stringify({ fromAddress: mailFrom, toAddress: qaMailbox, receivedTime: now(),
      subject: 'Demo internal QA request ' + message.operationKey }));
    const signature = createHmac('sha256', mailKey).update(raw).digest('base64');
    const receiver = createVisitDelivery({ ...delivery, effects: db.alias(true),
      authenticateArrival: (bytes, rawHeaders) => authenticateAliasEvent({ raw: bytes, rawHeaders, secret: mailKey,
        from: mailFrom, to: qaMailbox, now: now() }) }, offline);
    return receiver.receive(raw, ['x-hook-signature', signature]);
  }
  const count = kind => [...db.rows.values()].filter(row => row.KIND === kind).length;
  return { state, voice, voiceOptions, options, privateOptions, delivery, sender, twilio, post, consent, dial, incoming, screen, send, connect, corrected,
    tool, close, hangup, dispatch, receive, read, db, count, scope, link, start,
    witness: () => intake(plan, data) };
}

function unassignedVisit(mode = 'alias', started) {
  return pendingAssignment(fixture('a', undefined, { prepared: false, mode, started }));
}

function pendingAssignment(f) {
  const { state, db, scope } = f;
  const { selected, selector, source, keySecret, review, now, timeoutMs, reader, readApproval, mode } = f.delivery;
  const writer = { config: Object.freeze({ environment: 'Development', projectId: selector.projectId }),
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    datastore() { assert.fail('No live SDK'); } };
  const options = { enabled: true, selected, selector, source, keySecret, review, now, timeoutMs,
    reader, readApproval, writer, effects: db.open(), mode };
  const visit = deliveryVisit(options);
  const journal = createJournal({ ...options, release: visit.release });
  const { permit } = createVisitGuard({ ...options, journal, visit });
  const row = linkFor(scope, visit.plan, keySecret);
  const value = { release: visit.release, visitKey: visit.plan.route.visitKey };
  const receipts = () => journal.batch([['prepare_owner', permit], ['prepared', permit]]);
  const inserts = [];
  const offline = { offline: true, async insertAssignment(target, candidate, beforeWrite) {
    assert.equal(target.app, writer);
    assert.equal(target.projectId, selector.projectId);
    assert.deepEqual(candidate, row);
    await state.beforeWrite?.();
    assert.equal(beforeWrite(), true);
    inserts.push(candidate);
    if (state.noWrite) throw new Error('private failure');
    state.assigned = { ROWID: '2', ...candidate };
    await state.afterWrite?.();
    if (state.lost) throw new Error('private acknowledgement lost');
    return state.duplicate ? 'duplicate' : 'success';
  } };
  const open = () => createDirectAssignment(options, offline);
  return { f, state, options, open, offline, journal, permit, value, row, receipts, inserts };
}

// Query the same operator event history from the restricted telephone
// reader. A worker cannot keep reading a private copy of its former head.
function sharedJournal(rows) {
  return () => ({ executeZCQLQuery(sql) {
    assert.match(sql, / FROM DemoDirectVisitsV1 WHERE /);
    if (sql.startsWith('SELECT REVISION_KEY, CREATEDTIME')) {
      return rows.filter(row => row.EVENT_KIND === 'visit').slice(-2).reverse().map(row => ({
        REVISION_KEY: row.REVISION_KEY,
        CREATEDTIME: new Date(JSON.parse(row.CONTENT).at).toISOString().slice(0, -1).replace('T', ' '),
      }));
    }
    const matches = [...sql.matchAll(/(OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})'/g)];
    assert.ok(matches.length);
    const found = rows.filter(row => matches.some(([, field, key]) => row[field] === key));
    return sql.startsWith('SELECT ROWID FROM') ? found.map(({ ROWID }) => ({ ROWID })) : found;
  } });
}

module.exports = { fixture, unassignedVisit, pendingAssignment, sharedJournal, disputed, NOW, parent: originalParent, finalNumber };
