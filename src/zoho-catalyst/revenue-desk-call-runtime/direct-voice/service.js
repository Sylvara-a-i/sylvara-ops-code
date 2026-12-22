'use strict';

const { createHmac } = require('node:crypto');
const { check } = require('../sales-demo/ledger');
const { routes } = require('./twilio');

// Kept in the voice factory's private worker registry. Compare independent
// webhook keys and the common effects namespace without retaining credentials.
function routingScope({ visit, guard, journal }, project, webhookSecret) {
  const { selection, accountSid, plan: { route }, twilio } = visit;
  const { seal } = journal;
  check(typeof project === 'string' && twilio.matchesTarget('sip:' + project + '@sip.api.openai.com'));
  return Object.freeze({
    base: route.inboundWebhookUrl,
    ledger: seal('service/effects/1', selection.projectId),
    permit: guard.permit,
    visit: selection.visitKey,
    // A changed line or settings revision still targets the same request.
    journey: seal('service/journey/1', route.binding.environment, route.binding.companyId, route.journeyId),
    line: seal('service/line/1', route.receivingLine),
    account: seal('service/account/1', accountSid.toLowerCase()),
    project: seal('service/project/1', project),
    webhook: createHmac('sha256', webhookSecret).update('direct-voice/service/webhook/1').digest('hex'),
  });
}

/**
 * Build one immutable URL table from previously bound workers. The index
 * supplies the private registry lookup. Each worker authenticates its own
 * exact URL and body. Never choose a fallback worker for a failed request.
 */
function createDirectService(options = {}, lookup) {
  if (options.enabled !== true) return undefined;
  const { workers } = options;
  check(Array.isArray(workers) && workers.length > 0 && typeof lookup === 'function');
  const targets = new Map();
  const bases = [];
  const unique = new Set();
  let ledger;
  for (const worker of workers) {
    const scope = lookup(worker);
    check(scope && typeof worker.handle === 'function');
    const { base } = scope;
    ledger ??= scope.ledger;
    check(ledger === scope.ledger);
    for (const field of ['permit', 'visit', 'journey', 'line', 'account', 'project', 'webhook']) {
      const key = field + ':' + scope[field];
      check(!unique.has(key));
      unique.add(key);
    }
    // Reserve the full callback subtree, including the OpenAI /live route.
    check(!bases.some(other => base.startsWith(other + '/') || other.startsWith(base + '/')));
    bases.push(base);
    for (const step of [...routes, 'live']) {
      const target = step === 'inbound' ? base : base + '/' + step;
      check(!targets.has(target));
      targets.set(target, worker.handle);
    }
  }

  async function handle(request) {
    const target = request instanceof Request && targets.get(request.url);
    if (!target) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    // Preserve the original stream and ingress timing for the consent check.
    return target(request);
  }
  return Object.freeze({ handle });
}

module.exports = { createDirectService, routingScope };
