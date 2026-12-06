'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { captureSource } = require('./release-source-snapshot');
const { withTimeout } = require('./test-paths');
const ui = require('./fixtures/scale-electron-ui.cjs');
const repository = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-edit-ui-'));
const file = path.join(root, 'business-manager.sqlite');
const reportArgument = process.argv.find(value => value.startsWith('--report='));
const reportPath = reportArgument ? path.resolve(reportArgument.slice(9)) : path.join(root, 'order-edit-ui-result.json');
if (fs.existsSync(reportPath)) throw new Error('Use a new report file; preserve earlier failures.');
const report = { kind: 'real-main-order-edit-snapshot', root, startedAt: new Date().toISOString(), checks: [],
  sourceBefore: captureSource(repository), pageErrors: [] };
const tables = ['sales_order', 'sales_order_item', 'order_payment', 'order_payment_tender', 'order_payment_item_allocation',
  'customer', 'goods', 'stock_history', 'customer_commission_ledger', 'customer_commission_account', 'customer_return_account',
  'finance_account', 'finance_transaction', 'finance_transaction_allocation', 'business_no_counter',
  'order_pricing_operation', 'order_pricing_history', 'audit_log', 'dashboard_revision', 'sqlite_sequence'];
let pool, application, page, bodyError;
function save() { fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n'); }
function snapshot() {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Object.fromEntries(tables.map(table => [table, JSON.parse(JSON.stringify(db.prepare('SELECT * FROM ' + table).all()))])); }
  finally { db.close(); }
}
async function check(name, run) {
  await run(); report.checks.push({ name, passed: true }); save();
}
async function mutate(action, payload, baseRevision) {
  return page.evaluate(async ({ action, payload, baseRevision }) => {
    const current = await window.desktopAPI.getAppState();
    return window.desktopAPI.mutateDatabase({ action, payload, meta: { baseRevision: baseRevision ?? current.__revision } });
  }, { action, payload, baseRevision });
}
function orderRequest(order) {
  return { id: order.id, orderNo: order.orderNo, customer: order.customer, salesRep: order.salesRep, items: structuredClone(order.items) };
}
function assertNotePreserved(before, after, order, remark) {
  for (const table of tables.filter(name => !['sales_order', 'audit_log', 'dashboard_revision', 'sqlite_sequence'].includes(name))) {
    assert.deepEqual(after[table], before[table], table + ' must remain unchanged');
  }
  for (const row of before.sales_order) {
    const actual = after.sales_order.find(value => value.id === row.id);
    assert.deepEqual(actual, row.id === order.id
      ? { ...row, payload_json: JSON.stringify({ ...JSON.parse(row.payload_json), remark }) } : row);
  }
  assert.equal(after.audit_log.length, before.audit_log.length + 1);
  assert.equal(after.audit_log.at(-1).action, '订单备注编辑');
  assert.equal(after.audit_log.at(-1).actor, 'snapshot-admin');
}
async function rendererNote(order, remark) {
  await page.evaluate(async () => load({ full: false }));
  await ui.navigate(page, 'orderManage');
  // Financial history has no edit button. Exercise the real shared editor with
  // its trusted query-detail record, then use the actual save/confirm controls.
  await page.evaluate(async id => {
    const detail = await window.desktopAPI.queryDatabaseDetail({ module: 'orders', rowId: id });
    await openOrderEditor(moduleById('orderMoney'), detail.row);
  }, order.id);
  await page.locator('.order-modal').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('input[data-role="price"]')?.value === '10000');
  assert.equal(await page.locator('input[data-role="price"]').isDisabled(), true);
  assert.equal(await page.locator('input[data-role="quantity"]').inputValue(), '2');
  await page.locator('textarea[data-key="remark"]').fill(remark);
  await page.screenshot({ path: path.join(root, order.collectionProcessed && order.paidAmount === 0 ? 'zero-collection-note.png' : 'paid-note.png') });
  await page.locator('#modalSave').click();
  await ui.waitForDialogReady(page, '确认修改订单');
  await page.locator('#appDialogOk').click();
  await page.locator('.order-modal').waitFor({ state: 'hidden' });
  return page.evaluate(() => window.__snapshotOrderSavePayloads.at(-1));
}

(async () => {
  try {
    Object.assign(process.env, { BUSINESS_MANAGER_NEW_LEDGER_V2: '1', BUSINESS_MANAGER_USER_DATA: root,
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES: '0', BUSINESS_MANAGER_V2_RUNTIME_TEST: '0',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE: '0' });
    const preparation = require('./fixtures/scale-native-ledger.cjs');
    pool = preparation.newPool(root); await pool.start();
    const { call, action, commission, actor } = preparation.calls(pool);
    const runtime = await call('queryRuntimeState'), hashPassword = require('../src/shared/mobile-order').hashPassword;
    await call('setupInitialAdminSecurityInDatabase', [{
      user: { ...runtime.users[0], username: 'snapshot-admin', password: hashPassword('SnapshotFixture123!'), mustChangePassword: false },
      settings: { ...runtime.settings, initialAdminSetupRequired: false }, securityQuestion: 'Isolated order-edit fixture?',
      securityAnswerHash: hashPassword('fixture-answer'), recoveryCodeHash: hashPassword('fixture-recovery'),
      audit: { actor: 'snapshot-admin', action: 'initial-admin-setup', entityType: 'users', entityId: 1, summary: 'Isolated order-edit test' }
    }]);
    await action('desktop-onboarding-start', { mode: 'new' });
    for (const [code, value] of [['currency_code', 'NGN'], ['company_name', 'Order Snapshot Test Company']]) {
      await action('desktop-system-record-save', { ...runtime.configs.find(row => row.code === code), entity: 'configs', value });
    }
    const preset = await commission('desktop-commission-preset-apply', { mode: 'disabled' });
    await commission('desktop-commission-setup-confirm', { versionId: preset.versionId, confirmed: true });
    const draft = await commission('desktop-commission-setup-revise');
    await commission('desktop-commission-rule-save', { versionId: draft.versionId, name: 'Snapshot product rates',
      currencyCode: 'NGN', type: 'product_rate', basis: 'actual_payment', fulfillmentType: 'monthly' });
    await commission('desktop-commission-setup-confirm', { versionId: draft.versionId, confirmed: true });
    await action('desktop-onboarding-progress', { stepId: 'company', status: 'completed' });
    await action('desktop-onboarding-complete', { teachingSkipped: true });
    const category = await action('desktop-goods-category-save', { name: 'Snapshot category' });
    await action('desktop-sales-rep-save', { name: 'Snapshot representative', baseSalary: '0', commissionRate: 0.003 });
    await action('desktop-customer-save', { name: 'Snapshot buyer', salesRep: 'Snapshot representative' });
    const cheap = await action('desktop-goods-save', { categoryId: category.id, size: '20', color: 'NATURE', originalPrice: '10000', stock: 50, customerCommissionRate: 0.02 });
    const expensive = await action('desktop-goods-save', { categoryId: category.id, size: '22', color: 'NATURE', originalPrice: '100000', stock: 50, customerCommissionRate: 0.07 });
    await call('mutateFinanceInDatabase', ['desktop-finance-account-save', { ...actor, name: 'Snapshot cash',
      accountType: 'cash', currency: 'NGN', openingBalance: '0', openingDate: '2026-01-01' }]);
    await call('mutateFinanceInDatabase', ['desktop-finance-link-toggle', { ...actor, enabled: 1 }]);
    await pool.close(); pool = null;
    const accountId = snapshot().finance_account[0].id;

    const appRoot = path.join(root, 'app'); fs.mkdirSync(appRoot);
    const pkg = require('../package.json');
    fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, main: 'bootstrap.cjs' }));
    for (const name of ['src', 'vendor', 'database', 'build']) fs.symlinkSync(path.join(repository, name), path.join(appRoot, name), 'junction');
    fs.writeFileSync(path.join(appRoot, 'bootstrap.cjs'), 'require(' + JSON.stringify(path.join(repository, 'src/main.js')) + ');\n');
    const release = path.join(root, 'release.json');
    fs.writeFileSync(release, JSON.stringify({ cloud: { required: false, apiBaseUrl: '', dashboardEnabled: false }, updates: { enabled: false } }));
    const env = { ...process.env, BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1', BUSINESS_MANAGER_RELEASE_CONFIG: release,
      APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local') };
    delete env.ELECTRON_RUN_AS_NODE;
    save();
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: repository,
      args: ['--disable-gpu', '--user-data-dir=' + path.join(root, 'chrome'), appRoot], env, timeout: 30000 });
    page = await application.firstWindow(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await page.locator('#loginUsername').fill('snapshot-admin'); await page.locator('#loginPassword').fill('SnapshotFixture123!');
    await page.locator('#loginForm button[type="submit"]').click(); await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const original = mutateDesktopOrderSave;
      window.__snapshotOrderSavePayloads = [];
      mutateDesktopOrderSave = payload => { window.__snapshotOrderSavePayloads.push(structuredClone(payload)); return original(payload); };
    });
    const create = async () => (await mutate('desktop-order-create', { customer: 'Snapshot buyer', salesRep: 'Snapshot representative',
      items: [{ goodsId: cheap.id, quantity: 2 }] })).result.order;
    const first = await create();
    for (const field of ['lineId', 'line_id', 'sourceOrderLineId']) await check('real authenticated IPC rejects product substitution with ' + field, async () => {
      const request = orderRequest(first), item = request.items[0], before = snapshot();
      delete item.lineId; item[field] = first.items[0].lineId; item.goodsId = expensive.id; item.size = '22';
      await assert.rejects(mutate('desktop-order-save', request), /原单行编号不一致/);
      assert.deepEqual(snapshot(), before);
    });
    await check('real IPC permits an unpaid product replacement without the old source line', async () => {
      const before = snapshot(), replaced = (await mutate('desktop-order-save', { ...orderRequest(first),
        items: [{ goodsId: expensive.id, quantity: 1 }] })).result.order;
      assert.equal(replaced.items[0].unitPrice, 10000000); assert.equal(replaced.items[0].customerCommissionRate, 0.07);
      const after = snapshot();
      assert.equal(after.goods.find(row => row.id === cheap.id).stock, before.goods.find(row => row.id === cheap.id).stock + 2);
      assert.equal(after.goods.find(row => row.id === expensive.id).stock, before.goods.find(row => row.id === expensive.id).stock - 1);
    });
    const unpaid = await create(), collected = [];
    for (const cashAmount of [1000000, 0]) {
      const order = await create();
      await mutate('order-payment', { orderNo: order.orderNo, cashAmount, collection: true,
        paymentTenders: cashAmount === 0 ? [] : [{ method: '现金', amount: cashAmount, financeAccountId: accountId }] });
      const detail = await page.evaluate(id => window.desktopAPI.queryDatabaseDetail({ module: 'orders', rowId: id }), order.id);
      collected.push(detail.row);
    }
    await mutate('desktop-goods-save', { id: cheap.id, categoryId: category.id, size: '20', color: 'NATURE', originalPrice: '20000',
      stock: snapshot().goods.find(row => row.id === cheap.id).stock, customerCommissionRate: 0.09 });
    await check('real IPC preserves the original price and commission rule on an unpaid quantity edit', async () => {
      const request = orderRequest(unpaid); request.items[0].quantity = 3;
      const saved = (await mutate('desktop-order-save', request)).result.order;
      assert.equal(saved.items[0].unitPrice, 1000000); assert.equal(saved.items[0].customerCommissionRate, 0.02);
      assert.deepEqual(saved.items[0].commissionSnapshot, unpaid.items[0].commissionSnapshot);
      assert.equal(saved.items[0].lineId, unpaid.items[0].lineId);
    });
    for (const order of collected) {
      const label = order.paidAmount > 0 ? 'positive collection' : 'zero collection';
      await check('actual order editor saves a note after ' + label + ' and a catalog rate change', async () => {
        const before = snapshot(), remark = 'Delivery note after ' + label;
        const payload = await rendererNote(order, remark);
        assert.equal(payload.items[0].customerCommissionRate, 0.02);
        assert.equal(payload.items[0].sourceOrderLineId, order.items[0].lineId);
        assertNotePreserved(before, snapshot(), order, remark);
      });
      await check('real IPC accepts a note with the rate omitted after ' + label, async () => {
        const before = snapshot(), request = orderRequest(order);
        delete request.items[0].customerCommissionRate; request.remark = 'Compatible note after ' + label;
        await mutate('desktop-order-save', request);
        assertNotePreserved(before, snapshot(), order, request.remark);
      });
      for (const [field, value] of [['customerCommissionRate', 0], ['quantity', 3], ['unitPrice', 2000000]]) {
        await check('real IPC keeps the ' + field + ' lock after ' + label, async () => {
          const before = snapshot(), request = orderRequest(order); request.items[0][field] = value;
          await assert.rejects(mutate('desktop-order-save', request), /不能修改/);
          assert.deepEqual(snapshot(), before);
        });
      }
    }
    await check('real IPC rejects a stale revision before changing the note or audit', async () => {
      const order = collected[0], request = orderRequest(order);
      const current = await page.evaluate(() => window.desktopAPI.getAppState());
      request.remark = 'Revision control note'; await mutate('desktop-order-save', request);
      const before = snapshot(); request.remark = 'Stale note must not commit';
      await assert.rejects(mutate('desktop-order-save', request, current.__revision), /版本|更新|变化|刷新/);
      assert.deepEqual(snapshot(), before);
    });
    const final = snapshot();
    assert.equal(final.order_payment.length, 2); assert.equal(final.order_payment.every(row => row.recorded_action === 1), true);
    assert.equal(final.finance_transaction.length, 1);
    assert.equal(final.customer_commission_ledger.reduce((sum, row) => sum + row.earned_amount, 0), 20000);
    assert.equal(final.sales_order.find(row => row.id === collected[1].id).financial_effective, 1);
    assert.deepEqual(report.pageErrors, []); report.assertionsCompleted = true;
  } catch (error) {
    bodyError = error; report.error = { message: error.message, stack: error.stack };
    if (page) {
      report.visibleFailure = await page.locator('body').innerText().catch(() => '');
      await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
    }
  } finally {
    try { if (pool) await withTimeout(pool.close(), 30000); }
    catch (error) { report.preparationCloseError = error.stack; }
    try { if (application) { await withTimeout(application.close(), 30000); report.closed = true; } }
    catch (error) { report.closeError = error.stack; application?.process()?.kill(); }
    report.sourceAfter = captureSource(repository); report.sourceStable = report.sourceBefore.sha256 === report.sourceAfter.sha256;
    report.completedAt = new Date().toISOString();
    report.passed = report.assertionsCompleted === true && !bodyError && report.closed === true && !report.closeError
      && !report.preparationCloseError && report.sourceStable;
    save();
    console.log(JSON.stringify({ reportPath, root, passed: report.passed, checks: report.checks.length, error: report.error?.message, closeError: report.closeError }));
    if (!report.passed) process.exitCode = 1;
    else console.log('ORDER_EDIT_SNAPSHOT_UI_PASS');
  }
})();
