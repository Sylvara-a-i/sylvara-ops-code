'use strict';

const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { check } = require('../sales-demo/ledger');
const { exact, checkRuntime } = require('../sales-demo/development-job/job-identity');
const { parseTelnyxJson: parseUniqueJson } = require('../sales-demo/telnyx-wire');
const { HEX } = require('../sales-demo/visit-journal');
const { createLiveHost, verifyLiveStart } = require('./live-host');
const { createNodeHandler } = require('./node-handler');

const shutdownMs = 25000;
const stopped = new Set(['no_local_session', 'reconciliation_pending', 'restoration_pending']);

// This process owns one preselected release. No input to an HTTP request
// can select a file, project, operator, destination, credential or deadline.
// Keep the command reader out of the settings path. A host with one file
// reader still uses the same two fixed paths as before.
function loadLiveServer(env, version, readSettings = readFileSync, readCommand = readSettings) {
  if (env.SYLVARA_DEMO_LIVE !== 'enabled') return undefined;
  let settings, key;
  try {
    check(!Object.hasOwn(env, 'X_ZOHO_CATALYST_ENVIRONMENT') && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
    checkRuntime(version);
    check(typeof env.PORT === 'string' && /^[1-9]\d{0,4}$/.test(env.PORT) && Number(env.PORT) <= 65535);
    settings = readSettings('/etc/secrets/sylvara-demo-live.json');
    check(Buffer.isBuffer(settings) && settings.length <= 256 * 1024);
    const selection = parseUniqueJson(settings);
    exact(selection, ['base', 'project', 'policy', 'release', 'previousRelease', 'expiresAt', 'maxCallSeconds',
      'webhookSecret', 'link', 'timeoutMs']);
    const { previousRelease, ...config } = selection;
    check(previousRelease === null || (typeof previousRelease === 'string' && HEX.test(previousRelease)
      && previousRelease !== config.release));
    const { base, expiresAt, timeoutMs } = config;
    const origin = new URL(base).origin;
    check(base.length + '/live'.length <= 512 && expiresAt > Date.now()
      && new URL(config.link.url).origin !== origin);
    // Keep command access in a separate, exact role document. Do not
    // reconstruct credentials from host settings or ambient variables.
    key = readCommand('/etc/secrets/sylvara-demo-command.json');
    check(Buffer.isBuffer(key) && key.length <= 2048);
    const keys = parseUniqueJson(key);
    exact(keys, ['apiKey']);
    check(keys.apiKey !== config.webhookSecret);
    const worker = createLiveHost({ enabled: true, ...config, now: Date.now }, keys);
    return Object.freeze({ port: Number(env.PORT), origin, timeoutMs, worker, previousRelease });
  } catch {
    // File paths, parse failures and SDK messages may contain private data.
    throw new Error('Live worker configuration unavailable.');
  } finally {
    if (Buffer.isBuffer(settings)) settings.fill(0);
    if (Buffer.isBuffer(key)) key.fill(0);
  }
}

/** Resolve once after the listener and the private worker have both drained.
 * The server only receives an already constructed worker, never its keys. */
async function serveLive(serverConfig, { serverFactory = createServer, signals = process, timer = setTimeout } = {}) {
  if (!serverConfig) return 'disabled';
  const { origin, port, timeoutMs, worker } = serverConfig;
  // Already assembled in-process lines use advance(). The file-backed
  // entry always supplies an explicit predecessor, including null on day one.
  const standalone = Object.hasOwn(serverConfig, 'previousRelease');
  const fields = ['port', 'origin', 'timeoutMs', 'worker'];
  exact(serverConfig, standalone ? [...fields, 'previousRelease'] : fields);
  check(Number.isSafeInteger(port) && port > 0 && port <= 65535 && typeof worker?.shutdown === 'function'
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const handle = createNodeHandler({ enabled: true, origin, handle: worker.handle, timeoutMs });
  const finished = Promise.withResolvers();
  const startup = new AbortController();
  let closing = false, failed = false, opening = false;
  function refuse(req, res) {
    res.shouldKeepAlive = false;
    res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' });
    res.end();
  }
  const server = serverFactory({ requestTimeout: timeoutMs, headersTimeout: timeoutMs, maxHeaderSize: 16384 },
    (req, res) => {
      if (closing) return refuse(req, res);
      handle(req, res).catch(() => res.destroy());
    });
  server.on('checkContinue', refuse);
  server.on('checkExpectation', refuse);

  function shutdown() {
    if (closing) return;
    closing = true;
    startup.abort();
    // Close the gate before waiting on I/O. A queued terminal event can
    // still finish. An idle replica must never withdraw a completed visit.
    const closed = opening ? new Promise(resolve => server.close(error => resolve(!error))) : Promise.resolve(true);
    const retired = Promise.resolve().then(() => worker.shutdown());
    const limit = timer(() => {
      server.closeAllConnections();
      finished.resolve('stop_unconfirmed');
    }, shutdownMs);
    Promise.allSettled([closed, retired]).then(([listener, session]) => {
      clearTimeout(limit);
      const state = listener.value && stopped.has(session.value) ? session.value : 'stop_unconfirmed';
      finished.resolve(state);
    });
  }
  function fail() {
    failed = true;
    shutdown();
  }
  signals.on('SIGTERM', shutdown);
  signals.on('SIGINT', shutdown);
  server.on('error', fail);
  try {
    if (standalone) {
      try {
        const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(timeoutMs)]);
        await verifyLiveStart(worker, serverConfig.previousRelease, signal);
        signal.throwIfAborted();
      } catch {
        if (!closing) {
          shutdown();
          await finished.promise;
          return 'start_unconfirmed';
        }
      }
    }
    if (!closing) {
      opening = true;
      try { server.listen({ port, host: '0.0.0.0' }); } catch { fail(); }
    }
    const outcome = await finished.promise;
    return failed ? 'stop_unconfirmed' : outcome;
  } finally {
    signals.off('SIGTERM', shutdown);
    signals.off('SIGINT', shutdown);
  }
}

if (require.main === module) {
  Promise.resolve().then(() => serveLive(loadLiveServer(process.env, process.versions.node)))
    .then(outcome => {
      if (!stopped.has(outcome)) process.exitCode = 1;
      process.stdout.write(outcome + '\n');
    }).catch(() => {
      process.exitCode = 1;
      process.stderr.write('Live worker unavailable.\n');
    });
}

module.exports = { loadLiveServer, serveLive };
