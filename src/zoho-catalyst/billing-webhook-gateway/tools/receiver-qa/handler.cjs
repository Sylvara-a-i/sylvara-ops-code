// Appended after the retained candidate's bounded reader and HMAC helpers.
const QA_PATH = '/qa/billing-receiver';
const WINDOW_MS = 5 * 60 * 1000;
let acceptedEvent;

module.exports = async function receiveSyntheticEvent(req, res) {
  function finish(status) {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.end();
  }

  const { BILLING_QA_EVENT_ID: eventId, BILLING_QA_KEY: key,
    BILLING_QA_START_MS: startText } = process.env;
  const start = Number(startText);
  const withinWindow = () => Date.now() >= start && Date.now() < start + WINDOW_MS;
  if (!/^qa-[a-f0-9]{32}$/.test(eventId || '') || !/^[a-f0-9]{64}$/.test(key || '') ||
      !/^[0-9]{13}$/.test(startText || '') || !withinWindow() ||
      process.versions.node.split('.')[0] !== '24') return finish(503);

  if (req.url !== QA_PATH || req.method !== 'POST') return finish(404);
  if (req.headers['x-zc-environment'] !== 'Development') return finish(403);
  if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding']) {
    return finish(415);
  }
  const signature = req.headers['x-zoho-webhook-signature'];
  if (typeof signature !== 'string' || !signature) return finish(401);

  let text;
  try {
    const raw = await readRawBodyLimited(req, 512, 3000);
    text = decodeUtf8Strict(raw);
    if (!Buffer.from(text, 'utf8').equals(raw)) return finish(400);
  } catch {
    return finish(400);
  }
  const canonical = buildStringToSign(req.url, 'application/json', text);
  if (!verifyHmacAnySecret([key], signature, canonical).verified) return finish(401);

  // Bind exact bytes to one synthetic fixture. Extract only the validated synthetic reference for the receipt.
  const fixture = /^\{"event":"receiver_qa","event_id":"(qa-[a-f0-9]{32})"\}$/.exec(text);
  if (!fixture || fixture[0] !== text || fixture[1] !== eventId) return finish(422);
  if (!withinWindow()) return finish(503);
  if (acceptedEvent === eventId) return finish(409);
  acceptedEvent = eventId;
  console.info(JSON.stringify({ kind: 'billing_receiver_qa', event_id: fixture[1],
    signature_accepted: true, node: process.versions.node }));
  return finish(204);
};
