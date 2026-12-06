'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (!process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const { DatabaseSync } = require('node:sqlite');
const ui = require('./fixtures/scale-electron-ui.cjs'), scenarios = require('./fixtures/scale-ui-scenarios.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-money-input-gui-'));
const dataRoot = path.join(root, 'data');
for (const directory of [dataRoot, path.join(root, 'roaming'), path.join(root, 'local')]) fs.mkdirSync(directory);
Object.assign(process.env, { BUSINESS_MANAGER_USER_DATA: dataRoot, BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
  BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
  BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') });
const file = path.join(dataRoot, 'business-manager.sqlite');
const report = { kind: 'real-main-authenticated-money-input-gui', root, acceptance: false, checks: [], errors: [],
  browser: 'Browser plugin not available; repository Electron/Playwright', definition: 'Small native V2 ledger with normal main process and authenticated IPC. Form controls submit real business transactions. No scale or release acceptance is claimed.' };
let session;
const all = (sql, values = []) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all(...values); } finally { db.close(); } };
const one = (sql, values) => all(sql, values)[0];
async function openCatalogPriceInput(page, goodsId) {
  const target = one('SELECT name,size,color FROM goods WHERE id=?', [goodsId]);
  assert(target && target.name, 'The test SKU must exist in SQLite');
  await ui.navigate(page, 'goodsManage');
  const row = page.locator('#tableBody tr').filter({ hasText:target.name })
    .filter({ has:page.getByRole('cell',{name:String(target.size),exact:true}) })
    .filter({ has:page.getByRole('cell',{name:target.color,exact:true}) });
  const edit = row.getByRole('button', { name:'编辑', exact:true });
  await edit.waitFor({ state:'visible' });
  assert.equal(await row.count(), 1, 'Only the selected currency/size/color SKU may be opened');
  await edit.click();
  const modal = page.locator('#modalBackdrop:not(.hidden) .goods-editor-modal');
  await modal.getByText('编辑商品', { exact:true }).waitFor({ state:'visible' });
  const input = modal.locator('input[data-key="price"]');
  await input.waitFor({ state:'visible' });
  assert(await input.isEditable(), 'The real selected SKU price must be editable');
  return input;
}
async function readyDialog(page) {
  await page.waitForFunction(() => !document.querySelector('#appDialogOk')?.disabled && Boolean(document.querySelector('#appDialogBackdrop:not(.hidden)')));
  await page.locator('#appDialogOk').click();
  await ui.waitForBackdropHidden(page, '#appDialogBackdrop');
}
(async () => {
  const options = { orders: 64, batchSize: 11, customers: 12, representatives: 3, goodsPerCurrency: 10, longPayments: 4,
    hotDayOrders: 21, initialStock: 100000000, startDate: '2019-01-01', anchorDate: new Date().toISOString().slice(0, 10) };
  const metadata = await require('./fixtures/scale-native-ledger.cjs').createTemplates(dataRoot, options, () => {});
  const fixture = { root, dataRoot, databaseFile: file, credentials: metadata.credentials, options };
  session = await ui.launchSession(fixture, path.join(root, 'session'), {});
  let page = session.page; page.setDefaultTimeout(15000); page.on('pageerror', error => report.errors.push(error.message));
  report.identity = { url: page.url(), title: await page.title() }; report.startup = session.startup;
  const goodsId = metadata.catalog.USD[0].id;
  const before = one('SELECT price,stock FROM goods WHERE id=?', [goodsId]);
  const historicalPrices = all('SELECT id,unit_price,amount FROM sales_order_item WHERE goods_id=? ORDER BY id', [goodsId]);
  await (await openCatalogPriceInput(page, goodsId)).fill('12.34');
  await page.screenshot({ path: path.join(root, 'goods-usd-editor.png') });
  await page.locator('#modalSave').click();
  await page.waitForFunction(() => Boolean(document.querySelector('#appDialogBackdrop:not(.hidden)')));
  const protectedMessage = await page.locator('#appDialogMessage').innerText();
  assert(protectedMessage.includes('请明确确认新币种价格'), 'The existing foreign-currency price protection must remain active');
  assert.deepEqual(one('SELECT price,stock FROM goods WHERE id=?', [goodsId]), before);
  report.checks.push({ name: 'Foreign currency change protection retains original price and stock', passed: true, message: protectedMessage });
  await readyDialog(page); await ui.closeModal(page);
  let currencyContextIndex = 0;
  const companyCurrency = async code => {
    if (one("SELECT value FROM system_config WHERE code='currency_code'").value === code) return;
    // Operating currency is immutable after business starts. Test each legacy
    // currency context through a closed, isolated fixture and a fresh Main.
    const tables = ['sales_order', 'sales_order_item', 'order_payment', 'stock_history', 'audit_log'];
    const history = () => JSON.stringify(tables.map(table => all('SELECT * FROM ' + table + ' ORDER BY rowid')));
    const prior = history(); await session.close(); session = null;
    require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(file, code);
    assert.equal(history(), prior, 'Preparing a legacy currency context preserves all business and history rows');
    session = await ui.launchSession(fixture, path.join(root, 'session-currency-' + (++currencyContextIndex)), {});
    page = session.page; page.setDefaultTimeout(15000); page.on('pageerror', error => report.errors.push(error.message));
    report.currencyContexts ||= [];
    report.currencyContexts.push({ currency: code, actualMainRestart: true, historyPreserved: true, startup: session.startup });
  };
  await companyCurrency('USD');
  await (await openCatalogPriceInput(page, goodsId)).fill('12.34');
  await page.locator('#modalSave').click();
  await ui.waitForBackdropHidden(page, '#modalBackdrop');
  const edited = one('SELECT g.price,g.stock,p.original_price,p.currency_code FROM goods g JOIN goods_currency_price p ON p.goods_id=g.id AND p.currency_code=? WHERE g.id=?', ['USD', goodsId]);
  assert.equal(edited.price, 1234); assert.equal(edited.original_price, 1234); assert.equal(edited.stock, before.stock);
  assert.deepEqual(all('SELECT id,unit_price,amount FROM sales_order_item WHERE goods_id=? ORDER BY id', [goodsId]), historicalPrices);
  report.checks.push({ name: 'USD cents and inventory/history preserved in the selected company currency', passed: true, normalized: edited });
  await companyCurrency('XOF'); await ui.navigate(page, 'goodsManage');
  const sku = one('SELECT category_id,name,size,color,stock,warn,discount FROM goods WHERE id=?', [goodsId]);
  const csv = 'category,name,size,color,price,stock,warn,discount,customerCommissionRate\n'
    + [sku.category_id, sku.name, sku.size, sku.color, '12.34', sku.stock + 1, sku.warn, sku.discount, '5'].join(',');
  report.csvCatalog = await page.evaluate(id => ({ cachedGoods: state.data.goods.length, existingTargetCached: state.data.goods.some(row => row.id === id) }), goodsId);
  assert.equal(report.csvCatalog.cachedGoods, 0, 'Exercise the real thin bootstrap with no full renderer catalog');
  assert.equal(report.csvCatalog.existingTargetCached, false, 'The importer must discover this existing SKU through the database');
  await page.evaluate(csv => { window.__moneyInputCsv = { settled: false }; importGoodsRows(csv).then(() => { window.__moneyInputCsv.settled = true; }, error => { window.__moneyInputCsv.error = error.message; window.__moneyInputCsv.settled = true; }); }, csv);
  await ui.waitForDialogReady(page, '确认导入商品'); await readyDialog(page);
  await page.waitForFunction(() => window.__moneyInputCsv.settled);
  assert.equal(await page.evaluate(() => window.__moneyInputCsv.error), undefined);
  const imported = one('SELECT g.price,g.stock,p.original_price FROM goods g JOIN goods_currency_price p ON p.goods_id=g.id AND p.currency_code=? WHERE g.id=?', ['USD', goodsId]);
  assert.equal(imported.original_price, 1234); assert.equal(imported.price, 1234); assert.equal(imported.stock, sku.stock + 1);
  await page.screenshot({ path: path.join(root, 'csv-foreign-price-stock-imported.png') });
  // A bootstrap reconciliation may already retire the import notification.
  // SQL and completed import assertions above remain mandatory in either case.
  report.csvNotificationVisible = await page.locator('#appDialogBackdrop').isVisible();
  if (report.csvNotificationVisible) await readyDialog(page);
  report.checks.push({ name: 'CSV stock-only import retains trusted USD cents under XOF company', passed: true, normalized: imported });
  const expectedStock = before.stock + 1;
  await companyCurrency('NGN');
  await ui.navigate(page, 'goodsMaintain');
  await page.evaluate(async id => { state.goodsMaintainSelectedIds = new Set([id]); await openBatchGoodsDialog('price', '批量设置价格'); }, goodsId);
  const choose = async (key, value) => {
    const control = page.locator('#modalBody .smart-select[data-key="' + key + '"]');
    const label = await control.evaluate((node, value) => node.__smartOptions.find(option => option.value === value)?.label, value);
    assert(label, 'The visible selection must offer ' + value);
    await control.locator('.smart-select-trigger').click();
    await page.getByRole('option', { name: label, exact: true }).click();
  };
  await choose('priceMode', '按金额增减'); await choose('currencyCode', 'USD');
  await page.locator('#modalBody [data-key=value]').fill('0.50');
  await page.screenshot({ path: path.join(root, 'batch-usd-cents.png') });
  await page.locator('#modalSave').click(); await ui.waitForDialogReady(page, '确认批量设置商品'); await readyDialog(page);
  await ui.waitForBackdropHidden(page, '#modalBackdrop');
  const adjusted = one('SELECT g.price,g.stock,p.original_price,p.currency_code FROM goods g JOIN goods_currency_price p ON p.goods_id=g.id AND p.currency_code=? WHERE g.id=?', ['USD', goodsId]);
  assert.equal(adjusted.original_price, 1284); assert.equal(adjusted.price, 1284); assert.equal(adjusted.stock, expectedStock);
  report.checks.push({ name: 'Explicit USD fixed batch cents through authenticated IPC', passed: true, normalized: adjusted });
  const context = scenarios.scenarioContext(fixture, page);
  const prepared = await scenarios.prepareScenario(context, 'linked-return', 'real-gui-source-ownership');
  const originalCustomer = context.customer.name, otherCustomer = metadata.customers.find(row => row.name !== originalCustomer).name;
  const beforeReturn = { count: one('SELECT COUNT(*) AS n FROM return_order').n, revision: one('SELECT revision FROM dashboard_revision WHERE id=1').revision,
    stock: one('SELECT stock FROM goods WHERE id=?', [context.firstGoods.id]).stock, counters: all("SELECT counter_key,max_no FROM business_no_counter WHERE prefix='RT' ORDER BY counter_key") };
  const customerInput = page.locator('#modalBody input[data-key=customer]:visible, #modalBody [data-key=customer] input:visible').first();
  await customerInput.fill(otherCustomer);
  await page.locator('#modalSave').click();
  await page.waitForFunction(() => Boolean(document.querySelector('#appDialogBackdrop:not(.hidden)')));
  let message = await page.locator('#appDialogMessage').innerText();
  const mismatch = /退货客户必须与原(?:订单|单)客户(?:身份)?一致/;
  if (!mismatch.test(message)) { await readyDialog(page); await page.waitForFunction(() => Boolean(document.querySelector('#appDialogBackdrop:not(.hidden)'))); message = await page.locator('#appDialogMessage').innerText(); }
  assert(mismatch.test(message), 'The specific source/customer mismatch must be visible: ' + message);
  assert.equal(one('SELECT COUNT(*) AS n FROM return_order').n, beforeReturn.count);
  assert.equal(one('SELECT revision FROM dashboard_revision WHERE id=1').revision, beforeReturn.revision);
  assert.equal(one('SELECT stock FROM goods WHERE id=?', [context.firstGoods.id]).stock, beforeReturn.stock);
  assert.deepEqual(all("SELECT counter_key,max_no FROM business_no_counter WHERE prefix='RT' ORDER BY counter_key"), beforeReturn.counters);
  await page.screenshot({ path: path.join(root, 'source-customer-rejected.png') }); await readyDialog(page);
  report.checks.push({ name: 'Wrong customer/source rejected without business or number writes', passed: true, message });
  await customerInput.fill(originalCustomer);
  const verify = await scenarios.runScenario(context, 'linked-return', prepared); const result = await verify();
  assert.equal(one('SELECT stock FROM goods WHERE id=?', [context.firstGoods.id]).stock, beforeReturn.stock + 1);
  assert.equal(one('SELECT revision FROM dashboard_revision WHERE id=1').revision, beforeReturn.revision + 1);
  report.checks.push({ name: 'Corrected source return commits linked rows, amount, customer credit and stock once', passed: true, normalized: result });
  assert.deepEqual(report.errors, []); report.passed = true;
  await page.screenshot({ path: path.join(root, 'corrected-return-saved.png') });
})().catch(async error => { report.passed = false; report.failure = { message: error.message, stack: error.stack }; process.exitCode = 1;
  if (session?.page) { report.body = await session.page.locator('body').innerText().catch(() => ''); await session.page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {}); }
}).finally(async () => { await session?.close(); report.completedAt = new Date().toISOString(); fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ root, passed: report.passed, checks: report.checks.map(row => row.name), failure: report.failure })); });
