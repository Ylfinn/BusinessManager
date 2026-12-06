'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');
const before = process.argv.includes('--expect-before');
const appSource = before ? path.join(__dirname, '../dist/validation/scale-200k-20261015/reviews/order-money-app-before.js') : path.join(__dirname, '../src/renderer/app.js');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-money-refresh-'));
const sourceHash = () => crypto.createHash('sha256').update(fs.readFileSync(appSource)).digest('hex');
const evidence = { startedAt: new Date().toISOString(), output, mode: before ? 'expected-defect-reproduction' : 'regression',
  browser: 'Browser plugin not available; repository Playwright/Electron workflow', appSource, beforeHash: sourceHash(), observations: [], errors: [] };
let desktop, page;
(async () => {
  try {
    const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
    const store = fixture.store, actor = { actor: 'admin', actorId: 1 };
    const act = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
    const category = await act('desktop-goods-category-save', { name: 'Focus category' });
    const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Focus goods', size: '8', color: 'NATURE', originalPrice: '10', stock: 100 });
    await act('desktop-sales-rep-save', { name: 'Focus Rep', baseSalary: '0', commissionRate: 0 });
    await act('desktop-customer-save', { name: 'Focus buyer', salesRep: 'Focus Rep' });
    const orders = [];
    for (let index = 0; index < 2; index++) orders.push(await store.mutateDesktopOrderCreateInDatabase({ customer: 'Focus buyer', items: [{ goodsId: goods.id, quantity: 1 }], ...actor }));
    const orderNo = orders[1].orderNo;
    desktop = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'),
      args: ['--disable-gpu', path.join(__dirname, 'fixtures/renderer-query-main.cjs')], cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, BUSINESS_MANAGER_RENDERER_TEST_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root,
        BUSINESS_MANAGER_RENDERER_APP_SOURCE: before ? appSource : '',
        BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1' } });
    page = await desktop.firstWindow(); page.setDefaultTimeout(15000); page.on('pageerror', error => evidence.errors.push(error.message));
    await page.waitForFunction(() => typeof state !== 'undefined' && state.currentUser && state.onboarding?.status === 'completed');
    await page.evaluate(() => setActive('orderMoney'));
    await page.waitForFunction(() => state.tableVisibleModuleId === 'orderMoney' && state.tableVisiblePageInfo?.total === 2);
    evidence.identity = { url: page.url(), title: await page.title() };
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdPendingOrderQueries = true; });
    await page.evaluate(() => { window.__pendingRefreshDone = false; window.__pendingRefresh = renderTableAndStats().then(() => { window.__pendingRefreshDone = true; }); });
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.pendingOrderQueryWaiters.length)).toBeGreaterThan(0);
    await page.locator('.order-money-search').focus();
    await page.evaluate(() => { window.__focusedSearch = document.querySelector('.order-money-search'); });
    await desktop.evaluate(() => { const trace = globalThis.__rendererQueryTrace; trace.holdPendingOrderQueries = false; trace.pendingOrderQueryWaiters.splice(0).forEach(resolve => resolve()); });
    await page.waitForFunction(() => window.__pendingRefreshDone);
    await page.keyboard.type(orderNo);
    const listResult = await page.evaluate(() => ({ originalConnected: window.__focusedSearch.isConnected,
      sameNode: document.querySelector('.order-money-search') === window.__focusedSearch,
      focused: document.activeElement === window.__focusedSearch, value: document.querySelector('.order-money-search').value, stateValue: state.orderMoneyQuickSearch }));
    evidence.observations.push({ stage: 'late-list-reply-between-focus-and-typing', ...listResult });
    if (before) { assert.equal(listResult.originalConnected, false); assert.equal(listResult.value, ''); }
    else { assert(listResult.sameNode && listResult.focused); assert.equal(listResult.value, orderNo); }
    await page.screenshot({ path: path.join(output, 'list-refresh-focus.png') });
    await page.locator('.order-money-search-reset').click();
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.active)).toBe(0);
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdBootstrap = true; });
    await page.evaluate(() => { void scheduleBootstrapReconciliation('controlled-post-collection-reconciliation'); });
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.bootstrapWaiters.length)).toBeGreaterThan(0);
    await page.locator('.order-money-search').fill(orderNo.slice(0, 4));
    await page.evaluate(() => { window.__focusedSearch = document.querySelector('.order-money-search'); });
    await desktop.evaluate(() => { const trace = globalThis.__rendererQueryTrace; trace.holdBootstrap = false; trace.bootstrapWaiters.splice(0).forEach(resolve => resolve()); });
    await page.waitForFunction(() => bootstrapReconciliationPromise === null);
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.active)).toBe(0);
    await page.keyboard.type(orderNo.slice(4));
    const bootstrapResult = await page.evaluate(() => ({ originalConnected: window.__focusedSearch.isConnected,
      sameNode: document.querySelector('.order-money-search') === window.__focusedSearch, focused: document.activeElement === window.__focusedSearch,
      value: document.querySelector('.order-money-search').value, stateValue: state.orderMoneyQuickSearch }));
    evidence.observations.push({ stage: 'late-bootstrap-reconciliation-during-typing', ...bootstrapResult });
    if (before) { assert.equal(bootstrapResult.originalConnected, false); assert.equal(bootstrapResult.value, orderNo.slice(0, 4)); }
    else {
      assert(bootstrapResult.sameNode && bootstrapResult.focused); assert.equal(bootstrapResult.value, orderNo);
      await page.locator('.order-money-search-apply').click();
      await page.waitForFunction(no => state.tableVisiblePageInfo?.total === 1 && document.querySelector('#tableBody')?.textContent.includes(no), orderNo);
      await page.screenshot({ path: path.join(output, 'query-after-late-refresh.png') });
      for (const width of [1200, 1060]) {
        await desktop.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 820), width);
        await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
        const measure = () => page.evaluate(() => {
          const rect = node => { const value = node.getBoundingClientRect(); return { left: value.left, right: value.right, top: value.top, bottom: value.bottom }; };
          const toolbar = document.querySelector('.order-money-tools'), stats = toolbar.closest('.stats');
          const controls = [...toolbar.children].filter(node => node.getBoundingClientRect().width > 0).map(node => ({ name: node.className, ...rect(node) }));
          const cards = [...stats.querySelectorAll('.commission-summary-cell, :scope > .stat')].map(rect);
          const toolBounds = rect(toolbar), bounds = rect(stats);
          const inside = (value, outer) => value.left >= outer.left - 1 && value.right <= outer.right + 1 && value.top >= outer.top - 1 && value.bottom <= outer.bottom + 1;
          const overlap = (left, right) => Math.min(left.right, right.right) - Math.max(left.left, right.left) > 1
            && Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > 1;
          return { width: innerWidth, controls, cards, toolBounds, bounds,
            within: controls.every(control => inside(control, toolBounds) && inside(control, bounds)),
            overlapsCards: controls.some(control => cards.some(card => overlap(control, card))),
            overlapsControls: controls.some((control, index) => controls.slice(index + 1).some(other => overlap(control, other))) };
        });
        await expect.poll(async () => { const value = await measure(); return value.within && !value.overlapsCards && !value.overlapsControls; }).toBe(true);
        evidence.observations.push({ stage: 'bounded-search-toolbar-layout', ...await measure() });
        await page.screenshot({ path: path.join(output, 'query-layout-' + width + '.png') });
      }
    }
    assert.deepEqual(evidence.errors, []);
    evidence.passed = true; console.log(before ? 'ORDER_MONEY_REFRESH_DEFECT_REPRODUCED' : 'ORDER_MONEY_REFRESH_TEST_PASS');
  } catch (error) {
    evidence.passed = false; evidence.error = { message: error.message, stack: error.stack };
    await page?.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); throw error;
  } finally {
    await desktop?.close(); evidence.afterHash = sourceHash(); evidence.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(output, 'result.json'));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
