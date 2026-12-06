'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');
const executablePath = require('../vendor/test-runner/node_modules/electron');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-renderer-cache-'));
const repository = path.resolve(__dirname, '..');
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(repository, 'src/renderer/app.js'))).digest('hex');
const result = { startedAt: new Date().toISOString(), browser: 'Browser plugin not available; repository Playwright/Electron workflow',
  output, beforeSha256: hash(), viewport: { width: 1440, height: 960 }, errors: [], warnings: [], checks: [] };
let desktop, page;
(async () => {
  try {
    const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
    result.fixture = fixture.root;
    const category = await fixture.store.mutateActionInDatabase('desktop-goods-category-save', { name: 'Cache category', actor: 'admin', actorId: 1 });
    for (const size of ['8', '10']) await fixture.store.mutateActionInDatabase('desktop-goods-save', { categoryId: category.id,
      name: 'Cache goods', size, color: 'NATURE', originalPrice: '10', stock: 100, actor: 'admin', actorId: 1 });
    desktop = await _electron.launch({ executablePath, args: ['--disable-gpu', path.join(__dirname, 'fixtures/renderer-query-main.cjs')], cwd: repository,
      env: { ...process.env, BUSINESS_MANAGER_RENDERER_TEST_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root,
        BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1' } });
    page = await desktop.firstWindow(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => result.errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') result.errors.push(message.text()); if (message.type() === 'warning') result.warnings.push(message.text()); });
    await page.waitForURL('**/src/renderer/index.html');
    await page.waitForFunction(() => typeof state !== 'undefined' && state.currentUser && state.onboarding?.status === 'completed');
    result.identity = { url: page.url(), title: await page.title() };
    assert(result.identity.url.endsWith('/src/renderer/index.html'));
    assert(result.identity.title.includes('V2 Test Company'));
    assert((await page.locator('body').innerText()).length > 100);
    assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
    await page.evaluate(() => setActive('orderManage'));
    const businessDates = await page.evaluate(() => ({ zone: state.data.businessTimeZone,
      expected: commissionBusinessDate(state.data.businessTimeZone), start: state.filters.orderManage['开始日期'], end: state.filters.orderManage['结束日期'] }));
    assert.equal(businessDates.zone, 'Africa/Lagos');
    assert.equal(businessDates.start, businessDates.expected); assert.equal(businessDates.end, businessDates.expected);
    result.checks.push({ id: 'visible-order-filter-uses-company-clock', passed: true, ...businessDates });
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdSizeSuggestions = true; });
    await page.evaluate(id => {
      resetDialogGoodsLoadState();
      window.__cacheOld = queryDialogGoodsFieldValues('size', { categoryId: id }).then(values => { window.__cacheOldResult = { values }; }, error => { window.__cacheOldResult = { code: error.code }; });
    }, category.id);
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters.length)).toBe(1);
    await page.evaluate(id => {
      resetDialogGoodsLoadState();
      window.__cacheFresh = queryDialogGoodsFieldValues('size', { categoryId: id }).then(values => { window.__cacheFreshResult = values; });
    }, category.id);
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters.length)).toBe(2);
    await desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters[0].resolve({ suggestions: ['8'], rows: [] }));
    await page.waitForFunction(() => Boolean(window.__cacheOldResult));
    assert.equal(await page.evaluate(() => window.__cacheOldResult.code), 'RENDERER_DATABASE_CONTEXT_CHANGED');
    assert.equal(await page.evaluate(() => dialogGoodsSuggestionCache.size), 0);
    assert.equal(await page.evaluate(() => dialogGoodsSuggestionPromises.size), 1, 'Old finally must not erase the fresh in-flight query');
    await page.evaluate(id => { window.__cacheThird = queryDialogGoodsFieldValues('size', { categoryId: id }).then(values => { window.__cacheThirdResult = values; }); }, category.id);
    assert.equal(await desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters.length), 2, 'Same-context callers share the fresh request');
    await desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters[1].resolve({ suggestions: ['10'], rows: [] }));
    await page.waitForFunction(() => window.__cacheFreshResult && window.__cacheThirdResult);
    assert.deepEqual(await page.evaluate(() => [window.__cacheFreshResult, window.__cacheThirdResult]), [['10'], ['10']]);
    result.checks.push({ id: 'reset-old-reply-and-finally-isolation', passed: true });
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdSizeSuggestions = false; });
    await page.evaluate(() => setActive('inventoryMaintain'));
    await page.evaluate(() => openStockDialogWithFullData(1));
    await page.locator('.inventory-entry-toolbar [data-action="add"]').click();
    await page.locator('.inventory-goods-cascader .category-cascader-trigger').click();
    await page.locator('.category-cascader-option').getByText('Cache category', { exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#modalBody [data-role="size"]')?.value === '10');
    await page.locator('#modalBody input[data-role="quantity"]').fill('3');
    assert.equal(await page.locator('.inventory-entry-total strong').innerText(), '3');
    assert.equal(await page.evaluate(() => document.querySelector('#modalBody [data-role="size"]').value), '10');
    await page.screenshot({ path: path.join(output, 'inventory-fresh-options.png') });
    result.checks.push({ id: 'real-inventory-dialog-uses-fresh-size', passed: true, size: '10', quantity: 3 });
    const bytes = await page.evaluate(() => {
      const orders = state.data.orders, modal = state.modal;
      try {
        const rows = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, orderNo: 'CACHE-' + index, detail: String(index) + 'x'.repeat(1024 * 1024) }));
        state.data.orders = rows; state.modal = { row: rows[38] };
        const started = performance.now(); boundRuntimeCache('orders', [rows[39]]);
        const trimElapsedMs = performance.now() - started;
        return { rows: state.data.orders.length, bytes: new TextEncoder().encode(JSON.stringify(state.data.orders)).byteLength,
          limit: RENDERER_RUNTIME_CACHE_BYTE_LIMITS.orders, trimElapsedMs,
          modalRetained: state.data.orders.some(row => row.id === 39), incomingRetained: state.data.orders.some(row => row.id === 40),
          modalComplete: state.modal.row.detail.length > 1024 * 1024 };
      } finally { state.data.orders = orders; state.modal = modal; }
    });
    assert(bytes.rows < 40 && bytes.bytes <= bytes.limit && bytes.modalRetained && bytes.incomingRetained && bytes.modalComplete);
    result.checks.push({ id: 'byte-bound-below-count-limit', passed: true, ...bytes });
    await page.evaluate(() => closeModal());
    await desktop.evaluate(() => { globalThis.__rendererQueryTrace.holdSizeSuggestions = true; });
    await page.evaluate(id => {
      state.data.__revision += 1;
      window.__revisionQuery = queryDialogGoodsFieldValues('size', { categoryId: id }).then(value => { window.__revisionResult = { value }; }, error => { window.__revisionResult = { code: error.code }; });
    }, category.id);
    await expect.poll(() => desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters.length)).toBe(3);
    await page.evaluate(() => { window.__oldCacheUserId = state.currentUser.id; state.currentUser.id += 100; });
    await desktop.evaluate(() => globalThis.__rendererQueryTrace.sizeSuggestionWaiters[2].resolve({ suggestions: ['old-account-size'], rows: [] }));
    await page.waitForFunction(() => Boolean(window.__revisionResult));
    assert.equal(await page.evaluate(() => window.__revisionResult.code), 'RENDERER_DATABASE_CONTEXT_CHANGED');
    await page.evaluate(() => { state.currentUser.id = window.__oldCacheUserId; resetDialogGoodsLoadState(); });
    result.checks.push({ id: 'revision-key-and-account-change-rejects-old-result', passed: true });
    await page.screenshot({ path: path.join(output, 'inventory-page.png') });
    assert.deepEqual(result.errors, []);
    result.passed = true;
    console.log('RENDERER_CACHE_LIFETIME_TEST_PASS');
  } catch (error) {
    result.passed = false; result.error = { message: error.message, stack: error.stack };
    if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    throw error;
  } finally {
    if (desktop) await desktop.close();
    result.afterSha256 = hash(); result.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    console.log('Evidence:', path.join(output, 'result.json'));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
