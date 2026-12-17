'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { bindTelnyxReadback, createTelnyxRouteReader, routeConfigurationDigest } = require('./telnyx-route');
const { receptionistTemplate } = require('./telnyx-template');
const { preparePlan } = require('./evidence');
const { company, fixture, NOW, keySecret, origin } = require('./demo-fixture');

const template = receptionistTemplate('openai/gpt-5.4-mini');
const route = preparePlan(company('a'), keySecret).route;
const ref = { routeId: route.routeId, visitKey: route.visitKey };
const accountRef = 'demo-synthetic';
const updated_at = new Date(route.routeModifiedAt).toISOString();
const canaryPath = '/v2/ai/assistants/agent/canary-deploys';

function setup() {
  const agent = {
    id: 'agent', version_id: 'release-7', model: template.model, instructions: 'synthetic fixture',
    enabled_features: ['telephony'], telephony_settings: { supports_unauthenticated_web_calls: false,
      time_limit_secs: 60, recording_settings: { enabled: false }, send_message_history_updates: false,
      send_conversation_message_events: false, conversation_ended_full_history: false },
    post_conversation_settings: { enabled: false }, privacy_settings: { data_retention: false, pii_redaction: 'redact' },
    observability_settings: { status: 'disabled' },
    tools: [{ type: 'hangup', shared: false }, { type: 'webhook', shared: false, webhook: {
      ...structuredClone(template.finalTool.webhook), url: origin + '/final-intake',
      headers: [{ name: 'Authorization', value: 'Bearer {{#integration_secret}}fixture{{/integration_secret}}' }],
    } }],
  };
  const resources = {
    number: { record_type: 'phone_number', id: 'number', status: 'active', phone_number: route.receivingLine,
      country_iso_alpha2: 'US', phone_number_type: 'local', connection_id: 'app', updated_at,
      call_forwarding_enabled: false, call_recording_enabled: false, inbound_call_screening: 'disabled' },
    voice: { record_type: 'voice_settings', id: 'number', connection_id: 'app', inbound_call_screening: 'disabled',
      call_forwarding: { call_forwarding_enabled: false }, call_recording: { inbound_call_recording_enabled: false } },
    voicemail: { enabled: false },
    application: { record_type: 'call_control_application', id: 'app', active: true, updated_at,
      webhook_event_url: route.inboundWebhookUrl, webhook_api_version: '2', webhook_event_failover_url: null,
      inbound: { channel_limit: 1 }, first_command_timeout: true, first_command_timeout_secs: 5,
      redact_dtmf_debug_logging: true },
    media: { media_name: 'notice.wav', updated_at, content_type: 'audio/wav', expires_at: null },
    assistant: agent, version: structuredClone(agent),
    canary: { assistant_id: agent.id, rules: [], created_at: updated_at, updated_at },
  };
  const approval = { ...ref, accountRef, mode: 'offline_synthetic_v04', status: 'verified_active',
    observedAt: NOW - 10, expiresAt: route.expiresAt, modifiedAt: route.routeModifiedAt,
    assistantId: agent.id, assistantVersionId: agent.version_id, model: agent.model,
    noticeVersion: route.noticeVersion, noticeMediaName: resources.media.media_name, noticeSha256: 'e'.repeat(64),
    noticeBytesVerified: true, testCallerVerified: true, immutableRelease: true, canaryDisabled: true,
    toolAuthVerified: true, withdrawalVerified: true, preConsentMediaIsolated: true,
    crossCallMemory: false, autoAnswerAgent: false, fallback: false, maxCallSeconds: 90,
    numberId: 'number', connectionId: 'app', receivingLine: route.receivingLine, testCaller: route.testCaller,
    webhookUrl: route.inboundWebhookUrl, templateDigest: template.digest,
    configurationDigest: routeConfigurationDigest(keySecret, resources) };
  const meta = { page_number: 1, total_pages: 1, total_results: 1 };
  const calls = [];
  const observations = [];
  const state = { at: NOW, status: 200, accountRef, rows: [approval] };
  const paths = {
    '/v2/phone_numbers?filter%5Bconnection_id%5D=app': { data: [resources.number], meta },
    '/v2/phone_numbers/number/voice': { data: resources.voice },
    '/v2/phone_numbers/number/voicemail': { data: resources.voicemail },
    '/v2/call_control_applications/app': { data: resources.application },
    '/v2/media/notice.wav': { data: resources.media },
    '/v2/ai/assistants/agent?fetch_dynamic_variables_from_webhook=false': resources.assistant,
    '/v2/ai/assistants/agent/versions/release-7?include_mcp_servers=true': resources.version,
    [canaryPath]: resources.canary,
  };
  const options = { accountRef, keySecret, now: () => state.at, timeoutMs: 300,
    async readApproval(input) {
      observations.push(input);
      return state.rows;
    },
    async request(input) {
      calls.push(input);
      if (state.intercept) await state.intercept(input);
      return { accountRef: state.accountRef, status: state.status, body: paths[input.path] };
    } };
  return { resources, paths, approval, calls, observations, options, state, meta,
    read: createTelnyxRouteReader(options) };
}

test('Development routing binds both versions of the intake tool to the same isolated Catalyst function', async () => {
  const base = 'https://demo.development.catalystserverless.com';
  const prefix = base + '/server/demo_voice';
  for (const [event, tool, allowed] of [
    [prefix, prefix, true], [base, base, false], [prefix, base, false],
    [prefix, base + '/server/demo_operator', false], [prefix, origin, false],
    ...['https://demo.catalystserverless.com', 'https://demo.development.catalystserverless.com:444']
      .map(url => [url, url, false]),
  ]) {
    const { approval, resources, read } = setup();
    approval.webhookUrl = resources.application.webhook_event_url = event + '/admit';
    resources.assistant.tools[1].webhook.url = prefix + '/final-intake';
    resources.version.tools[1].webhook.url = tool + '/final-intake';
    approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
    assert.equal((await read(ref)).length, allowed ? 1 : 0);
  }
});

test('reads one application and dedicated line by GET, verifies approval twice and exposes only the runtime fields', async () => {
  const f = setup();
  assert.deepEqual(await f.read(ref), [{ visitKey: ref.visitKey, connectionId: 'app', status: 'verified_active',
    receivingLine: route.receivingLine, testCaller: route.testCaller, modifiedAt: route.routeModifiedAt,
    webhookUrl: route.inboundWebhookUrl, noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav',
    assistantId: 'agent', assistantVersionId: 'release-7', model: template.model, templateDigest: template.digest,
    autoAnswerAgent: false, fallback: false, immutableRelease: true, crossCallMemory: false,
    recording: false, retention: false, preConsentMediaIsolated: true }]);
  assert.deepEqual(f.observations, [ref, ref]);
  assert.deepEqual(f.calls.map(c => c.path).sort(), Object.keys(f.paths).sort());
  assert.ok(f.calls.every(c => c.method === 'GET' && c.signal.aborted && !c.body));
  const reversed = Object.fromEntries(Object.entries(f.resources).reverse());
  assert.equal(routeConfigurationDigest(keySecret, reversed), f.approval.configurationDigest);
});

function managed(f, transform = response => response) {
  const { request, ...options } = f.options;
  const connection = { enabled: true, readOnly: true, retries: 0, environment: 'Development',
    connectionId: 'audit', accountRef, expiresAt: NOW + 60000,
    async fetch(url, init) {
      const path = url.slice('https://api.telnyx.com'.length);
      assert.equal(url, 'https://api.telnyx.com' + path);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.deepEqual(init.headers, { accept: 'application/json' });
      const result = await request({ path, signal: init.signal });
      const response = Response.json(result.body);
      return path.includes('/media/') ? transform(response) : response;
    } };
  return { ...options, connection };
}

function worker(f) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { connection, readApproval } = managed(f);
  const commands = [];
  const proofs = [];
  let admission;
  const telnyx = { publicKey, assistantId: 'agent', assistantVersionId: 'release-7',
    toolSecret: 'synthetic-offline-only-tool-access-token', model: template.model, connectionId: 'app',
    noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav', templateRevision: 7,
    readback: { connection, accountRef, readApproval },
    watchdog: { maxStepMs: 10000, maxCallMs: 60000 },
    callIndex: { key: randomBytes(32), readEvidence(ref) {
      proofs.push(ref);
      return [{ ...ref, assistantId: 'agent', assistantVersionId: 'release-7', status: 'observed' }];
    } },
    readConsent(details) {
      return [{ ...details, observedAt: f.state.at, status: 'verified_active', noticeVersion: route.noticeVersion,
        receiptRef: 'receipt-a', preConsentAudio: 'discarded', fullHistory: true, playbackStartedAt: NOW + 200,
        playbackCompletedAt: NOW + 5300, gatherOpenedAt: NOW + 5350, digits: [{ at: NOW + 5500, releasedAt: NOW + 5600,
          digit: '1', held: false, buffered: false }] }];
    },
    effects: { claimCommand: () => randomUUID(), claimNotification: () => null,
      verifyNotification() { assert.fail('unexpected notification'); },
      commit(...args) { assert.equal(args[0], 'admission'); assert.equal(admission, undefined); admission = args; return true; },
      verify(...args) { assert.deepEqual(args, admission); } },
    request({ method, path, body }) {
      assert.equal(method, 'POST');
      commands.push({ path, body });
      return { status: 200, body: { data: { result: 'ok', conversation_id: 'conversation-a' } } };
    } };
  return { telnyx, connection, commands, privateKey, proofs };
}

test('managed worker rejects mixed transports, foreign approvals and cross-purpose GETs before I/O', async () => {
  const f = setup();
  const { telnyx, connection } = worker(f);
  const config = { mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx };
  for (const patch of [{ readRoute: f.read }, { readConversation: () => [] }, { request: connection.fetch },
    { callIndex: { ...telnyx.callIndex, get: f.options.request } }, { watchdog: { ...telnyx.watchdog, get: f.options.request } }]) {
    assert.throws(() => bindTelnyxReadback({ ...config, telnyx: { ...telnyx, ...patch } }));
  }
  assert.throws(() => bindTelnyxReadback({ ...config, mailReaderOnly: true }));
  const bound = bindTelnyxReadback(config);
  assert.equal(Object.hasOwn(bound, 'readback'), false);
  f.approval.connectionId = 'other';
  assert.deepEqual(await bound.readRoute(ref), []);
  const signal = AbortSignal.timeout(500);
  for (const [reader, path] of [[bound.watchdog, '/v2/connections/other/active_calls'],
    [bound.watchdog, '/v2/calls/a/actions/answer'], [bound.watchdog, '/v2/ai/conversations/a'],
    [bound.callIndex, '/v2/calls/v3%3Aa'], [bound.callIndex, '/v2/ai/conversations/a%2Fmessages']]) {
    assert.throws(() => reader.get({ method: 'GET', path, signal }));
  }
  assert.equal(f.calls.length, 0);
});

test('the managed connection must remain current at command dispatch and on direct route approval', async () => {
  const f = setup();
  const { telnyx, commands, connection } = worker(f);
  const bound = bindTelnyxReadback({ mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx });
  const command = action => bound.request({ method: 'POST', path: '/v2/calls/v3%3Asynthetic/actions/' + action, body: {} });
  f.state.at = connection.expiresAt;
  for (const action of ['answer', 'playback_start', 'gather', 'ai_assistant_start']) {
    await assert.rejects(async () => command(action));
  }
  assert.equal(commands.length, 0);
  await command('hangup');
  assert.equal(commands.length, 1);

  const direct = setup();
  const config = managed(direct);
  const read = config.readApproval;
  config.readApproval = async (...args) => {
    const rows = await read(...args);
    if (direct.calls.length === 8) config.connection.enabled = false;
    return rows;
  };
  assert.deepEqual(await createTelnyxRouteReader(config)(ref), []);
  assert.equal(direct.calls.length, 8);
});

test('the monitor must recheck the grant after its final asynchronous evaluation', async () => {
  const { createWatchdog } = require('./telnyx-watchdog');
  const f = setup();
  const { telnyx, connection } = worker(f);
  const bound = bindTelnyxReadback({ mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx });
  const leg = { record_type: 'call', call_session_id: 'session', call_leg_id: 'leg', call_control_id: 'control' };
  f.paths['/v2/connections/app/active_calls'] = { data: [leg], meta: { total_items: 1 } };
  f.paths['/v2/calls/control'] = { data: { ...leg, is_alive: true } };
  const inspect = createWatchdog({ settings: bound.watchdog, connectionId: 'app', timeoutMs: 300, now: f.options.now,
    evaluate: async () => async () => { connection.enabled = false; return NOW + 1; },
    stop: () => assert.fail('unexpected command'), unresolved: () => false });
  assert.equal(await inspect(), 'hold');
  assert.equal(connection.enabled, false);
});

async function signedWorker(t, configure) {
  const f = setup();
  const desk = fixture(t);
  const candidate = worker(f);
  configure?.(candidate);
  const { telnyx, commands, privateKey } = candidate;
  const app = desk.start({ telnyx });
  assert.equal((await desk.post('prepare', 0, 'operations', app)).status, 303);
  const leg = { call_session_id: 'session-a', call_leg_id: 'leg-a', call_control_id: 'v3:synthetic' };
  const active = '/v2/connections/app/active_calls';
  const status = '/v2/calls/v3%3Asynthetic';
  const conversation = '/v2/ai/conversations/conversation-a';
  f.paths[active] = { data: [{ record_type: 'call', ...leg }], meta: { total_items: 1, next: null, previous: null } };
  f.paths[status] = { data: { record_type: 'call', ...leg, is_alive: true } };
  f.paths[conversation] = { data: { id: 'conversation-a', metadata: { assistant_id: 'agent' } } };
  async function send(type, ms, fields = {}) {
    const at = f.state.at = desk.state.at = NOW + ms;
    const body = Buffer.from(JSON.stringify({ data: { id: randomUUID(), record_type: 'event', event_type: 'call.' + type,
      occurred_at: new Date(at).toISOString(), payload: { ...leg, connection_id: 'app', ...fields } } }));
    const timestamp = String(Math.floor(at / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    const headers = new Headers({ 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') });
    return app.telnyx.receive({ body, headers });
  }
  const initiate = () => send('initiated', 10, { direction: 'incoming', from: route.testCaller, to: route.receivingLine });
  async function gather() {
    assert.equal(await initiate(), 'observed');
    assert.equal(await send('answered', 100), 'observed');
    assert.equal(await send('playback.started', 200), 'observed');
    assert.equal(await send('playback.ended', 5300, { media_name: 'notice.wav', overlay: false, status: 'completed' }), 'observed');
    assert.equal(await send('dtmf.received', 5500, { digit: '1' }), 'observed');
    return send('gather.ended', 6700, { digits: '1', status: 'valid', gather_id: commands.at(-1).body.gather_id });
  }
  return { ...candidate, app, desk, f, status, send, initiate, gather };
}

test('reader revoked during final route approval cannot answer the signed leg', async t => {
  const { initiate, commands, connection } = await signedWorker(t, ({ telnyx, connection }) => {
    const read = telnyx.readback.readApproval;
    let checks = 0;
    telnyx.readback.readApproval = async (...args) => {
      const rows = await read(...args);
      // The initial route and the claimed answer each check approval before and after the GETs.
      if (++checks === 4) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await initiate(), 'hold');
  assert.equal(connection.enabled, false);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['hangup']);
});

test('reader revoked during the last consent check prevents AI start and permits containment', async t => {
  const { gather, commands, connection } = await signedWorker(t, ({ telnyx, connection }) => {
    const read = telnyx.readConsent;
    let checks = 0;
    telnyx.readConsent = async (...args) => {
      const rows = await read(...args);
      if (++checks === 2) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await gather(), 'hold');
  assert.equal(connection.enabled, false);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['answer', 'playback_start', 'gather', 'hangup']);
});

test('reader revoked during monitor evidence cannot report an active watch', async t => {
  const { app, gather, send, proofs, connection } = await signedWorker(t, ({ telnyx, connection, proofs }) => {
    const read = telnyx.callIndex.readEvidence;
    telnyx.callIndex.readEvidence = async (...args) => {
      const rows = await read(...args);
      if (proofs.length === 2) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await gather(), 'started');
  assert.equal(await send('conversation.created', 6800, { conversation_id: 'conversation-a' }), 'waiting');
  assert.equal(await app.telnyx.inspect(), 'hold');
  assert.equal(connection.enabled, false);
  assert.equal(proofs.length, 2);
});

test('signed admission, private conversation and monitor share one bounded Development reader', async t => {
  const { f, desk, app, connection, commands, proofs, gather, send, status } = await signedWorker(t);
  assert.equal(await gather(), 'started');
  assert.equal(proofs.length, 0);
  assert.equal(await send('conversation.created', 6800, { conversation_id: 'conversation-a' }), 'waiting');
  assert.equal(await app.telnyx.inspect(), 'watching');
  assert.equal(proofs.length, 2);
  assert.ok(proofs.every(ref => ref.conversationId === 'conversation-a' && !ref.terminal));
  assert.deepEqual(new Set(f.calls.map(c => c.path)), new Set(Object.keys(f.paths)));
  f.paths[status].errors = [{ code: 'partial' }];
  assert.equal(await app.telnyx.inspect(), 'hold');
  const count = f.calls.length;
  connection.enabled = false;
  assert.equal(await app.telnyx.inspect(), 'hold');
  assert.equal(f.calls.length, count);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['answer', 'playback_start', 'gather', 'ai_assistant_start']);
  assert.equal(desk.state.submitted.length, 0);
});

test('a managed route connection reads only the approved resources and never accepts broader access', async () => {
  const f = setup();
  const config = managed(f);
  for (const patch of [{ enabled: false }, { accountRef: 'other' }, { environment: 'Production' },
    { readOnly: false }, { retries: 1 }, { fetch: globalThis.fetch }, { expiresAt: NOW }]) {
    assert.throws(() => createTelnyxRouteReader({ ...config, connection: { ...config.connection, ...patch } }));
  }
  assert.throws(() => createTelnyxRouteReader({ ...config, request: f.options.request }));
  assert.equal(f.calls.length, 0);
  const read = createTelnyxRouteReader(config);
  assert.equal((await read(ref)).length, 1);
  assert.deepEqual(f.calls.map(x => x.path).sort(), Object.keys(f.paths).sort());
  config.connection.connectionId = 'changed';
  assert.deepEqual(await read(ref), []);
  assert.equal(f.calls.length, 8);
});

test('route inspection holds on body ambiguity, rate limits, redirects or lost connection identity', async () => {
  const json = { headers: { 'content-type': 'application/json' } };
  for (const transform of [
    () => Response.redirect('https://example.invalid/'),
    () => Response.json({}, { status: 429 }),
    () => new Response('<html/>'),
    () => new Response(Buffer.from([0xff]), json),
    async r => new Response('{"data":null,' + (await r.text()).slice(1), json),
    async r => new Response(' '.repeat(256 * 1024) + await r.text(), json),
    () => { throw new Error('private transport failure'); },
  ]) {
    const f = setup();
    const read = createTelnyxRouteReader(managed(f, transform));
    assert.deepEqual(await read(ref), []);
    assert.equal(f.calls.length, 8);
  }
  const f = setup();
  const config = managed(f, r => { config.connection.readOnly = false; return r; });
  assert.deepEqual(await createTelnyxRouteReader(config)(ref), []);
});

test('no endpoint is queried on unknown, stale, unbound or unsupported permission', async () => {
  for (const patch of [{ accountRef: 'other' }, { visitKey: 'f'.repeat(64) }, { routeId: 'elsewhere' },
    { mode: 'production' }, { observedAt: NOW + 1 }, { expiresAt: NOW }, { status: 'revoked' },
    { numberId: '../wrong' }, { noticeMediaName: '../notice' }, { connectionId: 'other?bad' },
    { canaryDisabled: false }, { immutableRelease: false }, { preConsentMediaIsolated: undefined },
    { autoAnswerAgent: true }, { fallback: true }, { testCallerVerified: false }, { crossCallMemory: true },
    { noticeBytesVerified: false }, { toolAuthVerified: false }, { withdrawalVerified: false },
    { model: 'default' }, { templateDigest: '0'.repeat(64) }]) {
    const f = setup();
    Object.assign(f.approval, patch);
    assert.deepEqual(await f.read(ref), []);
    assert.equal(f.calls.length, 0);
  }
  const f = setup();
  assert.deepEqual(await f.read({ ...ref, connectionId: 'other' }), []);
  f.state.rows.push(f.approval);
  assert.deepEqual(await f.read(ref), []);
  assert.equal(f.calls.length, 0);
});

test('approved route requires an explicit empty rule list for the same assistant, even after re-pinning', async () => {
  for (const change of [
    c => c.assistant_id = 'different',
    c => delete c.rules,
    c => c.rules = null,
    c => c.rules = {},
    c => c.rules.push({ match: [], serve: { rollout: [{ version_id: 'other', weight: 25 }] } }),
    c => c.default_version = 'other',
    c => delete c.updated_at,
    c => c.created_at = new Date(route.routeModifiedAt + 1).toISOString(),
    c => c.updated_at = new Date(NOW).toISOString(),
  ]) {
    const f = setup();
    change(f.resources.canary);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('routing readback cannot be omitted, change since approval or interpret a 404 as disabled', async () => {
  const f = setup();
  const { canary, ...previous } = f.resources;
  assert.throws(() => routeConfigurationDigest(keySecret, previous));
  canary.created_at = new Date(route.routeModifiedAt - 1000).toISOString();
  assert.notEqual(routeConfigurationDigest(keySecret, f.resources), f.approval.configurationDigest);
  assert.deepEqual(await f.read(ref), []);
  canary.created_at = updated_at;
  const read = createTelnyxRouteReader({ ...f.options, async request(input) {
    const response = await f.options.request(input);
    if (input.path === canaryPath) response.status = 404;
    return response;
  } });
  assert.deepEqual(await read(ref), []);
  delete f.paths[canaryPath];
  assert.deepEqual(await f.read(ref), []);
});

test('unsafe route, tool or privacy settings cannot be accepted even when included in a review digest', async () => {
  for (const change of [
    r => r.number.status = 'pending', r => r.number.phone_number = route.testCaller,
    r => r.number.call_recording_enabled = true, r => r.number.connection_id = 'elsewhere',
    r => r.voice.call_recording.inbound_call_recording_enabled = true,
    r => r.voice.call_forwarding.forwards_to = route.testCaller, r => r.voicemail.enabled = true,
    r => r.application.first_command_timeout = false, r => r.application.webhook_api_version = '1',
    r => r.application.webhook_event_failover_url = origin, r => r.application.active = false,
    r => delete r.application.inbound, r => r.application.inbound.channel_limit = 2,
    r => r.application.inbound.sip_subdomain = 'alternate',
    r => r.application.outbound = { outbound_voice_profile_id: 'profile' },
    r => r.media.expires_at = new Date(NOW + 1).toISOString(), r => r.media.media_name = 'other.wav',
    r => r.assistant.version_id = 'other', r => delete r.version.version_id, r => r.version.model = 'other',
    r => r.assistant.telephony_settings.recording_settings.enabled = true,
    r => r.assistant.telephony_settings.send_message_history_updates = true,
    r => r.assistant.telephony_settings.time_limit_secs = 300, r => delete r.version.privacy_settings,
    r => r.assistant.privacy_settings.pii_redaction = 'disabled', r => delete r.version.privacy_settings.pii_redaction,
    r => r.version.mcp_servers = [{}], r => r.assistant.conversation_flow = {},
    r => r.assistant.external_llm = {}, r => r.version.fallback_config = {},
    r => r.assistant.tools[0].shared = true, r => r.version.tools[1].webhook.url = origin,
    r => r.assistant.dynamic_variables = { company_name: 'Other' },
    r => r.version.tools[1].webhook.preset_query_params = { destination: 'elsewhere' },
    r => r.assistant.tools[1].webhook.headers = [], r => r.version.tools[1].webhook.preset_body_fields = {},
    r => r.assistant.tools[1].webhook.body_parameters.additionalProperties = true,
  ]) {
    const f = setup();
    change(f.resources);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('configuration drift, pagination, mixed accounts, ambiguous reads or revocation leave no usable route', async () => {
  for (const change of [
    f => f.resources.assistant.instructions = 'changed', f => f.resources.application.dtmf_type = 'Inband',
    f => f.meta.total_results = 2, f => f.meta.total_pages = 2, f => f.state.status = 429,
    f => f.state.accountRef = 'other', f => f.state.intercept = () => { throw new Error('private'); },
    f => f.state.intercept = () => { f.state.at = f.approval.expiresAt; },
    f => f.state.intercept = () => { f.approval.status = 'revoked'; },
    f => f.state.intercept = () => { f.approval.noticeSha256 = 'd'.repeat(64); },
    f => delete f.paths['/v2/media/notice.wav'],
    f => f.paths['/v2/phone_numbers/number/voice'].errors = [{}],
  ]) {
    const f = setup();
    change(f);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('an operator cancellation stops the current route read and any final approval', async () => {
  const f = setup();
  const parent = new AbortController();
  assert.deepEqual(await f.read(ref, AbortSignal.abort()), []);
  assert.equal(f.observations.length, 0);
  f.state.intercept = () => parent.abort();
  assert.deepEqual(await f.read(ref, parent.signal), []);
  assert.equal(f.observations.length, 1);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].signal.aborted);
});

test('one deadline aborts stalled reads without retries or any late approval', async () => {
  const f = setup();
  const release = Promise.withResolvers();
  f.state.intercept = () => release.promise;
  const read = createTelnyxRouteReader({ ...f.options, timeoutMs: 20 });
  assert.deepEqual(await read(ref), []);
  assert.equal(f.calls.length, 8);
  assert.ok(f.calls.every(c => c.signal.aborted));
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.observations.length, 1);
});

test('the actual admission handler answers only when its independent route reader matches the live visit', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const scenario of ['wrong webhook', 'alternate version', 'approved']) {
    const f = setup();
    const commands = [];
    const desk = fixture(t);
    const valid = scenario === 'approved';
    if (scenario === 'wrong webhook') f.resources.application.webhook_event_url = origin + '/wrong';
    if (scenario === 'alternate version') {
      f.resources.canary.rules.push({ match: [{ attribute: 'from', operator: 'in', values: [route.testCaller] }],
        serve: { version_id: 'other' } });
      f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    }
    const app = desk.start({ telnyx: { publicKey, assistantId: 'agent', assistantVersionId: 'release-7',
      toolSecret: 'synthetic-offline-only-tool-access-token', model: template.model, connectionId: 'app',
      noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav', templateRevision: 7,
      readRoute: f.read, readConsent: () => [], readConversation: () => [],
      effects: { commit: () => false, verify: () => false,
        claimNotification: () => null, verifyNotification() { assert.fail('unexpected notification'); },
        claimCommand: () => '00000000-0000-4000-8000-000000000001' },
      request({ path }) { commands.push(path); return { status: 200, body: { data: { result: 'ok' } } }; } } });
    assert.equal((await desk.post('prepare', 0, 'operations', app)).status, 303);
    const body = Buffer.from(JSON.stringify({ data: { id: 'event-1', record_type: 'event', event_type: 'call.initiated',
      occurred_at: new Date(NOW).toISOString(), payload: { connection_id: 'app', call_session_id: 'session-a',
        call_leg_id: 'leg-a', call_control_id: 'v3:synthetic', direction: 'incoming',
        to: route.receivingLine, from: route.testCaller } } }));
    const timestamp = String(Math.floor(NOW / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    const headers = new Headers({ 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') });
    assert.equal(await app.telnyx.receive({ body, headers }), valid ? 'observed' : 'hold');
    assert.deepEqual(commands, valid ? ['/v2/calls/v3%3Asynthetic/actions/answer'] : []);
  }
});
