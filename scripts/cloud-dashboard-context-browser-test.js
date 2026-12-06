'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { chromium } = require('../vendor/test-runner/node_modules/playwright');
const root = path.resolve(__dirname, '..');
const sourcePath = path.resolve(process.argv.find(arg => arg.startsWith('--source='))?.slice(9) || path.join(root, 'cloud/dashboard/src/main.ts'));
const reportPath = path.resolve(process.argv.find(arg => arg.startsWith('--report='))?.slice(9) || require('./test-evidence-path').validationPath('cloud-dashboard-context-browser-results.json'));
const sourceBytes = fs.readFileSync(sourcePath), hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const report = { at: new Date().toISOString(), sourcePath, sourceSha256: hash(sourceBytes), actualApplicationBundle: true,
  loopbackOnly: true, externalMutations: false, cases: [], pageErrors: [] };
const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-dashboard-context-'));
let browser, server, pendingVerification, verificationStarted;
let mode = 'currency', origin = '', assets;
function json(response, body, status = 200) {
  if (response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(body));
}
const envelope = (data = {}) => ({ ok: true, source: 'live', data: { rows: [], total: 0, page: 1, pageCount: 1, pageSize: 50, summary: {}, ...data } });
function batch(body) {
  const modules = Object.fromEntries((body.queries || []).map(query => [query.module, envelope()])); modules.salesRanking = envelope();
  const summary = { orderAmount: '123456.78', payableAmount: '123456.78', paidAmount: '120000.00', arrearsAmount: '3456.78', orderCount: 12, quantity: 20 };
  const overviewPeriods = Object.fromEntries(['day:2026-10-14', 'month:2026-10', 'year:2026'].map(key => [key, envelope({ currencyCode: 'USD', summary })]));
  return { ok: true, modules, overviewPeriods, anchorDate: '2026-10-14', version: 'fixture-usd',
    status: { source: 'live', ledgerGeneration: 'fixture-dashboard', tunnelOnline: true }, mfa: { enabled: false, verified: true } };
}
function browserExecutable() {
  const candidates = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    path.join(process.env.PROGRAMFILES || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft/Edge/Application/msedge.exe')];
  const executable = candidates.find(file => file && fs.existsSync(file)); assert(executable, 'Installed Chrome/Edge is required.'); return executable;
}

(async () => {
  assert(process.argv.includes('--run-browser'), 'Pass --run-browser after the disk-preparation browser pause is released.');
  // Use the actual production bundler, including its browser treatment of
  // deferred Node-only money scopes. Override only main.ts for frozen baselines.
  const dashboardRequire = require('node:module').createRequire(path.join(root, 'cloud/dashboard/package.json'));
  const vite = await import(pathToFileURL(dashboardRequire.resolve('vite')).href);
  let sourceLoaded = false;
  const bundle = await vite.build({ root: path.join(root, 'cloud/dashboard'), configFile: false, logLevel: 'silent',
    plugins: [{ name: 'isolated-reviewed-main', enforce: 'pre', load(id) {
      if (path.resolve(id.split('?')[0]) === path.join(root, 'cloud/dashboard/src/main.ts')) { sourceLoaded = true; return sourceBytes.toString('utf8'); }
    } }], build: { write: false, outDir: path.join(artifactRoot, 'bundle'), emptyOutDir: false, copyPublicDir: false } });
  assert(sourceLoaded, 'The browser must execute the supplied current/frozen source.');
  const output = Array.isArray(bundle) ? bundle.flatMap(value => value.output) : bundle.output;
  assets = Object.fromEntries(output.map(file => [file.fileName, Buffer.from(file.type === 'chunk' ? file.code : file.source)]));
  report.bundleBuilder = 'production Vite'; report.bundleBytes = Object.values(assets).reduce((sum, bytes) => sum + bytes.length, 0);
  report.bundleSha256 = hash(Buffer.concat(Object.keys(assets).sort().map(key => assets[key])));
  server = http.createServer(async (request, response) => {
    const url = new URL(request.url, origin || 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return response.end(assets['index.html']);
    }
    if (assets[url.pathname.slice(1)]) {
      response.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'application/javascript' : 'text/css' }); return response.end(assets[url.pathname.slice(1)]);
    }
    if (url.pathname === '/favicon.ico' || url.pathname === '/sw.js') { response.writeHead(404); return response.end(); }
    let body = ''; for await (const chunk of request) { body += chunk; if (Buffer.byteLength(body) > 65536) { response.writeHead(413); response.end(); return; } }
    if (url.pathname === '/v1/dashboard/entry') return json(response, { ok: true, dashboardUrl: origin });
    if (url.pathname === '/v1/dashboard/bootstrap') return json(response, { ok: true,
      account: { username: 'fixture-manager', companyName: '隔离演示公司', amountFormatVersion: 2, currencyCode: 'USD', supportedCurrencies: ['USD', 'NGN'] },
      tenant: { ledgerGeneration: 'fixture-dashboard' }, mfa: { enabled: mode === 'mfa', verified: mode !== 'mfa' } });
    if (url.pathname === '/v1/dashboard/query-batch') {
      const value = body ? JSON.parse(body) : {};
      const currency = value.overview?.currencyCode || value.queries?.[0]?.filters?.currencyCode;
      return currency === 'NGN' ? json(response, { ok: false, error: { code: 'TEST_NEW_CURRENCY_UNAVAILABLE', message: '测试：新币种数据暂不可用' } }, 503) : json(response, batch(value));
    }
    if (url.pathname === '/v1/dashboard/mfa/verify') { pendingVerification = response; verificationStarted?.(); return; }
    if (url.pathname === '/v1/dashboard/logout') return json(response, { ok: true });
    return json(response, { ok: false, error: { message: 'Unexpected fixture route: ' + url.pathname } }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(() => { sessionStorage.setItem('bm-dashboard-access-token', 'isolated-test-token'); localStorage.setItem('bm-dashboard-refresh-mode', 'manual'); });
  const runCase = async (name, test) => {
    const page = await context.newPage(); page.on('pageerror', error => report.pageErrors.push(error.message));
    let error;
    try { await test(page); }
    catch (failure) { error = failure; }
    const screenshot = path.join(artifactRoot, name + '.png'); await page.screenshot({ path: screenshot, fullPage: true, animations: 'disabled' });
    report.cases.push({ name, passed: !error, screenshot, ...(error ? { error: error.stack } : {}) });
    await page.close();
  };
  await runCase('currency-failure-clears-overview', async page => {
    await page.goto(origin); await page.locator('.overview-period-summary').waitFor();
    assert.match(await page.locator('.overview-period-summary').innerText(), /123,456\.78/);
    const failedResponse = page.waitForResponse(response => response.url().endsWith('/v1/dashboard/query-batch') && response.status() === 503);
    await page.locator('[data-money-currency]').selectOption('NGN'); await failedResponse;
    await page.getByText('测试：新币种数据暂不可用', { exact: true }).first().waitFor();
    assert.doesNotMatch(await page.locator('.overview-period-summary').innerText(), /123,456\.78|120,000|3,456\.78/);
    assert.equal(await page.locator('[data-money-currency]').inputValue(), 'NGN');
  });
  mode = 'mfa';
  await runCase('logout-during-mfa-keeps-login', async page => {
    await page.goto(origin); await page.getByRole('heading', { name: '验证管理者身份', exact: true }).waitFor();
    const ready = new Promise(resolve => { verificationStarted = resolve; });
    await page.locator('#mfa-code').fill('123456'); await page.locator('[data-mfa]').click(); await ready;
    const revoked = page.waitForResponse(response => response.url().endsWith('/v1/dashboard/logout'));
    await page.locator('[data-logout]').click(); await revoked;
    json(pendingVerification, { ok: true, verified: true }); pendingVerification = null;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('[data-login-form]').count(), 1, 'A cancelled old MFA callback replaced the login screen.');
    assert.equal(await page.getByRole('heading', { name: '验证管理者身份', exact: true }).count(), 0);
  });
  await context.close();
  assert.deepEqual(report.pageErrors, []); assert(report.cases.length === 2 && report.cases.every(test => test.passed));
  assert.equal(hash(fs.readFileSync(sourcePath)), report.sourceSha256, 'The tested source changed during the browser run.');
  console.log('CLOUD_DASHBOARD_CONTEXT_BROWSER_TEST_PASS 2');
})().catch(error => { report.error = error.stack; process.exitCode = 1; console.error(error.stack); })
  .finally(async () => {
    if (pendingVerification && !pendingVerification.destroyed) pendingVerification.destroy();
    await browser?.close(); if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    report.finishedAt = new Date().toISOString(); report.artifactRoot = artifactRoot;
    report.sourceSha256After = hash(fs.readFileSync(sourcePath)); report.sourceUnchanged = report.sourceSha256After === report.sourceSha256;
    report.testSha256 = hash(fs.readFileSync(__filename));
    fs.mkdirSync(path.dirname(reportPath), { recursive: true }); fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  });
