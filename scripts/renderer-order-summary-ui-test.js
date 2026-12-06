'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { navigate, closeModal, nextPaint } = require('./fixtures/scale-electron-ui.cjs');
const project = path.resolve(__dirname, '..');
let application, page, fixture;
const report = { browser: 'Browser plugin not available; repository Electron/Playwright workflow', checks: [], screenshots: [], console: [] };
const check = (name, result) => { report.checks.push({ name, ...result }); console.log(name); };
function sql(query, ...values) {
  const db = new DatabaseSync(fixture.file, { readOnly: true });
  try { return db.prepare(query).all(...values).map(row => ({ ...row })); } finally { db.close(); }
}
async function dismissNotice() {
  if (await page.locator('#appDialogBackdrop:not(.hidden)').count()) {
    await page.locator('#appDialogOk').click();
    await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
  }
}
async function screenshot(name) {
  const file = path.join(fixture.root, name + '.png');
  await page.screenshot({ path: file }); report.screenshots.push(file);
}
async function confirmAction(title) {
  await page.waitForFunction(value => document.querySelector('#appDialogBackdrop:not(.hidden) #appDialogTitle')?.textContent.includes(value), title);
  await page.locator('#appDialogOk').click();
}
async function reasonAndConfirm(reason, title) {
  await page.locator('#modalBody [data-key=value]').fill(reason);
  await page.locator('#modalSave').click();
  await confirmAction(title);
}
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
  const { store } = fixture;
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const category = await action('desktop-goods-category-save', { name: '摘要验证' });
  await action('desktop-sales-rep-save', { name: 'Summary rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Summary buyer', salesRep: 'Summary rep', returnBalance: '0', commissionBalance: '0' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Summary item', size: '8', color: 'NATURE', originalPrice: '100', stock: 100 });
  const make = async (options = {}) => (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Summary buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', ...options })).order;
  const partial = await make();
  await store.mutateOrderPaymentInDatabase({ orderNo: partial.orderNo, cashAmount: '10', collection: true, actor: 'admin' });
  const pending = await make();
  const zero = await make();
  await store.mutateOrderPaymentInDatabase({ orderNo: zero.orderNo, cashAmount: '0', collection: true, actor: 'admin' });
  const trash = await make();
  await store.mutateDesktopOrderDeleteInDatabase({ orderNo: trash.orderNo, reason: '摘要垃圾桶验证', actor: 'admin' });
  const currencyConfig = JSON.parse(fixture.readTable('system_config').find(row => row.code === 'currency_code').payload_json);
  await assert.rejects(action('desktop-system-record-save', { ...currencyConfig, entity: 'configs', value: 'NGN' }), { code: 'BUSINESS_CURRENCY_LOCKED' });
  require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(fixture.file, 'NGN');
  const commission = await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply', { mode: 'disabled', actor: 'admin' });
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { versionId: commission.versionId, confirmed: true, actor: 'admin' });
  const largeGoods = await action('desktop-goods-save', { categoryId: category.id, name: 'Large amount', size: '10', color: 'NATURE', originalPrice: '274377000', stock: 20 });
  const longRemark = '完整备注开始|' + 'x'.repeat(7 * 1024 * 1024) + '|完整备注结束';
  const large = await make({ items: [{ goodsId: largeGoods.id, quantity: 10 }], remark: longRemark });
  await store.mutateOrderPaymentInDatabase({ orderNo: large.orderNo, cashAmount: '0', collection: true, actor: 'admin' });
  const returnItemGoods = await action('desktop-goods-save', { categoryId: category.id, name: 'Return item', size: '12', color: 'NATURE', originalPrice: '1000', stock: 20 });
  const returnedOrder = await make({ items: [{ goodsId: returnItemGoods.id, quantity: 5 }] });
  const returnedDocument = await action('desktop-return-save', { sourceOrderNo: returnedOrder.orderNo, customer: returnedOrder.customer,
    salesRep: returnedOrder.salesRep, items: [{ goodsId: returnItemGoods.id, sourceOrderLineId: returnedOrder.items[0].lineId,
      size: '12', color: 'NATURE', quantity: 2, unitPrice: '1000' }] });
  assert.equal(returnedDocument.row.receivableReduction, 200000);
  assert.equal(returnedDocument.row.deductionAmount, 0);
  assert.equal(sql('SELECT arrears_amount FROM sales_order WHERE order_no=?', returnedOrder.orderNo)[0].arrears_amount, 300000);
  check('fixture', { orders: [partial.orderNo, pending.orderNo, zero.orderNo, trash.orderNo, large.orderNo, returnedOrder.orderNo], longRemarkLength: longRemark.length });
  const config = path.join(fixture.root, 'ui-release.json');
  fs.writeFileSync(config, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
  application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
    args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env: { ...process.env,
      FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root,
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_V2_RUNTIME_TEST: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0',
      BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: config } });
  page = await application.firstWindow(); page.setDefaultTimeout(20000);
  page.on('pageerror', error => report.console.push({ kind: 'pageerror', text: error.message }));
  page.on('console', message => { if (['error', 'warning'].includes(message.type())) report.console.push({ kind: message.type(), text: message.text().slice(0, 3000) }); });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#loginUsername').fill('admin'); await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  check('page identity', { url: page.url(), title: await page.title(), meaningful: Boolean(await page.locator('#pageTitle').innerText()) });
  report.driver = await page.evaluate(() => desktopAPI.getDatabaseEngineStatus());
  assert.equal(report.driver.active, 'native'); assert.equal(report.driver.driver, 'better-sqlite3');
  await page.evaluate(order => openOrderCollectionDialog({ ...order, currencyCode: 'NGN' }, {
    skipLiveLookup: true, prepaymentContext: { linked: true, permissions: { allocate: true }, summary: { prepayment: '20.00' } }
  }), pending);
  const prepaymentChoice = page.locator('input[name="applyPrepaymentDeduction"][value="yes"]');
  await prepaymentChoice.waitFor(); assert(await prepaymentChoice.isEnabled());
  await prepaymentChoice.check();
  const prepaymentInput = page.locator('#modalBody input[data-key="prepaymentDeduction"]');
  assert(await prepaymentInput.isEnabled()); assert(Number(await prepaymentInput.getAttribute('max')) > 0);
  check('prepayment collection control', { enabled: true, balance: await page.locator('#collectionPrepaymentAvailability').innerText() });
  await screenshot('collection-prepayment-1440x1000');
  await page.setViewportSize({ width: 1024, height: 768 }); await nextPaint(page);
  await screenshot('collection-prepayment-1024x768'); await closeModal(page);
  await page.setViewportSize({ width: 1440, height: 1000 }); await nextPaint(page);
  await page.evaluate(() => {
    window.__orderSummaryQa = { lists: [], merges: [] };
    const query = queryDbPagedRows;
    queryDbPagedRows = async function (mod) {
      const result = await query(mod);
      if (result && ['orderManage', 'orderMoney', 'arrearsOrder', 'orderTrash'].includes(mod.id)) {
        __orderSummaryQa.lists.push({ module: mod.id, bytes: new TextEncoder().encode(JSON.stringify(result)).length,
          rows: result.rows.map(row => ({ orderNo: row.orderNo, deferred: row.detailsDeferred, fullFields: ['items', 'paymentRecords', 'remark'].filter(key => Object.hasOwn(row, key)),
            financial: orderHasFinancialActivity(row), paid: row.paidAmount, currency: row.currencyCode })) });
      }
      return result;
    };
    const merge = mergeDocumentDetailRow;
    mergeDocumentDetailRow = function (...args) {
      const row = merge(...args);
      __orderSummaryQa.merges.push({ orderNo: row.orderNo, items: row.items?.length, payments: row.paymentRecords?.length,
        remarkLength: row.remark?.length || 0, deferred: Boolean(row.detailsDeferred) });
      return row;
    };
  });
  for (const moduleId of ['orderManage', 'orderMoney', 'arrearsOrder', 'orderTrash']) {
    await navigate(page, moduleId);
    const observed = await page.evaluate(id => __orderSummaryQa.lists.filter(row => row.module === id).at(-1), moduleId);
    assert(observed?.rows.length, moduleId); assert(observed.bytes < 32768, moduleId + ' list remains small');
    assert(observed.rows.every(row => row.deferred && !row.fullFields.length));
    assert.equal(await page.locator('.database-query-error').count(), 0); check('summary ' + moduleId, observed);
  }
  const flags = await page.evaluate(() => __orderSummaryQa.lists.flatMap(list => list.rows));
  assert(flags.some(row => row.orderNo === pending.orderNo && !row.financial));
  assert(flags.some(row => row.orderNo === zero.orderNo && row.financial && row.paid === 0));
  await navigate(page, 'orderManage');
  for (const width of [1440, 1060]) {
    await page.setViewportSize({ width, height: 1000 }); await nextPaint(page);
    await page.waitForFunction(() => [...document.querySelectorAll('#stats .dialog-money-fit')].some(node => node.textContent.includes('2,743,770,000')));
    const geometry = await page.evaluate(() => [...document.querySelectorAll('#stats .money-report-summaries .dialog-money-fit')].map(node => {
      const box = node.getBoundingClientRect(), card = node.closest('.commission-summary-cell').getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(node); const textBox = range.getBoundingClientRect();
      return { text: node.textContent, font: getComputedStyle(node).fontSize, width: box.width, height: box.height, textWidth: textBox.width, textHeight: textBox.height,
        fits: textBox.left >= box.left - 1 && textBox.right <= box.right + 1 && textBox.top >= card.top - 1 && textBox.bottom <= card.bottom + 1 };
    }));
    assert(geometry.every(row => row.fits), JSON.stringify(geometry)); check('amount geometry ' + width, { geometry });
    await screenshot('order-summary-' + width);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#tableBody tr').filter({ hasText: large.orderNo }).getByRole('button', { name: '明细', exact: true }).click();
  await page.locator('.order-detail-sheet').waitFor(); assert.match(await page.locator('.order-detail-sheet').innerText(), /Large amount/);
  assert((await page.evaluate(() => __orderSummaryQa.merges.at(-1))).remarkLength === longRemark.length);
  await screenshot('summary-full-detail'); await closeModal(page);
  await navigate(page, 'orderMoney');
  const returnedRow = page.locator('#tableBody tr').filter({ hasText: returnedOrder.orderNo });
  await returnedRow.getByRole('button', { name: '明细', exact: true }).click();
  await page.locator('.order-detail-modal .returned-order-item').waitFor();
  const returnedRows = await page.locator('.order-detail-modal .order-items-table-wrap tbody tr').evaluateAll(rows => rows.map(row => ({
    returned: row.classList.contains('returned-order-item'), text: row.innerText, quantity: row.cells[7]?.innerText,
    cellDecorations: [...row.cells].map(cell => getComputedStyle(cell).textDecorationLine)
  })));
  assert.equal(returnedRows.length, 2);
  assert.equal(returnedRows[0].returned, false); assert.equal(returnedRows[0].quantity, '3');
  assert.equal(returnedRows[1].returned, true); assert.equal(returnedRows[1].quantity, '2');
  assert(returnedRows[1].cellDecorations.every(value => value.includes('line-through')), JSON.stringify(returnedRows[1].cellDecorations));
  assert.match(returnedRows[1].text, /已退.*RT-/);
  assert.match(await page.locator('.order-detail-modal .return-records-wrap').innerText(), /RT-/);
  await screenshot('returned-order-detail'); await closeModal(page);
  const pendingRow = page.locator('#tableBody tr').filter({ hasText: pending.orderNo });
  await pendingRow.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#modalBody input[data-role=quantity]').first().waitFor();
  assert.equal(await page.locator('#modalBody input[data-role=quantity]').first().inputValue(), '1'); await closeModal(page);
  await pendingRow.getByRole('button', { name: '收款', exact: true }).click();
  await page.locator('#confirmCollection').waitFor();
  await page.locator('#modalBody [data-key=amount]').fill('12.34'); await page.locator('#confirmCollection').click();
  await confirmAction('确认'); await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#appDialogBackdrop:not(.hidden) #appDialogTitle')?.textContent === '打印订单');
  await page.locator('#appDialogCancel').click(); await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
  assert.equal(sql('SELECT paid_amount FROM sales_order WHERE order_no=?', pending.orderNo)[0].paid_amount, 1234);
  check('collection', { orderNo: pending.orderNo, paidMinor: 1234 });
  await navigate(page, 'arrearsOrder');
  await page.locator('#tableBody tr').filter({ hasText: partial.orderNo }).getByRole('button', { name: '还款', exact: true }).click();
  await page.locator('[data-role=debt-amount]').waitFor();
  assert.equal(Number(await page.locator('[data-role=debt-amount]').inputValue()), 90);
  await page.locator('[data-role=debt-amount]').fill('10.25');
  await page.locator('[data-role=debt-submit]').click(); await confirmAction('确认');
  await page.locator('#modalBackdrop').waitFor({ state: 'hidden' }); await dismissNotice();
  assert.equal(sql('SELECT paid_amount FROM sales_order WHERE order_no=?', partial.orderNo)[0].paid_amount, 2025);
  check('repayment', { orderNo: partial.orderNo, addedMinor: 1025, paidMinor: 2025 });
  await navigate(page, 'orderManage');
  await page.locator('#tableBody tr').filter({ hasText: partial.orderNo }).getByRole('button', { name: '打印', exact: true }).click();
  await page.locator('#printPreviewBackdrop').waitFor({ state: 'visible' });
  await page.locator('#printPreviewContent canvas').first().waitFor(); await screenshot('summary-print-preview');
  await page.locator('#printPreviewClose').click(); await page.locator('#printPreviewBackdrop').waitFor({ state: 'hidden' });
  check('print preview', { renderedCanvas: true, hardwarePrintInvoked: false });
  await page.locator('#tableBody tr').filter({ hasText: zero.orderNo }).getByRole('button', { name: '删除', exact: true }).click();
  await reasonAndConfirm('真实摘要界面删除验证', '确认删除订单');
  await page.waitForFunction(no => !document.querySelector('#tableBody')?.innerText.includes(no), zero.orderNo); await dismissNotice();
  assert(sql('SELECT deleted_at FROM sales_order WHERE order_no=?', zero.orderNo)[0].deleted_at);
  await navigate(page, 'orderTrash');
  await page.locator('#tableBody tr').filter({ hasText: zero.orderNo }).getByRole('button', { name: '恢复', exact: true }).click();
  await reasonAndConfirm('真实摘要界面恢复验证', '确认恢复订单');
  await page.waitForFunction(no => !document.querySelector('#tableBody')?.innerText.includes(no), zero.orderNo);
  assert(!sql('SELECT deleted_at FROM sales_order WHERE order_no=?', zero.orderNo)[0].deleted_at);
  check('delete and restore', { orderNo: zero.orderNo, restored: true });
  await navigate(page, 'returnService');
  await page.evaluate(() => openReturnEditor(moduleById('returnService')));
  const source = page.locator('#modalBody input[data-key=sourceOrderNo]:visible');
  await source.fill(returnedOrder.orderNo); await page.getByRole('option').filter({ hasText: returnedOrder.orderNo }).first().click();
  await page.waitForFunction(() => Boolean(document.querySelector('#modalBody input[data-role=quantity]')));
  const layout = await page.locator('.return-modal .line-editor').evaluate(node => {
    const editor = node.getBoundingClientRect(), body = node.closest('.modal-body').getBoundingClientRect();
    return { editorHeight: editor.height, editorWidth: editor.width, bodyWidth: body.width, tableColumns: node.querySelectorAll('thead th').length,
      bodyClientHeight: node.closest('.modal-body').clientHeight, bodyScrollHeight: node.closest('.modal-body').scrollHeight };
  });
  assert(layout.editorHeight >= 320, JSON.stringify(layout));
  assert.equal(layout.tableColumns, 8);
  check('return source selection and editor layout', { orderNo: returnedOrder.orderNo, visible: await source.inputValue(), layout });
  await screenshot('return-editor-1440x1000');
  await page.setViewportSize({ width: 1024, height: 768 }); await nextPaint(page);
  await page.waitForFunction(async () => {
    const node = document.querySelector('.return-modal .line-editor'); if (!node) return false;
    const first = node.getBoundingClientRect().width;
    await new Promise(requestAnimationFrame);
    const second = node.getBoundingClientRect().width;
    await new Promise(requestAnimationFrame);
    const third = node.getBoundingClientRect().width;
    return Math.abs(first - second) < 0.5 && Math.abs(second - third) < 0.5;
  });
  const compactLayout = await page.locator('.return-modal .line-editor').evaluate(node => {
    const table = node.querySelector('table');
    const controlBounds = [...table.querySelectorAll('td input[data-role="price"],td input[data-role="quantity"]')].map(control => {
      const input = control.getBoundingClientRect(), cell = control.closest('td').getBoundingClientRect();
      return { role: control.dataset.role, inputLeft: input.left, inputRight: input.right, cellLeft: cell.left, cellRight: cell.right };
    });
    return { height: node.getBoundingClientRect().height, tableWidth: table.clientWidth, tableScrollWidth: table.scrollWidth,
      bodyHeight: node.closest('.modal-body').clientHeight, bodyScrollHeight: node.closest('.modal-body').scrollHeight, controlBounds };
  });
  assert(compactLayout.height >= 320, JSON.stringify(compactLayout));
  assert(compactLayout.tableScrollWidth <= compactLayout.tableWidth + 1, JSON.stringify(compactLayout));
  assert(compactLayout.controlBounds.every(input => input.inputLeft >= input.cellLeft - 1 && input.inputRight <= input.cellRight + 1), JSON.stringify(compactLayout));
  await screenshot('return-editor-1024x768'); await closeModal(page);
  report.observations = await page.evaluate(() => __orderSummaryQa);
  assert(report.observations.merges.every(row => !row.deferred && row.items > 0));
  assert.deepEqual(report.console.filter(row => row.kind === 'pageerror'), []);
  report.sourceHashes = Object.fromEntries(['src/renderer/app.js', 'src/renderer/order-pages.js', 'src/renderer/styles.css', 'src/store/order-list-summary.js'].map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(project, file))).digest('hex')]));
  report.passed = true;
  console.log('RENDERER_ORDER_SUMMARY_UI_PASS');
})().catch(async error => {
  report.passed = false; report.error = error.stack; console.error(error.stack);
  if (page) { try { report.failureUi = (await page.locator('body').innerText()).slice(0, 15000); await screenshot('failed'); } catch {} }
  process.exitCode = 1;
}).finally(async () => {
  try { await application?.close(); } finally { if (fixture) { fs.writeFileSync(path.join(fixture.root, 'summary-ui-report.json'), JSON.stringify(report, null, 2)); console.log('Evidence: ' + fixture.root); } }
});
