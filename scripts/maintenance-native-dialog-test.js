'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { chromium } = require('../vendor/test-runner/node_modules/playwright');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-maintenance-native-dialog-'));
const report = { kind: 'native-maintenance-dialog-lifecycle', output, checks: [], errors: [], acceptance: false,
  browser: 'Browser plugin not available; repository Playwright Chromium', limits: ['Actual HTML/CSS/renderer/native dialog event queue; API responses and confirmation writes are controlled fixtures.', 'No production database, credentials, installer or overall release acceptance.'] };
let browser, server;
(async () => {
  server = http.createServer((request, response) => {
    const names = { '/maintenance.html': 'maintenance.html', '/maintenance.js': 'maintenance.js', '/maintenance.css': 'maintenance.css' };
    const name = names[request.url]; if (!name) { response.writeHead(404); response.end(); return; }
    response.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8');
    response.end(fs.readFileSync(path.join(__dirname, '../src', name)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  assert(executablePath, 'Use the installed browser already verified by the repository UI tests');
  browser = await chromium.launch({ headless: false, executablePath });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(10000); page.on('pageerror', error => report.errors.push(error.message));
  await page.addInitScript(() => {
    const rows = [101, 102].map(id => ({ id, returnNo: 'RT-' + id, sourceOrderNo: 'SO-' + id, customer: 'Fixture customer',
      items: [{ goodsId: 1, itemName: '历史商品名', size: 'S', color: 'BLACK', associationStatus: 'pending-confirmation' }] }));
    window.__nativeMaintenance = { rows, pending: [], confirmed: [], authenticated: true };
    const status = () => ({ appVersion: 'test', companyName: '原生维护验证', authentication: { authenticated: window.__nativeMaintenance.authenticated, username: 'fixture' },
      source: { schemaVersion: 19, quickCheck: 'ok', sourceDataFormat: 'sqlite' }, pending: { rows, total: 2 }, confirmationProof: 'FIXTURE-PROOF', nextAction: 'manual-repair-required' });
    window.maintenanceAPI = { bootstrap: async () => status(), refresh: async () => status(), login: async () => { window.__nativeMaintenance.authenticated = true; return status(); },
      logout: async () => { window.__nativeMaintenance.authenticated = false; },
      order: options => new Promise(resolve => window.__nativeMaintenance.pending.push({ orderNo: options.orderNo, resolve, resolved: false })),
      customers: async () => ({ rows: [] }), confirm: async value => { window.__nativeMaintenance.confirmed.push(value); return { saved: true }; },
      showData() {}, exportReport: async () => ({ canceled: true }), exportRecovery: async () => ({ canceled: true }), continueUpdate: async () => {} };
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/maintenance.html';
  const load = async () => { await page.goto(url); await page.locator('#pending article').first().waitFor(); };
  const click = id => page.locator('#pending article').filter({ hasText: 'RT-' + id }).getByRole('button').click();
  const resolve = id => page.evaluate(id => {
    const request = window.__nativeMaintenance.pending.find(request => request.orderNo === 'SO-' + id && !request.resolved);
    if (!request) throw new Error('No current fixture lookup for ' + id);
    request.resolved = true; request.resolve({ row: { orderNo: 'SO-' + id, items: [{ goodsId: 1, lineId: 'LINE-' + id, itemName: '历史商品名', size: 'S', color: 'BLACK', quantity: 1 }] } });
  }, id);
  const target = async id => { await page.locator('#repair-dialog').waitFor({ state: 'visible' }); await page.waitForFunction(id => document.querySelector('#dialog-title').textContent.includes('RT-' + id), id); };
  await load(); assert.equal(await page.title(), '原生维护验证 数据维护'); report.identity = { url: page.url(), title: await page.title() };
  await click(101); await click(102); await resolve(102); await target(102); await resolve(101);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert((await page.locator('#dialog-title').innerText()).includes('RT-102'));
  await page.locator('#dialog-body select').selectOption('LINE-102'); await page.screenshot({ path: path.join(output, 'latest-target.png') });
  await page.locator('#dialog-confirm').click(); await page.waitForFunction(() => window.__nativeMaintenance.confirmed.length === 1);
  assert.equal(await page.evaluate(() => window.__nativeMaintenance.confirmed[0].returnId), 102);
  report.checks.push('Reversed source completions retain the latest target and opening proof');
  for (const immediate of [false, true]) {
    await load(); await click(101); await resolve(101); await target(101);
    await page.evaluate(immediate => {
      // Keep native dialog.close and the next lookup in the SAME event turn.
      document.querySelector('#repair-dialog button[value=cancel]').click();
      const article = [...document.querySelectorAll('#pending article')].find(node => node.textContent.includes('RT-102'));
      article.querySelector('button').click();
      if (immediate) {
        const request = window.__nativeMaintenance.pending.find(request => request.orderNo === 'SO-102'); request.resolved = true;
        request.resolve({ row: { orderNo: 'SO-102', items: [{ goodsId: 1, lineId: 'LINE-102', itemName: '历史商品名', quantity: 1 }] } });
      }
    }, immediate);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    if (!immediate) await resolve(102);
    await target(102); await page.locator('#dialog-body select').selectOption('LINE-102'); await page.locator('#dialog-confirm').click();
    await page.waitForFunction(() => window.__nativeMaintenance.confirmed.length === 1);
    assert.equal(await page.evaluate(() => window.__nativeMaintenance.confirmed[0].returnId), 102);
    report.checks.push(immediate ? 'Queued close of A cannot retire already-open B' : 'Queued close of A cannot retire pending B');
  }
  await load(); await click(101); await page.locator('#maintenance-logout').click(); await resolve(101);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('#repair-dialog').evaluate(node => node.open), false);
  assert.equal(await page.evaluate(() => window.__nativeMaintenance.confirmed.length), 0);
  report.checks.push('Logout retires pending detail and native dialog');
  assert.deepEqual(report.errors, []); report.passed = true;
})().catch(error => { report.passed = false; report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1; })
  .finally(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ output, passed: report.passed, checks: report.checks, failure: report.failure })); });
