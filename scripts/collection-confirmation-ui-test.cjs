'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const executablePath = require('../vendor/test-runner/node_modules/electron');
const { closeTestApplication, removeDir } = require('./test-paths');
const project = path.resolve(__dirname, '..');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-collection-confirm-ui-'));
const report = { kind: 'actual-electron-payment-confirmation-layout', browser: 'Browser plugin not available; repository Electron/Playwright', checks: [], errors: [], passed: false };
let fixture, app, page;
async function geometry() {
  return page.evaluate(() => {
    const dialog = document.querySelector('.payment-confirm-dialog');
    const button = document.querySelector('#appDialogOk');
    const box = dialog.getBoundingClientRect(), action = button.getBoundingClientRect();
    const title = document.querySelector('#appDialogTitle').getBoundingClientRect();
    const message = document.querySelector('#appDialogMessage');
    const hit = document.elementFromPoint(action.left + action.width / 2, action.top + action.height / 2);
    return { dialog: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, button: { top: action.top, bottom: action.bottom },
      title: {top:title.top,bottom:title.bottom}, body:{height:message.clientHeight,total:message.scrollHeight,overflow:getComputedStyle(message).overflowY},
      hit: hit === button || button.contains(hit), viewport: { width: innerWidth, height: innerHeight } };
  });
}
async function openConfirmation(flow, orderNo, cash) {
  await page.evaluate(async ({orderNo,flow}) => {
    const detail = await desktopAPI.queryDatabaseDetail({ module: 'orders', businessNo: orderNo, includeReturns: true });
    if(flow==='collection') await openOrderCollectionDialogWithDatabase(detail.row, { source: '待收款' });
    else await openDebtRepaymentPanelWithDatabase([detail.row]);
  }, {orderNo,flow});
  if (cash !== undefined) await page.locator(flow==='collection'?'#modalBody input[data-key="amount"]':'#modalBody [data-role="debt-amount"]').fill(cash);
  await page.locator(flow==='collection'?'#confirmCollection':'[data-role=debt-submit]').click();
  await page.locator('#appDialogBackdrop:not(.hidden) .payment-confirm-dialog').waitFor();
  await page.waitForFunction(() => !document.querySelector('#appDialogOk').disabled);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
function readBooks() {
  return Object.fromEntries(['sales_order','order_payment','order_payment_tender','finance_transaction'].map(table=>[table,fixture.readTable(table)]));
}
function onlyNewRow(previous, current, table) {
  const ids=new Set(previous[table].map(row=>row.id));
  assert.deepEqual(current[table].filter(row=>ids.has(row.id)),previous[table],`${table}: historical rows must not change`);
  const added=current[table].filter(row=>!ids.has(row.id));
  assert.equal(added.length,1,`${table}: one confirmation must add exactly one row`);
  return added[0];
}
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', completeOnboarding: true });
  const store = fixture.store;
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  await action('desktop-sales-rep-save', { name: 'Layout rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Layout customer', salesRep: 'Layout rep', returnBalance: '0', commissionBalance: '0' });
  const category = await action('desktop-goods-category-save', { name: 'Layout category' });
  const goods = await action('desktop-goods-save', { categoryId: category.id, name: 'Layout item', size: '12', color: 'NATURE', originalPrice: '10000', stock: 6 });
  const order = (await store.mutateDesktopOrderCreateInDatabase({ customer: 'Layout customer', items: [{ goodsId: goods.id, quantity: 5 }], actor: 'admin' })).order;
  await store.mutateFinanceInDatabase('desktop-finance-account-save', { name: 'Layout cash', currency: 'NGN', accountType: 'cash', openingBalance: '0', openingDate: '2026-01-01', actorId: 1 });
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle', { enabled: 1, actorId: 1 });
  const accountId=fixture.readTable('finance_account')[0].id;
  const repayment=(await store.mutateDesktopOrderCreateInDatabase({customer:'Layout customer',items:[{goodsId:goods.id,quantity:1}],actor:'admin'})).order;
  await store.mutateOrderPaymentInDatabase({orderNo:repayment.orderNo,cashAmount:'1000',collection:true,actor:'admin',actorId:1,
    paymentTenders:[{method:'现金',amount:'1000',financeAccountId:accountId}]});
  const before = ['sales_order', 'order_payment', 'finance_transaction'].map(table => fixture.readTable(table));
  const config = path.join(fixture.root, 'release-ui.json');
  fs.writeFileSync(config, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
  const env = { ...process.env, FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: fixture.root, BUSINESS_MANAGER_USER_DATA: fixture.root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '1', BUSINESS_MANAGER_V2_RUNTIME_TEST: '1', BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '1',
    BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: config };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ executablePath, cwd: project, args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env });
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.errors.push(error.message));
  await page.waitForLoadState('domcontentloaded');
  assert.match(page.url(), /src\/renderer\/index\.html/);
  report.identity = { url: page.url(), title: await page.title() };
  await page.locator('#loginUsername').fill('admin'); await page.locator('#loginPassword').fill('admin123');
  await page.locator('#loginForm button[type=submit]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
  for (const flow of ['collection','repayment']) for (const viewport of [{ width: 1560, height: 960 }, { width: 1440, height: 1000 }, { width: 1440, height: 720 }, { width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 1024, height: 600 }, { width: 960, height: 540 }, {width:1024,height:600,zoom:1.25}]) {
    await app.evaluate(({BrowserWindow},zoom)=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().includes('/renderer/index.html')).webContents.setZoomFactor(zoom),viewport.zoom || 1);
    await page.setViewportSize(viewport);
    await openConfirmation(flow,flow==='collection'?order.orderNo:repayment.orderNo);
    const current = await geometry();
    current.flow=flow;current.zoom=viewport.zoom || 1;
    current.passed = current.dialog.top >= 0 && current.dialog.bottom <= current.viewport.height + 1 && current.dialog.left >= 0
      && current.dialog.right <= current.viewport.width + 1 && current.button.top >= 0 && current.button.bottom <= current.viewport.height + 1
      && current.title.top>=0 && current.title.bottom<=current.viewport.height && current.hit
      && (current.body.total<=current.body.height+1 || ['auto','scroll'].includes(current.body.overflow));
    report.checks.push(current);
    await page.screenshot({ path: path.join(output, `${flow}-${viewport.width}x${viewport.height}-${current.zoom}.png`) });
    if (current.passed) await page.locator('#appDialogOk').click({ trial: true });
    await page.locator('#appDialogCancel').click(); await page.locator('#appDialogBackdrop').waitFor({ state: 'hidden' });
    await page.evaluate(() => closeModal()); await page.locator('#modalBackdrop').waitFor({ state: 'hidden' });
  }
  assert.deepEqual(['sales_order', 'order_payment', 'finance_transaction'].map(table => fixture.readTable(table)), before, 'cancelling every confirmation must preserve order and cash history');
  assert(report.checks.every(check => check.passed), 'The payment confirmation and its action must fit the actual viewport: ' + JSON.stringify(report.checks.filter(check => !check.passed)));
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().includes('/renderer/index.html')).webContents.setZoomFactor(1));
  await page.setViewportSize({width:960,height:540});
  report.commits=[];
  for(const [flow,target,major,paidBefore,remaining] of [['collection',order,12300,0,3770000],['repayment',repayment,2400,100000,660000]]) {
    const previous=readBooks(), minor=major*100;
    assert.equal(previous.sales_order.find(row=>row.id===target.id).paid_amount,paidBefore);
    await openConfirmation(flow,target.orderNo,String(major));
    const layout=await geometry();
    assert.deepEqual(layout.viewport,{width:960,height:540});
    assert(layout.hit && layout.button.top>=0 && layout.button.bottom<=540);
    await page.locator('#appDialogOk').click();
    await page.locator('#modalBackdrop').waitFor({state:'hidden'});
    if(flow==='collection') {
      await page.locator('#appDialogTitle',{hasText:'打印订单'}).waitFor();
      await page.locator('#appDialogCancel').click();
    }
    await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});
    const current=readBooks(), saved=current.sales_order.find(row=>row.id===target.id);
    assert.deepEqual([saved.order_no,saved.financial_effective,saved.paid_amount,saved.arrears_amount],[target.orderNo,1,paidBefore+minor,remaining]);
    assert.deepEqual(current.sales_order.filter(row=>row.id!==target.id),previous.sales_order.filter(row=>row.id!==target.id));
    const payment=onlyNewRow(previous,current,'order_payment'), tender=onlyNewRow(previous,current,'order_payment_tender'), entry=onlyNewRow(previous,current,'finance_transaction');
    assert.deepEqual([payment.order_id,payment.recorded_action,payment.amount,payment.cash_amount,payment.remaining,payment.money_currency_code],[target.id,1,minor,minor,remaining,'NGN']);
    assert.deepEqual([tender.payment_id,tender.order_id,tender.amount,tender.currency,tender.finance_account_id,tender.finance_transaction_id],[payment.id,target.id,minor,'NGN',accountId,entry.id]);
    assert.deepEqual([entry.source_type,entry.transaction_type,entry.account_id,entry.amount,entry.currency],['order_payment','income',accountId,minor,'NGN']);
    report.commits.push({flow,viewport:layout.viewport,orderNo:target.orderNo,minor,remaining,paymentId:payment.id,transactionId:entry.id});
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
})().catch(error => { report.error = error.stack; process.exitCode = 1; }).finally(async () => {
  try { if (app) await closeTestApplication(app); } catch (error) { report.closeError = error.stack; report.passed = false; process.exitCode = 1; }
  try { if (fixture && !report.closeError) removeDir(fixture.root); } catch (error) { report.cleanupError = error.stack; report.passed = false; process.exitCode = 1; }
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, viewports: report.checks.map(check => ({ viewport: check.viewport, passed: check.passed })), error: report.error, evidence: output }));
  if (report.passed) console.log('COLLECTION_CONFIRMATION_UI_PASS');
});
