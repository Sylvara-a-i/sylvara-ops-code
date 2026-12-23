'use strict';

const { exact } = require('../sales-demo/development-job/job-identity');
const { check } = require('../sales-demo/ledger');
const { createNodeHandler } = require('./node-handler');
const { routes } = require('./twilio');

/**
 * Mount carrier on the public ingress. Mount control and operator separately
 * on their private ingresses. No path on one listener can select another role.
 */
function createAuthorityEndpoints(options, lookup) {
  if (options?.enabled !== true) return undefined;
  exact(options, ['enabled', 'line']);
  const { line } = options;
  const pins = lookup(line);
  check(pins);
  const { carrier, control, operator, timeoutMs, operatorTimeoutMs } = pins;
  const reserved = [];
  function listener(url, handle, budget) {
    const { origin, pathname } = new URL(url);
    check(url.length <= 512 && url === origin + pathname && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(pathname));
    check(!reserved.some(other => url === other || url.startsWith(other + '/') || other.startsWith(url + '/')));
    reserved.push(url);
    return createNodeHandler({ enabled: true, origin, handle, timeoutMs: budget,
      ...(url === carrier && { inboundPath: pathname }) });
  }
  // Node's request limit also applies to the full signed callback URL.
  check(routes.every(step => step === 'inbound' || (carrier + '/' + step).length <= 512));
  return Object.freeze({
    carrier: listener(carrier, line.handle, timeoutMs),
    control: listener(control, line.controlHandle, timeoutMs),
    operator: listener(operator, line.operatorHandle, operatorTimeoutMs),
  });
}

module.exports = { createAuthorityEndpoints };
