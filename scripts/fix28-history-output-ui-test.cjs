'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const https = require('node:https');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { closeTestApplication } = require('./test-paths');
const project = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-fix28-history-ui-'));
const checks = [], screens = [];
let application, store, mobileServer, failure;

async function main() {
  process.env.BUSINESS_MANAGER_USER_DATA = root;
  process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES = '1';
  process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '1';
  process.env.BUSINESS_MANAGER_NEW_LEDGER_V2 = '0';
  const originalLoad = Module._load;
  Module._load = function (name, ...args) { return name === 'electron' ? { app: { getPath: () => root } } : originalLoad.call(this, name, ...args); };
  store = require('../src/store');
  const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
  const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
  try {
    await store.loadState();
    await action('onboarding-start', { mode: 'new' });
    const initial = await store.loadState();
    await action('system-record-save', { ...initial.configs.find(row => row.code === 'company_name'), entity: 'configs', value: '历史输出验证' });
    const preset = await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply', { mode: 'disabled', ...actor });
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { versionId: preset.versionId, confirmed: true, ...actor });
    await action('onboarding-progress', { stepId: 'company', status: 'completed' });
    await action('onboarding-complete', { teachingSkipped: true });
    await action('sales-rep-save', { name: 'History Rep', commissionRate: 0, baseSalary: 0 });
    const customer = await action('customer-save', { name: 'History Buyer', salesRep: 'History Rep' });
    const category = await action('goods-category-save', { name: '历史商品' });
    const goods = await action('goods-save', { categoryId: category.id, name: '原商品', originalPrice: 1000, size: '8', color: 'NATURE', stock: 40 });
    const create = async () => (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: customer.name, items: [{ goodsId: goods.id, quantity: 5 }] })).order;
    const complete = await create(), missing = await create();
    for (const order of [complete, missing]) {
      await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: 1000, collection: true });
      await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount: 2000, collection: true });
    }
    const returns = [];
    for (const reason of ['日期历史核对', '币种历史核对']) returns.push((await action('return-save', {
      customer: customer.name, priceOverrideReason: reason, items: [{ goodsId: goods.id, quantity: 1, size: '8', color: 'NATURE', unitPrice: 1000 }]
    })).row);
    const legacy = structuredClone(await store.loadState());
    delete legacy.orders.find(order => order.orderNo === missing.orderNo).paymentRecords[0].remaining;
    await store.closeStoreWorkerConnections();
    process.env.BUSINESS_MANAGER_USER_DATA = path.join(root, 'restored-ledger');
    await store.loadState();
    const restored = await store.importStateAndAiSnapshot(legacy);
    assert.equal(restored.storage, 'sqlite');
    const recovered = (await store.queryDatabaseDetail({ module: 'orders', businessNo: missing.orderNo })).row;
    assert.deepEqual(require('../src/shared/mobile-order').normalizedOrderPaymentRecords(recovered).map(row => row.remaining), [null, 2000]);
    checks.push({ case: 'supported-legacy-json-restore', remaining: [null, 2000] });
    const restoredState = await store.loadState();
    await store.persistStartupSecurityInDatabase(restoredState.users, restoredState.users, false);
    const mobileState = await store.loadState();
    mobileServer = require('../src/mobile-server').createMobileServer({ getState: () => mobileState,
      queryDatabaseList: store.queryDatabaseList, queryDatabaseDetail: store.queryDatabaseDetail,
      securityRoot: path.join(root, 'mobile-security'), installationId: 'fix28-history', listenHost: '127.0.0.1', listenPort: 0 });
    const mobileStatus = await mobileServer.start(), identity = mobileServer.identity();
    let mobileToken = '';
    const mobileRequest = (url, body) => new Promise((resolve, reject) => {
      const request = https.request({ hostname: '127.0.0.1', port: mobileStatus.port, path: url, method: body ? 'POST' : 'GET', rejectUnauthorized: false,
        headers: { 'content-type': 'application/json', ...require('../src/shared/mobile-identity').identityHeaders(identity),
          ...(mobileToken ? { authorization: 'Bearer ' + mobileToken } : {}) } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      request.on('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
    const mobileLogin = await mobileRequest('/mobile/auth/login', { ...identity, clientVersion: 4, loginType: 'customer', account: customer.name, password: '123456' });
    assert.equal(mobileLogin.status, 200, JSON.stringify(mobileLogin));
    mobileToken = mobileLogin.body.token;
    const mobileDetail = await mobileRequest('/mobile/orders/' + missing.orderNo);
    assert.equal(mobileDetail.status, 200, JSON.stringify(mobileDetail));
    assert.deepEqual(mobileDetail.body.order.paymentRecords.map(row => row.remaining), [null, 2000]);
    assert(!Object.hasOwn(mobileDetail.body.order, 'customerReturnBalance'));
    checks.push({ case: 'restored-history-real-mobile-https', remaining: [null, 2000] });
    await mobileServer.stop(); mobileServer = null;
    await store.closeStoreWorkerConnections();
    const SQL = await require('../vendor/sqljs/node_modules/sql.js')();
    const file = store.getSqliteStorePath();
    const database = new SQL.Database(fs.readFileSync(file));
    try {
      database.run('BEGIN');
      database.run("UPDATE return_order SET return_date='2026-10-03',payload_json=json_set(payload_json,'$.date','2026-10-01') WHERE id=$id", { $id: returns[0].id });
      database.run("UPDATE return_order SET payload_json=json_remove(payload_json,'$.currencyCode','$.commissionCurrencyCode','$.commissionRuleSnapshot') WHERE id=$id", { $id: returns[1].id });
      database.run('COMMIT');
      fs.writeFileSync(file, Buffer.from(database.export()));
    } finally { database.close(); }
    Module._load = originalLoad;
    const release = path.join(root, 'release.json');
    fs.writeFileSync(release, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
      args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env: { ...process.env,
        FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: root, BUSINESS_MANAGER_RELEASE_CONFIG: release,
        BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0' } });
    const page = await application.firstWindow();
    page.setDefaultTimeout(20000);
    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('admin123');
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    await page.evaluate(() => setActive('inventoryMaintain'));
    await page.evaluate(() => openStockDialogWithFullData(1));
    for (let index = 0; index < 2; index += 1) {
      await page.locator('.inventory-entry-toolbar [data-action="add"]').click();
      await page.locator('.inventory-goods-cascader .category-cascader-trigger').nth(index).click();
      await page.locator('.category-cascader-option:visible').getByText('历史商品', { exact: true }).click();
      await page.waitForFunction(position => document.querySelectorAll('#modalBody [data-role="size"]')[position]?.value === '8', index);
    }
    const quantities = page.locator('#modalBody input[data-role="quantity"]');
    await quantities.nth(0).fill('3');
    const businessRows = () => {
      const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
      try { return Object.fromEntries(['inventory_move', 'inventory_move_item', 'goods', 'stock_history', 'audit_log'].map(table => [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()])); }
      finally { db.close(); }
    };
    const beforeInventory = businessRows();
    for (const quantity of ['0', '', '-2', '1.5']) {
      await quantities.nth(1).fill(quantity);
      await page.locator('#inventoryDraftSave').click();
      await page.locator('#appDialogMessage').waitFor({ state: 'visible' });
      assert((await page.locator('#appDialogMessage').innerText()).includes('第 2 行'));
      assert.equal(await quantities.nth(0).inputValue(), '3');
      assert.equal(await quantities.nth(1).inputValue(), quantity);
      assert.deepEqual(businessRows(), beforeInventory);
      if (quantity === '1.5') {
        const screenshot = path.join(root, 'inventory-invalid-row.png');
        await page.screenshot({ path: screenshot, animations: 'disabled' }); screens.push(screenshot);
      }
      await page.locator('#appDialogOk').click();
      await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
    }
    await quantities.nth(1).fill('2');
    await page.locator('.inventory-entry-toolbar [data-action="add"]').click();
    await quantities.nth(2).fill('5');
    await page.locator('#inventoryDraftSave').click();
    await page.locator('#appDialogMessage').waitFor({ state: 'visible' });
    assert((await page.locator('#appDialogMessage').innerText()).includes('第 3 行'));
    assert.deepEqual(businessRows(), beforeInventory);
    await page.locator('#appDialogOk').click();
    await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
    await quantities.nth(2).fill('');
    await page.locator('#inventoryDraftSave').click();
    await page.locator('#inventoryDraftSave').waitFor({ state: 'hidden' });
    const savedInventory = businessRows();
    assert.equal(savedInventory.inventory_move.length, beforeInventory.inventory_move.length + 1);
    assert.deepEqual(savedInventory.inventory_move_item.slice(-2).map(row => row.quantity), [3, 2]);
    assert.deepEqual(savedInventory.goods, beforeInventory.goods);
    checks.push({ case: 'inventory-invalid-quantities-preserved-and-empty-placeholder', invalid: ['0', '', '-2', '1.5'], saved: [3, 2] });
    for (const [order, expected] of [[complete, [4000, 2000]], [missing, [null, 2000]]]) {
      const detail = await page.evaluate(async no => {
        const row = (await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: no })).row;
        openDetailDialog(moduleById('orderManage'), row);
        return { row, history: [...document.querySelectorAll('.payment-record-wrap tbody tr')].map(element => element.lastElementChild.textContent) };
      }, order.orderNo);
      assert.deepEqual(require('../src/shared/mobile-order').normalizedOrderPaymentRecords(detail.row).map(row => row.remaining), expected);
      if (order === missing) assert.equal(detail.history[0], '历史余额待核对');
      else assert(detail.history[0].includes('4,000'));
      assert.equal(detail.row.arrearsAmount, 2000);
      assert.equal(detail.row.otherOrdersArrearsAmount, 2000);
      const shot = path.join(root, order === missing ? 'missing-payment-balance.png' : 'complete-payment-balance.png');
      await page.locator('.payment-record-wrap').screenshot({ path: shot, animations: 'disabled' });
      screens.push(shot);
      const rendered = await page.evaluate(async () => desktopAPI.renderPrintPreview({ title: '历史付款详情', paper: { id: 'a4' },
        html: '<!doctype html><html><meta charset="utf-8"><body>' + document.querySelector('.order-detail-sheet').outerHTML + '</body></html>' }));
      fs.writeFileSync(path.join(root, order === missing ? 'missing-payment-balance.pdf' : 'complete-payment-balance.pdf'), Buffer.from(rendered.pdfBase64, 'base64'));
      await page.evaluate(token => desktopAPI.disposePrintPreview(token), rendered.token);
      const invoiceFile = path.join(root, order === missing ? 'missing-payment-invoice.pdf' : 'complete-payment-invoice.pdf');
      await application.evaluate(({ dialog }, fileName) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: fileName }); }, invoiceFile);
      await page.locator('#detailPrint').click();
      await page.locator('.print-pdf-page-card canvas').first().waitFor({ state: 'visible' });
      await page.locator('#printPreviewSavePdf').click();
      await page.waitForFunction(fileName => document.body.innerText.includes('PDF 已保存：' + fileName), invoiceFile);
      assert.equal(fs.readFileSync(invoiceFile).subarray(0, 5).toString(), '%PDF-');
      await page.locator('#appDialogOk').click();
      await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
      await page.evaluate(() => closePrintPreview());
      await page.evaluate(() => closeModal());
      checks.push({ case: order === missing ? 'missing-remaining' : 'complete-remaining', expected, history: detail.history });
      checks.push({ case: 'production-invoice-pdf', orderNo: order.orderNo, file: invoiceFile });
      if (order === missing) {
        await page.evaluate(async no => {
          const detail = await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: no });
          await openOrderCollectionDialogWithDatabase(detail.row, { source: '待收款' });
        }, order.orderNo);
        const arrearsMetric = page.locator('.collection-metric').filter({ hasText: '往期欠款金额' }).locator('strong');
        await arrearsMetric.waitFor({ state: 'visible' });
        const amount = await arrearsMetric.innerText();
        assert.match(amount, /2,000/);
        const collectionShot = path.join(root, 'collection-other-orders-arrears.png');
        await page.screenshot({ path: collectionShot, animations: 'disabled' }); screens.push(collectionShot);
        checks.push({ case: 'collection-shows-authoritative-other-order-arrears', amount });
        await page.evaluate(() => closeModal());
      }
    }
    const dated = await page.evaluate(async no => {
      const row = (await desktopAPI.queryDatabaseDetail({ module: 'returns', businessNo: no })).row;
      printDocument(moduleById('returnService'), row);
      return { row, html: activePrintPreview.sheetHtml };
    }, returns[0].returnNo);
    assert.equal(dated.row.date, '2026-10-03');
    assert(!dated.html.includes('2026-10-01'));
    assert(dated.html.includes('2026-10-03'));
    await page.locator('.print-pdf-page-card canvas').first().waitFor({ state: 'visible' });
    const printShot = path.join(root, 'authoritative-return-date.png');
    await page.screenshot({ path: printShot, animations: 'disabled' });
    screens.push(printShot);
    const returnPdf = path.join(root, 'authoritative-return-date.pdf');
    await application.evaluate(({ dialog }, fileName) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: fileName }); }, returnPdf);
    await page.locator('#printPreviewSavePdf').click();
    await page.waitForFunction(fileName => document.body.innerText.includes('PDF 已保存：' + fileName), returnPdf);
    assert.equal(fs.readFileSync(returnPdf).subarray(0, 5).toString(), '%PDF-');
    await page.locator('#appDialogOk').click();
    await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
    checks.push({ case: 'production-return-pdf', relationalDate: '2026-10-03', file: returnPdf });
    await page.evaluate(() => closePrintPreview());
    await page.evaluate(async no => {
      const row = (await desktopAPI.queryDatabaseDetail({ module: 'returns', businessNo: no })).row;
      openDetailDialog(moduleById('returnService'), row);
    }, returns[1].returnNo);
    await page.locator('.return-detail-sheet').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.return-detail-sheet')?.innerText.includes('币种待核对'));
    const unknown = await page.evaluate(async no => {
      const row = (await desktopAPI.queryDatabaseDetail({ module: 'returns', businessNo: no })).row;
      const text = document.querySelector('#modalBody').innerText;
      printDocument(moduleById('returnService'), row);
      return { row, text, preview: Boolean(activePrintPreview) };
    }, returns[1].returnNo);
    assert.equal(unknown.row.currencyReviewRequired, true);
    assert(unknown.text.includes('币种待核对'));
    assert(!unknown.text.includes('₦'));
    assert.equal(unknown.preview, false);
    await page.locator('#appDialogMessage').waitFor({ state: 'visible' });
    const unknownShot = path.join(root, 'missing-currency-blocked.png');
    await page.screenshot({ path: unknownShot, animations: 'disabled' }); screens.push(unknownShot);
    await page.locator('#appDialogOk').click();
    await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
    const exportPath = path.join(root, 'missing-currency-export.xls');
    await application.evaluate(({ dialog }, fileName) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: fileName }); }, exportPath);
    await assert.rejects(() => page.evaluate(() => desktopAPI.exportReportWorkbookFromDatabase({ fileName: 'missing-currency', querySheets: [{
      name: '历史退货', query: { kind: 'list', module: 'returnService', filters: {} },
      columns: [{ key: 'returnNo', label: '退货单号' }, { key: 'currencyCode', label: '币种' }, { key: 'deductionAmount', label: '退货金额', type: 'money' }]
    }] })), /币种/);
    assert.equal(fs.existsSync(exportPath), false);
    checks.push({ case: 'unknown-currency-real-export-blocked', noOutputPublished: true });
    checks.push({ case: 'return-date-and-missing-currency', relationalDate: dated.row.date, blocked: !unknown.preview });
    await page.evaluate(() => closeModal());
    await page.evaluate(() => setActive('accountDetails'));
    await page.locator('.account-details-card').first().waitFor({ state: 'visible' });
    for (const [width, height, zoom] of [[960, 540, 1], [1024, 600, 1], [1024, 768, 1], [1280, 720, 1], [1440, 1000, 1], [1560, 960, 1], [1280, 720, 1.25]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(scale => { document.body.style.zoom = String(scale); }, zoom);
      await page.evaluate(async () => { await Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => {}))); });
      const geometry = await page.locator('.account-details-summary').evaluate(element => ({ count: element.children.length, text: element.innerText,
        cards: [...element.children].map(card => ({ width: card.getBoundingClientRect().width, top: card.getBoundingClientRect().top,
          readable: [...card.querySelectorAll('strong')].every(amount => amount.scrollWidth <= amount.clientWidth + 1) })) }));
      assert.equal(geometry.count, 2);
      assert(!geometry.text.includes('预收款'));
      assert(geometry.cards.every(card => card.readable), JSON.stringify({ width, height, zoom, geometry }));
      assert(Math.abs(geometry.cards[0].width - geometry.cards[1].width) <= 1);
      assert(Math.abs(geometry.cards[0].top - geometry.cards[1].top) <= 1);
      const screenshot = path.join(root, `account-cards-${width}-${height}-${zoom}.png`);
      await page.screenshot({ path: screenshot, animations: 'disabled' }); screens.push(screenshot);
      checks.push({ case: 'account-cards-responsive', width, height, zoom, geometry });
    }
    await page.evaluate(() => { document.body.style.zoom = ''; });
    await page.evaluate(() => setActive('cloudBackup'));
    await page.locator('[data-cloud-backup-settings]').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: '立即备份', exact: true }).isEnabled(), false);
    assert(!(await page.locator('body').innerText()).includes('Error invoking remote method'));
    checks.push({ case: 'unconfigured-cloud', disabled: true });
  } catch (error) { failure = error; }
  finally {
    Module._load = originalLoad;
    try { await mobileServer?.stop(); if (application) await closeTestApplication(application); await store?.closeStoreWorkerConnections(); }
    catch (error) { failure ||= error; }
    fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed: !failure, checks, screens, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root, checks, screens }));
  console.log('FIX28_HISTORY_OUTPUT_UI_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
