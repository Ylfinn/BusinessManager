'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const esbuild = require('../cloud/worker/node_modules/esbuild');
const sourcePath = path.resolve(process.argv.find(arg => arg.startsWith('--source='))?.slice(9) || path.join(__dirname, '../cloud/dashboard/src/main.ts'));
const reportPath = process.argv.find(arg => arg.startsWith('--report='))?.slice(9);
const source = fs.readFileSync(sourcePath, 'utf8'), sourceSha256 = crypto.createHash('sha256').update(source).digest('hex');
const cases = [];
function compile(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from, 'Cannot locate the production source boundaries: ' + start);
  return esbuild.transformSync(source.slice(from, to), { loader: 'ts', format: 'cjs' }).code;
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
class DashboardError extends Error { constructor(message, code) { super(message); this.code = code; } }
async function record(name, test) {
  try { const evidence = await test(); cases.push({ name, passed: true, ...evidence }); }
  catch (error) { cases.push({ name, passed: false, error: error.stack }); }
}
function securitySandbox(kind, pendingAt = 'operation') {
  const pending = deferred(), ready = deferred(), nodes = new Map();
  const observed = { renders: 0, htmlWrites: 0, loads: 0, activityLoads: 0, apiCalls: [] };
  const state = { token: 'old-account', phase: 'app', active: 'security', error: '', securityAction: 'enable', securityReauthed: false,
    mfaSetupSecret: '', mfaSetupId: 'old-setup', mfa: { owner: 'old-account' }, activityLoaded: true };
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: selector.includes('password') ? 'test-password' : '123456', disabled: false, handlers: {},
      addEventListener(type, handler) { this.handlers[type] = handler; }, reportValidity() {}, click() { return this.handlers.click?.({ currentTarget: this }); } });
    return nodes.get(selector);
  };
  const sandbox = { state, sessionEpoch: 1, sensitiveActionPending: false, DashboardError, DOMException,
    app: { querySelector: node, set innerHTML(_value) { observed.htmlWrites++; } }, escapeHtml: value => String(value), showFieldError() {},
    logout() {}, render() { observed.renders++; },
    async load() { observed.loads++; },
    async loadActivity() { observed.activityLoads++; if (pendingAt === 'activity') { ready.resolve(); return pending.promise; } },
    async reauthWithPassword() { ready.resolve(); return pending.promise; },
    async api(route) {
      observed.apiCalls.push(route);
      const isStatus = route.endsWith('/status');
      if (pendingAt === (isStatus ? 'status' : 'operation')) { ready.resolve(); return pending.promise; }
      return isStatus ? { enabled: true, verified: true } : { ok: true };
    }
  };
  vm.createContext(sandbox);
  const functionName = kind === 'verify' ? 'renderMfa' : 'bindSecurityActions';
  vm.runInContext(compile('function ' + functionName + '(', kind === 'verify' ? 'function render(' : 'function renderChecking(') + ';this.bind = ' + functionName, sandbox);
  sandbox.bind();
  const selector = { verify: '[data-mfa]', reauth: '[data-security-reauth]', setup: '[data-mfa-setup]', confirm: '[data-mfa-confirm]' }[kind];
  const begin = () => node(selector).click();
  return { sandbox, state, pending, ready, observed, begin };
}

(async () => {
  const currencyCode = compile("  app.querySelector<HTMLSelectElement>('[data-money-currency]')", '  app.querySelectorAll<HTMLFormElement>("[data-list-filter]")');
  const periodCode = compile('function overviewPeriodEnvelope(', 'function rankingMarkup(');
  for (const active of ['overview', 'finance']) await record('Changing currency clears cached overview amounts from ' + active, () => {
    let change, requested = 0, cancelled = 0;
    const previous = { ok: true, source: 'live', data: { currencyCode: 'USD', summary: { payableAmount: '123456.78' } } };
    const sandbox = { state: { active, amountFormatVersion: 2, supportedCurrencies: ['USD', 'NGN'], currencyCode: 'USD',
      summary: { dailySales: previous }, pages: { dailySales: 2 }, batchVersions: { previous: 'old' }, salesDataKey: 'old', pendingExport: 'old',
      overviewPeriods: { 'day:2026-10-14': previous } }, exportController: { abort() { cancelled++; } }, exportSequence: 1, exportPending: true,
      rankingPages: new Map([[1, [{}]]]), rankingKey: 'old', loadSequence: 1,
      app: { querySelector: () => ({ addEventListener(_event, handler) { change = handler; } }) }, load() { requested++; }
    };
    vm.createContext(sandbox); vm.runInContext(currencyCode + periodCode + ';this.period = overviewPeriodEnvelope;', sandbox);
    change({ currentTarget: { value: 'NGN' } });
    sandbox.state.error = 'The new-currency request failed.';
    assert.equal(sandbox.state.currencyCode, 'NGN'); assert.equal(sandbox.period('day', '2026-10-14'), undefined,
      'An unavailable new-currency response must not leave USD amounts under the NGN selection.');
    assert.equal(Object.keys(sandbox.state.overviewPeriods).length, 0); assert.equal(requested, 1); assert.equal(cancelled, 1);
  });
  await record('Unsupported currency changes leave the existing view intact', () => {
    let change;
    const sandbox = { state: { supportedCurrencies: ['USD'], currencyCode: 'USD', overviewPeriods: { current: 'retained' } },
      app: { querySelector: () => ({ addEventListener(_event, handler) { change = handler; } }) } };
    vm.createContext(sandbox); vm.runInContext(currencyCode, sandbox); change({ currentTarget: { value: 'not-supported' } });
    assert.equal(sandbox.state.currencyCode, 'USD'); assert.equal(sandbox.state.overviewPeriods.current, 'retained');
  });
  const lateCase = async (kind, outcome, pendingAt = 'operation') => {
    const test = securitySandbox(kind, pendingAt), promise = test.begin(); await test.ready.promise;
    test.sandbox.sessionEpoch++;
    Object.assign(test.state, { token: 'new-account', phase: 'login', error: 'new-account notice', securityAction: 'disable', securityReauthed: false,
      mfaSetupSecret: 'new-account secret', mfaSetupId: 'new-account setup', mfa: { owner: 'new-account' }, activityLoaded: true });
    test.sandbox.sensitiveActionPending = true;
    const before = JSON.stringify(test.state), observedBefore = JSON.stringify(test.observed);
    if (outcome === 'failure') test.pending.reject(new DOMException('The old request was aborted.', 'AbortError'));
    else test.pending.resolve({ secret: 'old-account secret', setupId: 'old-account setup', enabled: true, verified: true });
    await promise;
    assert.equal(JSON.stringify(test.state), before, 'An old account callback must not alter current account state.');
    assert.equal(JSON.stringify(test.observed), observedBefore, 'An old account callback must not render or issue requests in the current account.');
    assert.equal(test.sandbox.sensitiveActionPending, true, 'An old finally block must not release a new account action.');
  };
  for (const kind of ['verify', 'reauth', 'setup', 'confirm']) for (const outcome of ['success', 'failure']) {
    await record(kind + ' ignores late ' + outcome + ' after logout/account switch', () => lateCase(kind, outcome));
  }
  await record('MFA confirmation ignores a late status response', () => lateCase('confirm', 'success', 'status'));
  await record('MFA confirmation does not render after a late activity response', () => lateCase('confirm', 'success', 'activity'));
  for (const kind of ['verify', 'reauth', 'setup', 'confirm']) await record(kind + ' still completes in the same session', async () => {
    const test = securitySandbox(kind), promise = test.begin(); await test.ready.promise;
    test.pending.resolve({ secret: 'same-session secret', setupId: 'same-session setup', enabled: true, verified: true });
    await promise; assert.equal(test.sandbox.sensitiveActionPending, false); assert.equal(test.state.error, '');
    if (kind === 'verify') assert.equal(test.observed.loads, 1);
    if (kind === 'reauth') assert.equal(test.state.securityReauthed, true);
    if (kind === 'setup') { assert.equal(test.state.mfaSetupSecret, 'same-session secret'); assert.equal(test.state.mfaSetupId, 'same-session setup'); }
    if (kind === 'confirm') { assert.equal(test.state.mfa.verified, true); assert.equal(test.state.securityAction, ''); assert.equal(test.observed.activityLoads, 1); }
  });
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'), sourceSha256, 'The tested source changed during the run.');
  if (reportPath) { fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify({
    at: new Date().toISOString(), sourcePath, sourceSha256, testSha256: crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
    actualProductionHandlers: true, browserValidation: false, passed: cases.filter(row => row.passed).length, failed: cases.filter(row => !row.passed).length, cases
  }, null, 2) + '\n'); }
  assert(cases.length === 17 && cases.every(row => row.passed), cases.filter(row => !row.passed).map(row => row.name + '\n' + row.error).join('\n\n'));
  console.log('CLOUD_DASHBOARD_CONTEXT_TEST_PASS ' + cases.length);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
