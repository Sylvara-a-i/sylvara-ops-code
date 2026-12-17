'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const packageRoot = path.resolve(__dirname, '..');
const recordId = '10000000001';
const leadRecovery = {
  beforeRequest: 'No link was requested. Reopen the intended Lead and check CRM navigation.',
  unconfirmed: 'A link may have been issued. Check open tabs and reconcile the original Lead. Do not request another link.',
  issued: 'Link issued. Opening the form is unconfirmed. Check open tabs and reconcile the original Lead. Do not request another link.',
};
const dealRecovery = {
  beforeRequest: 'No link was requested. Reopen the intended Deal in CRM, then tap Open Free-Test Setup.',
  unconfirmed: 'Link issuance is unconfirmed. Stay on this Deal and ask an admin to check Setup Access Status and Setup Access Issued At before retrying.',
  issued: 'A link was issued. Check your open tabs for Free-Test Setup. If it is missing, ask an admin for help with this Deal. Do not request another link.',
  prompt: 'A link was issued for this Deal. Use the Free-Test Setup tab if it opened, or open the same link here.',
};

const scripts = [
  {
    name: 'Lead assisted Form 1 launcher',
    recovery: leadRecovery,
    source: 'open_free_test_setup_leads.js',
    module: 'Leads',
    functionName: 'open_free_test_setup_zdk',
    prefix: '{{FORM1_ACCESS_PUBLIC_URL}}#journeyToken=',
    parameters: [
      ['record_id', recordId],
      ['crm_module', 'Leads'],
    ],
  },
  {
    name: 'Deal Form 2 launcher',
    recovery: dealRecovery,
    source: 'open_free_test_setup_deals.js',
    module: 'Deals',
    functionName: 'issue_revenue_leak_test_setup_zdk',
    prefix: '{{FORM2_ACCESS_PUBLIC_URL}}#setupToken=',
    parameters: [['deal_id', recordId]],
  },
];

function validResponse(config, accessUrl = `${config.prefix}${'A'.repeat(43)}`) {
  return {
    code: 'success',
    details: {
      output_type: 'string',
      output: JSON.stringify({
        schemaVersion: 'crm-launch-v1',
        ok: true,
        accessUrl,
      }),
    },
  };
}

function runClientScript(config, overrides = {}) {
  const events = [];
  const calls = {
    execute: [],
    loader: [],
    messages: [],
    open: [],
    confirmations: [],
    logs: [],
  };
  const response = Object.prototype.hasOwnProperty.call(overrides, 'response')
    ? overrides.response
    : validResponse(config);
  const source = fs.readFileSync(
    path.join(packageRoot, 'client-scripts', config.source),
    'utf8',
  );
  const sandbox = {
    console: Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(
      (level) => [level, (...args) => calls.logs.push([level, ...args])],
    )),
    $Page: {
      module: Object.prototype.hasOwnProperty.call(overrides, 'module')
        ? overrides.module
        : config.module,
      record_id: Object.prototype.hasOwnProperty.call(overrides, 'recordId')
        ? overrides.recordId
        : recordId,
    },
    ZDK: {
      Client: {
        showLoader(options) {
          events.push('showLoader');
          calls.loader.push(['show', options]);
          if (overrides.showLoaderError) {
            throw new Error('synthetic_show_loader_error');
          }
          overrides.afterShow?.(sandbox);
        },
        hideLoader() {
          events.push('hideLoader');
          calls.loader.push(['hide']);
          if (overrides.hideLoaderError) {
            throw new Error('synthetic_hide_loader_error');
          }
          overrides.afterHide?.(sandbox);
        },
        showMessage(message, options) {
          events.push('showMessage');
          calls.messages.push([message, JSON.parse(JSON.stringify(options))]);
        },
        showConfirmation(message, accept, reject) {
          events.push('showConfirmation');
          calls.confirmations.push([message, accept, reject]);
          if (overrides.confirmError) throw new Error('synthetic_confirmation_error');
          return overrides.confirm;
        },
      },
      Apps: {
        CRM: {
          Functions: {
            execute(functionName, parameters) {
              events.push('execute');
              if (config.module === 'Deals' && Object.prototype.toString.call(parameters) !== '[object Object]') {
                throw new Error('provider_requires_json_object_parameters');
              }
              calls.execute.push({
                functionName,
                // A VM Map belongs to another realm. Use the native iterator
                // so a plain object cannot masquerade as bound Lead inputs.
                parameters: config.module === 'Leads'
                  ? Array.from(Map.prototype.entries.call(parameters), ([key, value]) => [key, value])
                  : Object.entries(JSON.parse(JSON.stringify(parameters))),
              });
              if (overrides.executeError) {
                throw new Error('synthetic_execute_error');
              }
              overrides.afterExecute?.(sandbox);
              return response;
            },
          },
        },
      },
    },
    $Client: {
      openURL(accessUrl) {
        events.push('openURL');
        calls.open.push(accessUrl);
        if (overrides.openError || (overrides.firstOpenError && calls.open.length === 1)) {
          throw new Error(`synthetic_open_error: ${accessUrl}`);
        }
      },
    },
  };

  if (overrides.missingOpen) delete sandbox.$Client.openURL;
  if (overrides.missingExecute) delete sandbox.ZDK.Apps.CRM.Functions.execute;

  let unhandledError = null;
  try {
    vm.runInNewContext(source, sandbox, {
      filename: config.source,
      timeout: 1_000,
    });
  } catch (error) {
    unhandledError = error;
  }

  return { calls, events, unhandledError };
}

function assertOneSafeError(result, message) {
  assert.equal(result.unhandledError, null);
  assert.deepEqual(result.calls.open, []);
  assert.deepEqual(result.calls.messages, [[message, { type: 'error' }]]);
  assert.deepEqual(result.calls.confirmations, []);
  assert.deepEqual(result.calls.logs, []);
}

test('Lead launcher preserves the full string ID and module in one named parameter Map', () => {
  const lead = scripts.find(script => script.module === 'Leads');
  const id = '1' + '2'.repeat(18);
  const result = runClientScript(lead, { recordId: ` ${id} ` });
  assert.equal(result.unhandledError, null);
  assert.deepEqual(result.calls.execute, [{
    functionName: lead.functionName,
    parameters: [['record_id', id], ['crm_module', 'Leads']],
  }]);
  assert.equal(result.calls.open.length, 1);
});

test('Lead launcher requires navigation and issuance before starting', () => {
  const lead = scripts.find(config => config.module === 'Leads');
  for (const missingApi of [{missingOpen: true}, {missingExecute: true}]) {
    const result = runClientScript(lead, missingApi);
    assertOneSafeError(result, leadRecovery.beforeRequest);
    assert.deepEqual(result.events, ['showMessage']);
  }
});

test('Lead launcher stops before issuance if the loader changes the selection or removes an API', () => {
  const lead = scripts.find(config => config.module === 'Leads');
  for (const afterShow of [
    ({$Page}) => { $Page.record_id = '10000000002'; },
    ({$Page}) => { $Page.module = 'Contacts'; },
    ({$Client}) => { delete $Client.openURL; },
    ({ZDK}) => { delete ZDK.Apps.CRM.Functions.execute; },
  ]) {
    const result = runClientScript(lead, {afterShow});
    assertOneSafeError(result, leadRecovery.beforeRequest);
    assert.deepEqual(result.events, ['showLoader', 'hideLoader', 'showMessage']);
  }
});

test('Lead launcher distinguishes selection changes before and after link validation', () => {
  const lead = scripts.find(config => config.module === 'Leads');
  for (const change of [{record_id: '10000000002'}, {module: 'Contacts'}]) {
    const switchSelection = ({$Page}) => Object.assign($Page, change);
    for (const [hooks, expectedMessage] of [
      [{
        afterExecute: switchSelection,
        // Restoring the original selection cannot rescue an already mismatched result.
        afterHide: ({$Page}) => Object.assign($Page, {module: lead.module, record_id: recordId}),
      }, leadRecovery.unconfirmed],
      [{afterHide: switchSelection}, leadRecovery.issued],
    ]) {
      const result = runClientScript(lead, hooks);
      assertOneSafeError(result, expectedMessage);
      assert.deepEqual(result.events, ['showLoader', 'execute', 'hideLoader', 'showMessage']);
      assert.deepEqual(result.calls.execute, [{functionName: lead.functionName, parameters: lead.parameters}]);
    }
  }
});

test('Lead launcher gives one safe message even if navigation disappears or cleanup fails', () => {
  const lead = scripts.find(config => config.module === 'Leads');
  const loseNavigation = ({$Client}) => { delete $Client.openURL; };
  for (const [hooks, expectedMessage] of [
    [{afterExecute: loseNavigation}, leadRecovery.unconfirmed],
    [{afterHide: loseNavigation}, leadRecovery.issued],
    [{executeError: true, hideLoaderError: true}, leadRecovery.unconfirmed],
    [{response: null, hideLoaderError: true}, leadRecovery.unconfirmed],
  ]) {
    const result = runClientScript(lead, hooks);
    assertOneSafeError(result, expectedMessage);
    assert.deepEqual(result.events, ['showLoader', 'execute', 'hideLoader', 'showMessage']);
  }
});

for (const config of scripts) {
  test(`${config.name} opens only the exact validated provider response`, () => {
    const result = runClientScript(config);
    assert.equal(result.unhandledError, null);
    assert.deepEqual(result.calls.execute, [{
      functionName: config.functionName,
      parameters: config.parameters,
    }]);
    assert.deepEqual(result.calls.open, [`${config.prefix}${'A'.repeat(43)}`]);
    assert.deepEqual(result.calls.messages, []);
    assert.deepEqual(result.calls.confirmations, []);
    assert.deepEqual(result.calls.logs, []);
    assert.deepEqual(result.calls.loader.map(([operation]) => operation), ['show', 'hide']);
    assert.ok(result.events.indexOf('hideLoader') < result.events.indexOf('openURL'));
  });

  test(`${config.name} rejects invalid record and module context before execution`, () => {
    for (const overrides of [
      { module: 'Contacts' },
      { module: null },
      { recordId: '0' },
      { recordId: 10000000001 },
      { recordId: '10000000001?x=1' },
    ]) {
      const result = runClientScript(config, overrides);
      assertOneSafeError(result, config.recovery.beforeRequest);
      assert.deepEqual(result.calls.execute, []);
      assert.deepEqual(result.calls.loader, []);
    }
  });

  test(`${config.name} contains provider execution and UI API failures`, () => {
    const executeFailure = runClientScript(config, { executeError: true });
    assertOneSafeError(executeFailure, config.recovery.unconfirmed);
    assert.equal(executeFailure.calls.execute.length, 1);
    assert.deepEqual(
      executeFailure.calls.loader.map(([operation]) => operation),
      ['show', 'hide'],
    );

    const showLoaderFailure = runClientScript(config, { showLoaderError: true });
    assertOneSafeError(showLoaderFailure, config.recovery.beforeRequest);
    assert.deepEqual(showLoaderFailure.calls.execute, []);

    const hideLoaderFailure = runClientScript(config, { hideLoaderError: true });
    assertOneSafeError(hideLoaderFailure, config.recovery.issued);
    assert.equal(hideLoaderFailure.calls.execute.length, 1);

    const openFailure = runClientScript(config, { openError: true, confirm: false });
    assert.equal(openFailure.unhandledError, null);
    assert.deepEqual(openFailure.calls.open, [`${config.prefix}${'A'.repeat(43)}`]);
    assert.equal(openFailure.calls.execute.length, 1);
    assert.deepEqual(openFailure.calls.logs, []);
    if (config.recovery.prompt) {
      assert.deepEqual(openFailure.calls.confirmations, [[config.recovery.prompt, 'Open same link', 'Stay on Deal']]);
      assert.deepEqual(openFailure.calls.messages, []);
    } else {
      assert.deepEqual(openFailure.calls.confirmations, []);
      assert.deepEqual(openFailure.calls.messages, [[leadRecovery.issued, { type: 'error' }]]);
      assert.deepEqual(openFailure.events, ['showLoader', 'execute', 'hideLoader', 'openURL', 'showMessage']);
    }
  });

  test(`${config.name} rejects malformed or unsafe function responses`, () => {
    const unsafeUrlCases = [
      `${config.prefix}${'A'.repeat(42)}`,
      `${config.prefix}${'A'.repeat(42)}+`,
      `${config.prefix}${'A'.repeat(42)}?`,
      `${config.prefix}${'A'.repeat(42)}&`,
      `${config.prefix}${'A'.repeat(42)} `,
      `${config.prefix}${recordId}${'A'.repeat(32)}`,
      `{{WRONG_PUBLIC_URL}}#token=${'A'.repeat(43)}`,
    ];
    const malformedResponses = [
      null,
      'success',
      {},
      { code: 'error', details: { output: '{}' } },
      { code: 'success', details: null },
      { code: 'success', details: { output_type: 'map', output: '{}' } },
      { code: 'success', details: { output: '' } },
      { code: 'success', details: { output: 'x'.repeat(4_097) } },
      { code: 'success', details: { output: '{' } },
      { code: 'success', details: { output: 'null' } },
      { code: 'success', details: { output: '[]' } },
      { code: 'success', details: { output: JSON.stringify({
        schemaVersion: 'crm-launch-v1', ok: true, accessUrl: `${config.prefix}${'A'.repeat(43)}`,
        extra: true,
      }) } },
      { code: 'success', details: { output: JSON.stringify({
        schemaVersion: 'crm-launch-v2', ok: true, accessUrl: `${config.prefix}${'A'.repeat(43)}`,
      }) } },
      { code: 'success', details: { output: JSON.stringify({
        schemaVersion: 'crm-launch-v1', ok: false, accessUrl: `${config.prefix}${'A'.repeat(43)}`,
      }) } },
      ...unsafeUrlCases.map((accessUrl) => validResponse(config, accessUrl)),
    ];

    for (const responseCase of malformedResponses) {
      const result = runClientScript(config, { response: responseCase });
      assertOneSafeError(result, config.recovery.unconfirmed);
      assert.equal(result.calls.execute.length, 1);
      assert.deepEqual(result.calls.loader.map(([operation]) => operation), ['show', 'hide']);
    }
  });
}

test('Deal recovery opens the validated link again only on explicit confirmation', () => {
  const deal = scripts.find(config => config.module === 'Deals');
  const url = deal.prefix + 'B'.repeat(43);
  for (const confirm of [true, false, undefined, 'true']) {
    const {calls, events, unhandledError} = runClientScript(deal, {
      response: validResponse(deal, url), firstOpenError: true, confirm,
    });
    assert.equal(unhandledError, null);
    assert.deepEqual(calls.execute, [{functionName: deal.functionName, parameters: deal.parameters}]);
    const expected = ['showLoader', 'execute', 'hideLoader', 'openURL', 'showConfirmation'];
    if (confirm === true) expected.push('openURL');
    assert.deepEqual(events, expected);
    assert.deepEqual(calls.open, confirm === true ? [url, url] : [url]);
    assert.deepEqual(calls.confirmations, [[dealRecovery.prompt, 'Open same link', 'Stay on Deal']]);
    assert.deepEqual(calls.logs, []);
  }
});

test('Deal launcher checks that issuance and navigation are available before requesting a link', () => {
  const deal = scripts.find(config => config.module === 'Deals');
  for (const missingApi of [{missingExecute: true}, {missingOpen: true}]) {
    const result = runClientScript(deal, missingApi);
    assertOneSafeError(result, dealRecovery.beforeRequest);
    assert.deepEqual(result.events, ['showMessage']);
  }
});

test('Deal recovery contains a failed prompt or second open without leaking the link or reissuing', () => {
  const deal = scripts.find(config => config.module === 'Deals');
  for (const confirmError of [true, false]) {
    const {calls, unhandledError} = runClientScript(deal, {openError: true, confirm: true, confirmError});
    assert.equal(unhandledError, null);
    assert.equal(calls.execute.length, 1);
    assert.equal(calls.open.length, confirmError ? 1 : 2);
    assert.equal(calls.confirmations.length, 1);
    assert.deepEqual(calls.messages, [[dealRecovery.issued, {type: 'error'}]]);
    assert.deepEqual(calls.logs, []);
  }
});
