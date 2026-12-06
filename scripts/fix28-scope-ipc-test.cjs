'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('../vendor/test-runner/node_modules/playwright');
const { closeTestApplication } = require('./test-paths');
const project = path.resolve(__dirname, '..');
const actor = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
const operatorPassword = 'Scope-verification-123';
let fixture, application, failure;
const checks = [];
const tables = ['sales_order', 'sales_order_item', 'order_payment', 'return_order', 'return_order_item', 'customer', 'goods', 'stock_history',
  'customer_return_account', 'customer_commission_account', 'customer_commission_ledger', 'business_no_counter', 'audit_log', 'dashboard_revision'];

async function main() {
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true });
    const { store } = fixture;
    const action = (name, payload) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
    for (const name of ['Rep A', 'Rep B']) await action('sales-rep-save', { name, baseSalary: '0', commissionRate: 0 });
    const source = await action('customer-save', { name: 'Source account', salesRep: 'Rep A' });
    const middle = await action('customer-save', { name: 'Middle account', salesRep: 'Rep A' });
    const target = await action('customer-save', { name: 'Target account', salesRep: 'Rep A' });
    const category = await action('goods-category-save', { name: 'Scope IPC' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Scope item', size: '8', color: 'NATURE', originalPrice: '10', stock: 50 });
    const createOrder = async customer => (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: customer.name, items: [{ goodsId: goods.id, quantity: 5 }] })).order;
    const original = await createOrder(source);
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: original.orderNo, cashAmount: '50', collection: true });
    const items = [{ goodsId: goods.id, sourceOrderLineId: original.items[0].lineId, size: '8', color: 'NATURE', quantity: 1 }];
    const returned = (await action('return-save', { customer: source.name, sourceOrderNo: original.orderNo, items })).row;
    await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge', { ...actor, sourceCustomerId: source.id, targetCustomerId: middle.id, reason: 'Confirmed account identity' });
    await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge', { ...actor, sourceCustomerId: middle.id, targetCustomerId: target.id, reason: 'Confirmed account identity' });
    await action('customer-save', { id: target.id, name: target.name, salesRep: 'Rep B' });
    for (const [username, representatives] of [['scope_a', ['Rep A']], ['scope_both', ['Rep A', 'Rep B']]]) {
      const role = await action('role-save', { name: username, code: username, scope: '指定销售代表', dataScopeSalesReps: representatives,
        permissions: ['returnService', 'orderManage', 'orderMoney', 'customerManage', 'reportStats'] });
      await action('user-save', { username, nickname: username, password: operatorPassword, roleId: role.id, status: '启用' });
    }
    const historicalCustomer = await action('customer-save', { name: 'Historical account', salesRep: 'Rep A' });
    const historicalOrder = await createOrder(historicalCustomer);
    const historyItems = [{ goodsId: goods.id, sourceOrderLineId: historicalOrder.items[0].lineId, size: '8', color: 'NATURE', quantity: 1 }];
    const hiddenReturn = (await action('return-save', { customer: historicalCustomer.name, sourceOrderNo: historicalOrder.orderNo, items: historyItems })).row;
    const pendingCustomer = await action('customer-save', { name: 'Pending account', salesRep: 'Rep A' });
    const pendingOrder = await createOrder(pendingCustomer);
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: pendingOrder.orderNo, cashAmount: '0', collection: true });
    const pendingReturn = (await action('return-save', { customer: pendingCustomer.name, sourceOrderNo: pendingOrder.orderNo,
      items: [{ goodsId: goods.id, sourceOrderLineId: pendingOrder.items[0].lineId, size: '8', color: 'NATURE', quantity: 1 }] })).row;
    const crossOrder = await createOrder(pendingCustomer);
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: crossOrder.orderNo, cashAmount: '0', collection: true });
    const crossReturn = (await action('return-save', { customer: pendingCustomer.name, sourceOrderNo: crossOrder.orderNo,
      items: [{ goodsId: goods.id, sourceOrderLineId: crossOrder.items[0].lineId, size: '8', color: 'NATURE', quantity: 1 }] })).row;
    await store.closeStoreWorkerConnections();
    const database = new fixture.SQL.Database(fs.readFileSync(fixture.file));
    try {
      database.run("UPDATE return_order SET sales_rep='Rep B',sales_rep_key='rep b',payload_json=json_set(payload_json,'$.salesRep','Rep B') WHERE id=$id", { $id: hiddenReturn.id });
      database.run("UPDATE return_order SET payload_json=json_set(payload_json,'$.associationPending',json('true'),'$.items[0].associationStatus','pending-confirmation') WHERE id=$id", { $id: pendingReturn.id });
      database.run("UPDATE return_order SET payload_json=json_set(payload_json,'$.associationPending',json('true'),'$.items[0].associationStatus','pending-confirmation') WHERE id=$id", { $id: crossReturn.id });
      database.run("UPDATE sales_order SET sales_rep='Rep B',sales_rep_key='rep b',payload_json=json_set(payload_json,'$.salesRep','Rep B') WHERE id=$id", { $id: crossOrder.id });
      fs.writeFileSync(fixture.file, Buffer.from(database.export()));
    } finally { database.close(); }
    const release = path.join(fixture.root, 'ipc-release.json');
    fs.writeFileSync(release, JSON.stringify({ cloud: { required: false, apiBaseUrl: '' }, updates: { enabled: false } }));
    const environment = { ...process.env, FRONTEND_AUDIT_SNAPSHOT: project, FRONTEND_AUDIT_RUN_ROOT: fixture.root,
      BUSINESS_MANAGER_USER_DATA: fixture.root, BUSINESS_MANAGER_RELEASE_CONFIG: release, BUSINESS_MANAGER_V2_RUNTIME_TEST: '1',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE: '0', BUSINESS_MANAGER_DISABLE_AI_AUTOMATION: '1' };
    delete environment.ELECTRON_RUN_AS_NODE;
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
      args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs')], env: environment });
    let page = await application.firstWindow();
    page.setDefaultTimeout(20000);
    await page.locator('#loginUsername').fill('scope_a');
    await page.locator('#loginPassword').fill(operatorPassword);
    await page.locator('#loginForm button[type=submit]').click();
    await page.locator('#loginOverlay').waitFor({ state: 'detached' });
    const sql = query => {
      const db = new (require('node:sqlite').DatabaseSync)(fixture.file, { readOnly: true });
      try { return db.prepare(query).all().map(row => ({ ...row })); } finally { db.close(); }
    };
    const books = () => Object.fromEntries(tables.map(table => [table, sql('SELECT * FROM ' + table + ' ORDER BY rowid')]));
    const query = options => page.evaluate(request => desktopAPI.queryDatabaseDetail(request), options);
    const mutate = (action, payload) => page.evaluate(async request => desktopAPI.mutateDatabase({ ...request, meta: { baseRevision: (await desktopAPI.getSession()).revision } }), { action, payload });
    const before = books();
    for (const module of ['orders', 'orderManage', 'orderMoney']) {
      const { row } = await query({ module, businessNo: original.orderNo });
      assert.equal(row.returnBalanceAccess, 'forbidden');
      assert.equal(row.commissionBalanceAccess, 'forbidden');
      assert.equal(row.customerReturnBalance, null);
      assert.equal(row.customerCommissionBalance, null);
      assert.equal(row.arrearsAmount, 0);
    }
    for (const [name, payload] of [
      ['desktop-return-save', { customer: source.name, salesRep: 'Rep A', sourceOrderNo: original.orderNo, items }],
      ['desktop-return-delete', { id: returned.id, returnNo: returned.returnNo }],
      ['order-payment', { orderNo: original.orderNo, cashAmount: '0', collection: true }],
      ['desktop-return-association-confirm', { confirmations: [{ returnId: returned.id, returnNo: returned.returnNo, items: [] }] }]
    ]) await assert.rejects(() => mutate(name, payload), /范围|DATA_SCOPE/);
    assert.deepEqual(books(), before);
    checks.push({ case: 'multi-hop-account-scope-real-login-ipc', rejectedActions: 4, unchangedTables: tables.length });
    await assert.rejects(() => mutate('desktop-return-association-confirm', { confirmations: [{ returnId: crossReturn.id, returnNo: crossReturn.returnNo,
      items: [{ itemIndex: 0, sourceOrderLineId: crossOrder.items[0].lineId }] }] }), /范围|DATA_SCOPE/);
    assert.deepEqual(books(), before);
    checks.push({ case: 'pending-historical-association-cross-sales-denied', unchangedTables: tables.length });
    const quantity = await page.evaluate(request => desktopAPI.queryDatabaseStats(request), { module: 'returnSourceQuantitySummary',
      filters: { exactSourceOrderNo: historicalOrder.orderNo } });
    assert.equal(quantity.rows.reduce((total, row) => total + row.quantity, 0), 1);
    const preview = await page.evaluate(request => desktopAPI.queryDatabaseList(request), { module: 'commissionReturnPreview',
      sourceOrderNo: historicalOrder.orderNo, items: [{ ...historyItems[0], quantity: 4 }] });
    assert.equal(preview.grossReturnAmount, 4000);
    await assert.rejects(() => page.evaluate(request => desktopAPI.queryDatabaseList(request), { module: 'commissionReturnPreview',
      sourceOrderNo: historicalOrder.orderNo, items: [{ ...historyItems[0], quantity: 5 }] }), /退货数量/);
    checks.push({ case: 'source-quantity-includes-hidden-return', quantity: 1, remaining: 4 });
    await mutate('desktop-return-association-confirm', { confirmations: [{ returnId: pendingReturn.id, returnNo: pendingReturn.returnNo,
      items: [{ itemIndex: 0, sourceOrderLineId: pendingOrder.items[0].lineId }] }] });
    assert.equal(JSON.parse(sql('SELECT payload_json FROM return_order WHERE id=' + pendingReturn.id)[0].payload_json).associationPending, false);
    checks.push({ case: 'same-scope-historical-association-through-normal-ipc', confirmed: true });
    await page.evaluate(() => desktopAPI.logout());
    await page.evaluate(password => desktopAPI.login({ username: 'scope_both', password }), operatorPassword);
    await mutate('desktop-return-save', { customer: source.name, salesRep: 'Rep A', sourceOrderNo: original.orderNo, items });
    checks.push({ case: 'both-scope-positive-control', saved: true });
    await closeTestApplication(application); application = null;
    const pending = new (require('node:sqlite').DatabaseSync)(fixture.file);
    try { pending.prepare("UPDATE return_order SET payload_json=json_set(payload_json,'$.associationPending',json('true'),'$.items[0].associationStatus','pending-confirmation') WHERE id=?").run(pendingReturn.id); }
    finally { pending.close(); }
    application = await _electron.launch({ executablePath: require('../vendor/test-runner/node_modules/electron'), cwd: project,
      args: ['--disable-gpu', path.join(__dirname, 'fix23-electron-entry.cjs'), '--maintenance', 'fix28-association'], env: environment });
    page = await application.firstWindow();
    await page.waitForFunction(() => Boolean(window.maintenanceAPI));
    await assert.rejects(() => page.evaluate(password => maintenanceAPI.login({ username: 'scope_a', password }), operatorPassword), /管理员|权限/);
    const maintenance = await page.evaluate(password => maintenanceAPI.login({ username: 'admin', password }), ['admin', 123].join(''));
    assert.equal(maintenance.ok, true, maintenance.startupError);
    await page.evaluate(request => maintenanceAPI.confirm(request), { kind: 'return-lines', confirmed: true,
      confirmationProof: maintenance.confirmationProof, returnId: pendingReturn.id, returnNo: pendingReturn.returnNo,
      items: [{ itemIndex: 0, sourceOrderLineId: pendingOrder.items[0].lineId }] });
    checks.push({ case: 'maintenance-admin-control', ordinaryRoleDenied: true, confirmed: true });
  } catch (error) { failure = error; }
  finally {
    try { if (application) await closeTestApplication(application); await fixture?.store.closeStoreWorkerConnections(); }
    catch (error) { failure ||= error; }
    if (fixture) fs.writeFileSync(path.join(fixture.root, 'scope-ipc-result.json'), JSON.stringify({ passed: !failure, checks, error: failure?.stack }, null, 2));
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ root: fixture.root, checks }));
  console.log('FIX28_SCOPE_IPC_PASS');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
