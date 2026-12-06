'use strict';
// Render the real seller UI against an isolated loopback API. Never contact
// production, start Wrangler or execute a real seller mutation.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto');
const { chromium } = require('../vendor/test-runner/node_modules/playwright');
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');
const root = path.resolve(__dirname, '..'), baseline = process.argv.includes('--capture-baseline');
const source = path.join(root, 'cloud/admin/app.js');
const sourceHashBefore = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
const styleHashBefore = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'cloud/admin/styles.css'))).digest('hex');
const screenshotArg = process.argv.indexOf('--screenshots');
const artifacts = screenshotArg !== -1 ? path.resolve(process.argv[screenshotArg + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-seller-flow-'));
fs.mkdirSync(artifacts, { recursive: true });
const originalExpiry = '2031-01-02T03:04:05.678Z';
const account = { id: 'a', username: '隔离测试客户', status: 'active', license_status: 'active', perpetual: false,
  expires_at: originalExpiry, max_devices: 2, active_devices: 1, cloud_quota_bytes: 524288000,
  features: ['desktop', 'backup'], update_channel: 'stable', version: 1, created_at: '2026-01-01T00:00:00Z' };
const backups = Array.from({ length: 65 }, (_, index) => ({ id: 'backup-' + (index + 1), account_id: 'a',
  device_name: '测试设备', install_id: 'isolated-device', local_date: '2026-10-01', app_version: '0.1.55', schema_version: 19,
  stored_bytes: 1024, original_bytes: 2048, health_status: 'healthy', key_version: 'test-key', created_at: '2026-10-01T00:00:00Z' }));
const mutations = [], backupRequests = [], results = [];
let origin;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, origin || 'http://127.0.0.1');
  const json = payload => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(payload)); };
  try {
    if (url.pathname === '/health') return json({ ok: true });
    if (url.pathname === '/v1/seller/accounts') return json({ ok: true, accounts: [account], total: 1, page: 1, pageSize: 20 });
    if (url.pathname === '/v1/seller/accounts/a') return json({ ok: true, account, devices: [], redemptions: [], backup: { count: 65, stored_bytes: 66560 }, audit: [] });
    if (url.pathname === '/v1/seller/accounts/a/license' && request.method === 'PATCH') {
      let body = ''; for await (const part of request) body += part;
      mutations.push(JSON.parse(body)); return json({ ok: true });
    }
    if (url.pathname === '/v1/seller/backups') return json({ ok: true, groupBy: 'account', groups: [{ accountId: 'a', username: account.username, backupCount: 65, storedBytes: 66560, deviceCount: 1 }], totalGroups: 1, page: 1, pageSize: 20 });
    if (url.pathname === '/v1/seller/accounts/a/backups') {
      const page = Math.max(1, Number(url.searchParams.get('page')) || 1), pageSize = Number(url.searchParams.get('pageSize')) || 20;
      backupRequests.push({ page, pageSize });
      return json({ ok: true, backups: backups.slice((page - 1) * pageSize, page * pageSize), total: backups.length, page, pageSize, currentBackupKeyVersion: 'test-key' });
    }
    if (url.pathname === '/seller/config.js') { response.setHeader('content-type', 'application/javascript'); return response.end('window.BUSINESS_MANAGER_CLOUD_API=' + JSON.stringify(origin) + ';'); }
    const name = url.pathname === '/seller/' ? 'index.html' : url.pathname.startsWith('/seller/') ? url.pathname.slice('/seller/'.length) : '';
    if (!['index.html', 'app.js', 'styles.css', 'icons.js'].includes(name)) { response.statusCode = 404; return response.end('Isolated route not found'); }
    response.setHeader('content-type', name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8');
    response.end(fs.readFileSync(path.join(root, 'cloud/admin', name)));
  } catch (error) { response.statusCode = 500; json({ error: { message: error.message } }); }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  const executablePath = [chromium.executablePath(),
    path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')].find(file => fs.existsSync(file));
  assert(executablePath, 'An installed browser is required; do not install new dependencies in this regression.');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const matrix = process.argv.includes('--only-mobile') ? [['Asia/Shanghai', { width: 390, height: 844 }]] : baseline ? [['Asia/Shanghai', { width: 1280, height: 900 }]] : [
      ['Asia/Shanghai', { width: 1280, height: 900 }], ['America/New_York', { width: 1280, height: 900 }],
      ['UTC', { width: 1280, height: 900 }], ['Asia/Shanghai', { width: 390, height: 844 }]
    ];
    for (const [timezoneId, viewport] of matrix) {
      const context = await browser.newContext({ timezoneId, viewport });
      const page = await context.newPage(), consoleErrors = [], requestsOutsideLoopback = [];
      page.on('pageerror', error => consoleErrors.push(error.message));
      page.on('console', message => { if (['error', 'warning', 'warn'].includes(message.type())) consoleErrors.push(message.text()); });
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin !== origin) { requestsOutsideLoopback.push(route.request().url()); return route.abort(); }
        return route.continue();
      });
      try {
        await page.goto(origin + '/seller/#/accounts');
        await expect(page.locator('#content')).toContainText(account.username);
        await expect(page.locator('vite-error-overlay, nextjs-portal, webpack-dev-server-client-overlay')).toHaveCount(0);
        assert.equal(await page.title(), 'BusinessManager 卖方控制台');
        assert(page.url().startsWith(origin + '/seller/'));
        await page.locator('#content [data-action="account-detail"]').click();
        await expect(page.locator('#layerRoot')).toContainText('调整授权');
        await page.locator('#layerRoot [data-action="license-adjust"]').click();
        const expiry = page.locator('#layerRoot input[name="expiresAt"]');
        await expect(expiry).toBeVisible();
        const renderedValue = await expiry.inputValue();
        const expectedLocal = await page.evaluate(value => {
          const date = new Date(value), pad = number => String(number).padStart(2, '0');
          return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
        }, originalExpiry);
        const screenshot = path.join(artifacts, `${baseline ? 'before' : 'after'}-${timezoneId.replaceAll('/', '-')}-${viewport.width}-expiry.png`);
        await page.screenshot({ path: screenshot, animations: 'disabled' });
        if (!baseline) assert.equal(renderedValue, expectedLocal);
        const before = mutations.length;
        await page.locator('#layerRoot input[name="maxDevices"]').fill('3');
        await page.locator('#layerRoot textarea[name="reason"]').fill('隔离验证设备数调整');
        await page.locator('#layerRoot button[type="submit"]').click();
        await expect.poll(() => mutations.length).toBe(before + 1);
        const submitted = mutations.at(-1);
        if (baseline) assert.notEqual(submitted.expiresAt, originalExpiry);
        else assert.equal(Object.hasOwn(submitted, 'expiresAt'), false, 'Changing another field must preserve the original expiry, including milliseconds.');
        await expect(page.locator('#layerRoot')).toBeEmpty();

        if (!baseline) {
          await page.locator('#content [data-action="account-detail"]').click();
          await page.locator('#layerRoot [data-action="license-adjust"]').click();
          await page.locator('#layerRoot input[name="expiresAt"]').fill('2031-02-03T12:30:20');
          const expectedChanged = await page.evaluate(() => new Date('2031-02-03T12:30:20').toISOString());
          await page.locator('#layerRoot textarea[name="reason"]').fill('隔离验证明确修改到期时间');
          await page.locator('#layerRoot button[type="submit"]').click();
          await expect.poll(() => mutations.length).toBe(before + 2);
          assert.equal(mutations.at(-1).expiresAt, expectedChanged);
          await expect(page.locator('#layerRoot')).toBeEmpty();
        }

        await page.goto(origin + '/seller/#/backups');
        await expect(page.locator('#content')).toContainText('65 份备份');
        await page.locator('[data-backup-account="a"]').click();
        await expect(page.locator('#layerRoot [data-action="backup-package"]')).toHaveCount(20);
        const firstCountText = await page.locator('#layerRoot').innerText();
        const next = page.locator('#layerRoot [aria-label="下一页"]');
        const missingPagination = await next.count() === 0;
        if (baseline) assert.equal(missingPagination, true);
        else {
          assert(firstCountText.includes('65'));
          for (const firstId of [21, 41, 61]) {
            await page.locator('#layerRoot [aria-label="下一页"]').click();
            await expect(page.locator(`#layerRoot [data-action="backup-package"][data-id="backup-${firstId}"]`)).toBeVisible();
          }
          await expect(page.locator('#layerRoot [data-action="backup-package"]')).toHaveCount(5);
          await expect(page.locator('#layerRoot [data-action="backup-package"][data-id="backup-65"]')).toBeVisible();
          await expect(page.locator('#layerRoot [aria-label="下一页"]')).toBeDisabled();
          await page.locator('#layerRoot [aria-label="上一页"]').click();
          await expect(page.locator('#layerRoot [data-action="backup-package"][data-id="backup-41"]')).toBeVisible();
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        }
        const backupScreenshot = path.join(artifacts, `${baseline ? 'before' : 'after'}-${timezoneId.replaceAll('/', '-')}-${viewport.width}-backups.png`);
        await page.screenshot({ path: backupScreenshot, animations: 'disabled' });
        if (!baseline) {
          await page.locator('#layerRoot [aria-label="下一页"]').click();
          const lastBackup = page.locator('#layerRoot [data-action="backup-package"][data-id="backup-65"]');
          await expect(lastBackup).toBeVisible();
          await lastBackup.click();
          await expect(page.locator('#layerRoot h2')).toHaveText('生成一次性恢复包');
          await page.locator('#layerRoot [data-layer-close]').last().click();
          await expect(page.locator('#layerRoot')).toBeEmpty();
        }
        assert.deepEqual(consoleErrors, []); assert.deepEqual(requestsOutsideLoopback, []);
        results.push({ timezoneId, viewport, renderedValue, expectedLocal, unchangedEditSubmittedExpiry: submitted.expiresAt || null,
          originalExpiry, shiftedMilliseconds: submitted.expiresAt ? Date.parse(submitted.expiresAt) - Date.parse(originalExpiry) : 0,
          missingPagination, consoleErrors, pageIdentity: true, meaningfulContent: true, frameworkOverlay: false,
          screenshot, backupScreenshot, passed: !baseline });
      } catch (error) {
        const screenshot = path.join(artifacts, 'failure-' + timezoneId.replaceAll('/', '-') + '-' + viewport.width + '.png');
        await page.screenshot({ path: screenshot, animations: 'disabled' }).catch(() => {});
        results.push({ timezoneId, viewport, passed: false, error: error.message, screenshot,
          dom: await page.locator('body').innerText().catch(() => ''), consoleErrors });
        const reportArg = process.argv.indexOf('--report');
        if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify({
          generatedAt: new Date().toISOString(), passed: false, sourceHashBefore, styleHashBefore, results, backupRequests }, null, 2) + '\n');
        console.error('Failure screenshot: ' + screenshot);
        throw error;
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  const sourceHashAfter = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  assert.equal(sourceHashBefore, sourceHashAfter, 'Seller source changed during browser verification.');
  const styleHashAfter = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'cloud/admin/styles.css'))).digest('hex');
  assert.equal(styleHashBefore, styleHashAfter);
  const report = { generatedAt: new Date().toISOString(), baseline, passed: !baseline, source: 'cloud/admin/app.js', sourceHashBefore, sourceHashAfter, styleHashBefore, styleHashAfter,
    remoteWritesPerformed: false, browserPath: 'Browser plugin/browser skill not available; repository Playwright with installed Chromium',
    flow: 'account details -> adjust only device limit -> expiry unchanged; backup group -> page 4 -> backup 65 available',
    origin, results, backupRequests };
  const reportArg = process.argv.indexOf('--report');
  if (reportArg !== -1) fs.writeFileSync(path.resolve(process.argv[reportArg + 1]), JSON.stringify(report, null, 2) + '\n');
  console.log(`${baseline ? 'CLOUD_SELLER_FLOW_BASELINE' : 'CLOUD_SELLER_FLOW_TEST_PASS'} ${results.length} browser contexts`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => server.close());
