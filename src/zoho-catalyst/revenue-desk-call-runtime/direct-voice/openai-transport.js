'use strict';

const { check } = require('../sales-demo/ledger');

const endpoint = /^\/v1\/live\/sessions\/[A-Za-z0-9_-]{1,192}\/(accept|reject|hangup|attach)$/;
const unavailable = () => new Error('Live transport unavailable.');

function bearer(value) {
  check(typeof value === 'string' && /^[A-Za-z0-9._-]{16,1024}$/.test(value));
  return 'Bearer ' + value;
}

function operation(path, signal) {
  check(signal instanceof AbortSignal && !signal.aborted && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0');
  const match = typeof path === 'string' && endpoint.exec(path);
  check(match);
  return match[1];
}

function encode(action, body) {
  if (action === 'hangup') {
    check(body === undefined);
    return undefined;
  }
  if (action === 'reject') {
    check(body?.status_code === 486);
    return '{"status_code":486}';
  }
  const session = body?.session;
  check(action === 'accept' && session?.type === 'live' && session.model === 'gpt-live-1.2' && session.store === false);
  return JSON.stringify({ session });
}

/**
 * One private project key for both Live transports. Only the server creates
 * this adapter. The session owns deadlines, permissions and exact payloads.
 * Node 24's bundled Undici accepts WSS headers and rejects upgrade redirects.
 */
function createOpenAITransport({ apiKey, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket }) {
  check(typeof fetchImpl === 'function' && typeof WebSocketImpl === 'function');
  const authorization = bearer(apiKey);

  async function request({ method, path, body, signal }) {
    try {
      check(method === 'POST');
      const payload = encode(operation(path, signal), body);
      const url = 'https://api.openai.com' + path;
      const headers = { Authorization: authorization };
      if (payload !== undefined) headers['Content-Type'] = 'application/json';
      const result = await fetchImpl(url, { method, headers, body: payload, signal,
        redirect: 'error', credentials: 'omit', cache: 'no-store' });
      // Never retain an error body. The only supported success is an empty 200.
      try {
        check(!signal.aborted && !result.redirected && result.url === url && result.status === 200);
        if (result.body) {
          const reader = result.body.getReader();
          try { check((await reader.read()).done); }
          finally { reader.releaseLock(); }
        }
        check(!signal.aborted);
        return { status: 200 };
      } finally {
        if (result.body) await result.body.cancel();
      }
    } catch { throw unavailable(); }
  }

  async function attach({ path, receive, disconnect, signal }) {
    check(operation(path, signal) === 'attach' && typeof receive === 'function' && typeof disconnect === 'function');
    return new Promise((resolve, reject) => {
      let socket;
      let open = false;
      let closed = false;

      function close() {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', fail);
        try { socket?.close(); } catch { /* The session separately contains SIP. */ }
      }

      function fail() {
        if (closed) return;
        close();
        if (!open) reject(unavailable());
        else Promise.resolve().then(disconnect).catch(() => {});
      }

      function send(raw) {
        try {
          check(!closed && socket.readyState === 1 && socket.bufferedAmount < 16384
            && typeof raw === 'string' && Buffer.byteLength(raw) <= 1024);
          socket.send(raw);
        } catch { throw unavailable(); }
      }

      try {
        socket = new WebSocketImpl('wss://api.openai.com' + path, { headers: { Authorization: authorization } });
        socket.addEventListener('error', fail);
        socket.addEventListener('close', fail);
        socket.addEventListener('message', event => {
          if (closed) return;
          if (!open || typeof event.data !== 'string') return fail();
          try { Promise.resolve(receive(event.data)).catch(fail); }
          catch { fail(); }
        });
        socket.addEventListener('open', () => {
          if (closed || signal.aborted) return fail();
          open = true;
          // The attach deadline ends here. Stop owns the connected socket.
          signal.removeEventListener('abort', fail);
          resolve(Object.freeze({ send, close }));
        }, { once: true });
        signal.addEventListener('abort', fail, { once: true });
        if (signal.aborted) fail();
      } catch { fail(); }
    });
  }

  return Object.freeze({ request, attach });
}

module.exports = { createOpenAITransport };
