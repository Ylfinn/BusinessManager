'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto');
const { chromium } = require('../vendor/test-runner/node_modules/playwright');
const { expect } = require('../vendor/test-runner/node_modules/playwright/test');
const shared = require('../src/shared/mobile-order');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-mobile-window-ui-'));
const files = ['src/mobile/mobile.js','src/mobile-server.js','src/store.js'];
const hashes = () => Object.fromEntries(files.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', file))).digest('hex')]));
const evidence = { startedAt: new Date().toISOString(), output, browser: 'Browser plugin not available; repository Playwright/Chrome workflow',
  beforeHashes: hashes(), checks: [], errors: [], consoleErrors: [] };
const data = require('./interface-preview').previewData();
data.orders = []; data.auditLog = []; data.returns = [];
const sampleGoods = data.goods[0], sampleCustomer = data.customers[0];
data.goodsCategories.push(...Array.from({ length: 31 }, (_, index) => ({ id: 1000000 + index, parentId: 10001,
  name: 'Window group ' + String(index + 1).padStart(2, '0'), priority: index + 10, discount: 1 })));
data.goods = Array.from({ length: 620 }, (_, index) => ({ ...sampleGoods, id: 100000 + index, categoryId: 1000000 + Math.floor(index / 20),
  name: 'Window goods', size: String(2 * ((index % 20) + 1)), color: 'NATURE', price: 12000, originalPrice: 12000, stock: 100, priority: index }));
data.customers = [sampleCustomer, ...Array.from({ length: 229 }, (_, index) => ({ ...sampleCustomer,
  id: 200000 + index, name: '客户窗口' + String(index + 1).padStart(4, '0') }))];
data.orders = Array.from({ length: 230 }, (_, index) => ({ id: 300000 + index, orderNo: 'WINDOW-' + String(index + 1).padStart(3, '0'),
  date: '2026-10-14 09:00:00', customer: sampleCustomer.name, customerId: sampleCustomer.id, salesRep: '示例业务员', quantity: 2,
  orderAmount: 24000, payableAmount: 24000, paidAmount: 0, arrearsAmount: 24000, status: '待付款', stockDeducted: true,
  items: [{ goodsId: data.goods[0].id, itemName: 'Historical Window goods', size: '2', color: 'NATURE', unitPrice: 12000, quantity: 2, amount: 24000 }], paymentRecords: [] }));
const commissionRows = Array.from({ length: 210 }, (_, index) => ({ id: index + 1, time: '2026-10-14 10:00:00', orderNo: 'COMMISSION-' + String(210 - index).padStart(3, '0'),
  amount: 100, baseAmount: 100, earnedAmount: 5, eventType: 'payment', currencyCode: 'NGN' }));
let browser, server, page, releaseOrderQuery, heldOrderQuery = false, holdNextOrderQuery = false, deletes = 0;
const calls = [];
const paged = (rows, options) => {
  const pageSize = Math.min(200, Number(options.pageSize || 30)), pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pageCount, Math.max(1, Number(options.page || 1)));
  return { rows: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize, pageCount };
};
function summary(order) {
  const keys = ['id','orderNo','date','customer','customerId','salesRep','quantity','orderAmount','payableAmount','paidAmount','arrearsAmount','status','currencyCode','amountFormatVersion'];
  return { ...Object.fromEntries(keys.filter(key => order[key] !== undefined).map(key => [key, order[key]])), canDelete: false,
    deletePermissionDeferred: order.canDelete === true, detailsDeferred: true };
}
async function login(type, account) {
  await page.locator('#confirmCompanyEntry, #loginForm').first().waitFor();
  if (await page.locator('#confirmCompanyEntry').isVisible()) await page.locator('#confirmCompanyEntry').click();
  await page.locator(`[data-role="${type}"]`).click();
  await page.locator('[name="account"]').fill(account); await page.locator('[name="password"]').fill('123456');
  await page.locator('#loginForm [type="submit"]').click(); await page.locator('.app-shell').waitFor();
}
async function windowAt(kind, last, selector, maximum = 150) {
  if (['catalog', 'commission'].includes(kind) && last <= 5) {
    const module = kind === 'catalog' ? 'mobileCatalogGoods' : 'mobileCommission';
    await expect.poll(() => Number(calls.filter(call => call.module === module).at(-1)?.page)).toBe(last);
    await expect(page.locator(selector)).toHaveCount(last * 30);
    await expect(page.locator(`[data-window-kind="${kind}"]`)).toHaveCount(0);
  } else {
    await expect(page.locator(`[data-window-kind="${kind}"]`)).toHaveAttribute('data-last-page', String(last));
  }
  assert((await page.locator(selector).count()) <= maximum, kind + ' must keep a bounded DOM window');
}
async function forward(kind, moreId, pages, selector) {
  for (let next = 2; next <= pages; next++) { await page.locator('#' + moreId).click(); await windowAt(kind, next, selector); }
}
(async () => {
  try {
    server = require('../src/mobile-server').createMobileServer({ getState: () => data, securityRoot: path.join(output, 'security'),
      installationId: 'mobile-window-ui', listenHost: '127.0.0.1', listenPort: 0,
      queryDatabaseList: async options => {
        calls.push({ module: options.module, page: options.page, pageSize: options.pageSize, filters: options.filters, summaryOnly: options.summaryOnly });
        const filters = options.filters || {};
        if (options.module === 'mobileOrders') {
          if (holdNextOrderQuery) { holdNextOrderQuery = false; heldOrderQuery = true; await new Promise(resolve => { releaseOrderQuery = resolve; }); }
          let rows = shared.ordersForActor(data, options.actor);
          if (filters.search) rows = rows.filter(row => row.orderNo.includes(filters.search));
          const result = paged(rows, options); if (options.summaryOnly) result.rows = result.rows.map(summary); return result;
        }
        if (options.module === 'mobileCatalogGoods') {
          let rows = shared.buildMobileCatalog(data, options.actor).goods;
          if (filters.goodsIds) { const ids = new Set(String(filters.goodsIds).split(',').map(Number)); rows = rows.filter(row => ids.has(row.id)); }
          if (filters.search) rows = rows.filter(row => [row.name,row.size,row.color].some(value => String(value).includes(filters.search)));
          return { ...paged(rows, options), summary: { colors: ['NATURE'] } };
        }
        if (options.module === 'mobileCustomers') {
          let rows = shared.customersForActor(data, options.actor);
          if (filters.customerId) rows = rows.filter(row => Number(row.id) === Number(filters.customerId));
          if (filters.search) rows = rows.filter(row => row.name.includes(filters.search));
          return { ...paged(rows, options), summary: { total: rows.length } };
        }
        if (options.module === 'mobileCommission') return { ...paged(commissionRows, options), summary: { payable: 21000, commission: 1050 } };
        throw new Error('Unexpected mobile UI test query: ' + options.module);
      },
      queryDatabaseDetail: async options => { calls.push({ detail: options.businessNo }); return { row: data.orders.find(row => row.orderNo === options.businessNo) || null }; },
      mutateState: async (action, callback) => { assert.equal(action, 'mobile-order-delete'); deletes++; return callback(data); } });
    const status = await server.start();
    const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
    if (!executablePath) throw new Error('No installed browser for mobile UI verification');
    browser = await chromium.launch({ headless: true, executablePath });
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1180, height: 820 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => evidence.errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') evidence.consoleErrors.push(message.text()); });
    const url = `https://127.0.0.1:${status.port}/mobile/`; await page.goto(url); await login('salesRep', '示例业务员');
    evidence.identity = { url: page.url(), title: await page.title() };
    assert((await page.locator('.app-shell').innerText()).length > 100);
    assert.equal(await page.locator('vite-error-overlay, nextjs-portal').count(), 0);
    await windowAt('catalog', 1, '.goods-list .goods-card');
    const firstGoods = await page.locator('.goods-list [data-add]').first().getAttribute('data-add');
    await page.locator('.goods-list [data-add]').first().click();
    await page.locator(`[data-qty="${firstGoods}"]`).fill('3');
    await page.locator(`[data-qty="${firstGoods}"]`).press('Tab');
    await forward('catalog', 'loadMoreCatalogGoods', 21, '.goods-list .goods-card');
    await expect(page.locator('[data-window-kind="catalog"]')).toHaveAttribute('data-first-page', '17');
    assert.equal(await page.locator('.catalog-count').filter({ hasText: /620/ }).count() > 0, true);
    assert.equal(await page.locator(`[data-qty="${firstGoods}"]`).inputValue(), '3', 'LRU eviction must retain the current cart draft');
    await page.locator('#loadPreviousCatalogGoods').click();
    await expect(page.locator('[data-window-kind="catalog"]')).toHaveAttribute('data-first-page', '16');
    await page.screenshot({ path: path.join(output, 'catalog-window-cart.png') });
    evidence.checks.push({ id: 'catalog-21-pages-bounded-and-cart-preserved', passed: true });
    await page.locator('.bottom-nav [data-view="orders"]').click(); await windowAt('orders', 1, '.order-list .order-card');
    await forward('orders', 'loadMoreOrders', 8, '.order-list .order-card');
    await expect(page.locator('[data-window-kind="orders"]')).toHaveAttribute('data-first-page', '4');
    assert.equal(await page.locator('[data-detail="WINDOW-001"]').count(), 1, 'The earliest order must still be reachable');
    await page.locator('[data-detail="WINDOW-001"]').click(); await page.locator('#backOrders').waitFor();
    assert((await page.locator('.detail-pane').innerText()).includes('WINDOW-001'));
    await page.locator('#backOrders').click();
    for (let first = 3; first >= 1; first--) { await page.locator('#loadPreviousOrders').click(); await expect(page.locator('[data-window-kind="orders"]')).toHaveAttribute('data-first-page', String(first)); }
    assert.equal(await page.locator('[data-detail="WINDOW-230"]').count(), 1, 'The newest order must remain reachable again');
    assert(calls.filter(call => call.module === 'mobileOrders').every(call => call.summaryOnly === true));
    const deleteRow = data.orders.find(row => row.orderNo === 'WINDOW-230'); deleteRow.collectionProcessed = true;
    deleteRow.paymentRecords = [{ time: '2026-10-14 10:00:00', amount: 0, cashAmount: 0, method: '现金', source: '订单收款', remaining: 24000 }];
    await page.locator('[data-delete-order="WINDOW-230"]').click();
    await expect(page.locator('.error').filter({ hasText: /付款流水|收款中处理/ })).toBeVisible();
    assert.equal(await page.locator('#confirmOk').count(), 0); assert.equal(deletes, 0, 'A collection after the list query must block deletion before confirmation');
    await page.screenshot({ path: path.join(output, 'order-window-delete-block.png') });
    evidence.checks.push({ id: 'orders-earliest-newest-and-delete-recheck', passed: true });
    await page.locator('.bottom-nav [data-view="me"]').click(); await page.locator('[data-workspace-view="customers"]').click();
    await windowAt('customers', 1, '.customer-list .customer-card');
    await forward('customers', 'loadMoreCustomers', 8, '.customer-list .customer-card');
    await page.locator('#loadPreviousCustomers').click(); await expect(page.locator('[data-window-kind="customers"]')).toHaveAttribute('data-first-page', '3');
    await page.locator('[data-customer-detail]').first().click(); await page.locator('.detail-pane .detail-card h2').waitFor();
    evidence.checks.push({ id: 'customers-window-and-demand-detail', passed: true });
    await page.locator('.bottom-nav [data-view="cart"]').click(); await page.locator('#openCustomerPicker').click();
    await windowAt('customerPicker', 1, '.customer-picker-list [data-customer-select]');
    await forward('customerPicker', 'loadMoreCustomerPicker', 8, '.customer-picker-list [data-customer-select]');
    await page.locator('#loadPreviousCustomerPicker').click(); await expect(page.locator('[data-window-kind="customerPicker"]')).toHaveAttribute('data-first-page', '3');
    await page.locator('.customer-picker-list [data-customer-select]').first().click();
    await expect(page.locator('#cancelCustomerPicker')).toHaveCount(0);
    assert.equal(await page.locator(`[data-qty="${firstGoods}"]`).inputValue(), '3');
    evidence.checks.push({ id: 'customer-picker-window-and-draft', passed: true });
    await page.locator('.bottom-nav [data-view="orders"]').click(); await windowAt('orders', 1, '.order-list .order-card');
    holdNextOrderQuery = true; await page.locator('#loadMoreOrders').click();
    await expect.poll(() => heldOrderQuery).toBe(true);
    assert.equal(await page.locator('#loadMoreOrders').isDisabled(), true, 'Pending paging immediately exposes busy feedback');
    await page.locator('.bottom-nav [data-view="me"]').click(); await page.locator('#logoutBtn').click();
    if (await page.locator('#confirmOk').isVisible()) await page.locator('#confirmOk').click();
    await page.locator('#loginForm').waitFor(); releaseOrderQuery();
    await login('customer', '示例客户');
    await page.locator('.bottom-nav [data-view="commission"]').click(); await windowAt('commission', 1, '.commission-list > *');
    await forward('commission', 'loadMoreCommission', 7, '.commission-list > *');
    await expect(page.locator('[data-window-kind="commission"]')).toHaveAttribute('data-first-page', '3');
    await page.locator('#loadPreviousCommission').click(); await expect(page.locator('[data-window-kind="commission"]')).toHaveAttribute('data-first-page', '2');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.documentElement.dataset.mobileLayout === 'portrait');
    assert(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth <= 1));
    await page.screenshot({ path: path.join(output, 'commission-phone-window.png') });
    evidence.checks.push({ id: 'commission-window-and-late-account-response', passed: true });
    assert.deepEqual(evidence.errors, []);
    evidence.passed = true; console.log('MOBILE_WINDOW_UI_TEST_PASS');
  } catch (error) {
    evidence.passed = false; evidence.error = { message: error.message, stack: error.stack };
    if (page) await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {}); throw error;
  } finally {
    releaseOrderQuery?.(); await browser?.close(); server?.stop();
    evidence.calls = calls; evidence.afterHashes = hashes(); evidence.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(output, 'result.json'));
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
