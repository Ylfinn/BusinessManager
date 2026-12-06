'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(child.status ?? 1);
}
const sourceArgument = process.argv.find(value => value.startsWith('--source='));
const sourcePath = sourceArgument ? path.resolve(sourceArgument.slice(9)) : path.join(__dirname, '../src/shared/mobile-order.js');
const sourceBytes = fs.readFileSync(sourcePath);
const runtimePath = path.join(__dirname, '../src/shared/mobile-order.js');
const subject = new Module(runtimePath, module);
subject.filename = runtimePath;
subject.paths = Module._nodeModulePaths(path.dirname(runtimePath));
subject._compile(sourceBytes.toString('utf8'), runtimePath);
const api = subject.exports;
const report = { name: 'order-edit-snapshot', engine: native ? 'native' : 'sqljs', sourcePath,
  sourceSha256: crypto.createHash('sha256').update(sourceBytes).digest('hex'), checks: [] };
async function check(name, run) {
  try { await run(); report.checks.push({ name, passed: true }); }
  catch (error) { report.checks.push({ name, passed: false, error: { code: error.code, message: error.message, stack: error.stack } }); }
}
function sharedOrder(items = [{ goodsId: 9101, quantity: 2 }]) {
  const data = structuredClone(require('../src/shared/seed-data'));
  data.orders = []; data.returns = []; data.auditLog = []; data.stockHistory = [];
  data.goods = [
    { ...data.goods[0], id: 9101, size: '20', originalPrice: 10000, price: 10000, discount: 1, stock: 20, customerCommissionRate: 0.02 },
    { ...data.goods[1], id: 9102, size: '22', originalPrice: 100000, price: 100000, discount: 1, stock: 20, customerCommissionRate: 0.07 }
  ];
  api.applyMobileDefaults(data);
  const created = api.applyDesktopOrderCreateMutation(data, { customer: data.customers[0].name, salesRep: data.salesReps[0].name,
    items, actor: 'snapshot-test' });
  const order = data.orders.find(row => row.orderNo === created.orderNo);
  return { data, order, request: { id: order.id, orderNo: order.orderNo, customer: order.customer, salesRep: order.salesRep,
    actor: 'snapshot-test', items: structuredClone(order.items) } };
}
async function sharedChecks() {
  for (const idField of ['lineId', 'line_id', 'sourceOrderLineId']) await check('shared rejects product substitution with ' + idField, () => {
    const { data, order, request } = sharedOrder();
    const item = request.items[0]; delete item.lineId;
    Object.assign(item, { [idField]: order.items[0].lineId, goodsId: 9102, size: '22' });
    assert.throws(() => api.applyDesktopOrderSaveMutation(data, request), error => error.code === 'ORDER_LINE_IDENTITY_CONFLICT' && error.status === 409);
    assert.equal(data.goods[0].stock, 18); assert.equal(data.goods[1].stock, 20);
    assert.equal(data.orders[0].items[0].goodsId, 9101);
  });
  await check('shared preserves same-product historical price and commission after catalog changes', () => {
    const { data, order, request } = sharedOrder();
    data.goods[0].price = 50000; data.goods[0].originalPrice = 50000; data.goods[0].customerCommissionRate = 0.09;
    request.items[0].quantity = 3;
    api.applyDesktopOrderSaveMutation(data, request);
    assert.equal(data.orders[0].items[0].lineId, order.items[0].lineId);
    assert.equal(data.orders[0].items[0].unitPrice, 10000);
    assert.equal(data.orders[0].items[0].customerCommissionRate, 0.02);
    assert.equal(data.goods[0].stock, 17);
  });
  await check('shared product replacement without a source line uses current product price and commission', () => {
    const { data, request } = sharedOrder();
    request.items = [{ goodsId: 9102, size: '22', color: data.goods[1].color, quantity: 1 }];
    api.applyDesktopOrderSaveMutation(data, request);
    assert.equal(data.orders[0].items[0].unitPrice, 100000);
    assert.equal(data.orders[0].items[0].customerCommissionRate, 0.07);
    assert.equal(data.goods[0].stock, 20); assert.equal(data.goods[1].stock, 19);
  });
  for (const cashAmount of [10000, 0]) {
    await check('shared note edit with omitted commission after collection ' + cashAmount, () => {
      const { data, order, request } = sharedOrder();
      api.applyOrderPaymentMutation(data, { orderNo: order.orderNo, cashAmount, collection: true, actor: 'snapshot-test' });
      assert.equal(api.orderHasFinancialActivity(order), true);
      data.goods[0].customerCommissionRate = 0.09;
      const before = structuredClone(order), stock = data.goods.map(row => row.stock);
      delete request.items[0].customerCommissionRate; request.remark = 'Corrected delivery note';
      api.applyDesktopOrderSaveMutation(data, request);
      assert.deepEqual(data.orders[0], { ...before, remark: request.remark });
      assert.deepEqual(data.goods.map(row => row.stock), stock);
      assert.equal(data.auditLog[0].action, '订单备注编辑');
    });
    await check('shared source-line alias keeps independent rates when note payload order changes after collection ' + cashAmount, () => {
      const { data, order, request } = sharedOrder([{ goodsId: 9101, quantity: 2 }, { goodsId: 9102, quantity: 1 }]);
      api.applyOrderPaymentMutation(data, { orderNo: order.orderNo, cashAmount, collection: true, actor: 'snapshot-test' });
      const before = structuredClone(order);
      request.items.reverse();
      for (const item of request.items) {
        item.sourceOrderLineId = item.lineId; delete item.lineId; delete item.customerCommissionRate;
      }
      data.goods.forEach(goods => { goods.customerCommissionRate = 0.09; goods.price *= 2; });
      request.remark = 'Reordered note payload';
      api.applyDesktopOrderSaveMutation(data, request);
      assert.deepEqual(data.orders[0], { ...before, remark: request.remark });
    });
    await check('shared legacy note payload without line identity uses a unique trusted snapshot after collection ' + cashAmount, () => {
      const { data, order, request } = sharedOrder();
      api.applyOrderPaymentMutation(data, { orderNo: order.orderNo, cashAmount, collection: true, actor: 'snapshot-test' });
      const before = structuredClone(order);
      delete request.items[0].lineId; delete request.items[0].customerCommissionRate;
      request.remark = 'Compatible note payload';
      api.applyDesktopOrderSaveMutation(data, request);
      assert.deepEqual(data.orders[0], { ...before, remark: request.remark });
    });
    for (const [field, value] of [['customerCommissionRate', 0], ['customerCommissionRate', null], ['customerCommissionRate', ''],
      ['customerCommissionRate', 0.09], ['quantity', 3], ['unitPrice', 50000], ['goodsId', 9102]]) {
      await check('shared financial lock rejects explicit ' + field + '=' + JSON.stringify(value) + ' after collection ' + cashAmount, () => {
        const { data, order, request } = sharedOrder();
        api.applyOrderPaymentMutation(data, { orderNo: order.orderNo, cashAmount, collection: true, actor: 'snapshot-test' });
        request.items[0][field] = value;
        const before = structuredClone(data.orders[0]), auditCount = data.auditLog.length;
        assert.throws(() => api.applyDesktopOrderSaveMutation(data, request), error => error.status === 409);
        assert.deepEqual(data.orders[0], before); assert.equal(data.auditLog.length, auditCount);
      });
    }
  }
}
async function databaseChecks() {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native });
  report.directory = fixture.root;
  const { store } = fixture, actor = { actor: 'admin', actorId: 1 };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const draft = await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise', actor);
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save', { ...actor, versionId: draft.versionId,
    name: 'Snapshot product rates', currencyCode: 'NGN', type: 'product_rate', basis: 'actual_payment', fulfillmentType: 'monthly' });
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm', { ...actor, versionId: draft.versionId, confirmed: true });
  const category = await action('desktop-goods-category-save', { name: 'Snapshot regression' });
  await action('desktop-sales-rep-save', { name: 'Snapshot representative', baseSalary: '0', commissionRate: 0.003 });
  await action('desktop-customer-save', { name: 'Snapshot buyer', salesRep: 'Snapshot representative', returnBalance: '0', commissionBalance: '0' });
  const cheap = await action('desktop-goods-save', { categoryId: category.id, size: '20', color: 'NATURE', originalPrice: '10000', stock: 50, customerCommissionRate: 0.02 });
  const expensive = await action('desktop-goods-save', { categoryId: category.id, size: '22', color: 'NATURE', originalPrice: '100000', stock: 50, customerCommissionRate: 0.07 });
  await store.mutateFinanceInDatabase('desktop-finance-account-save', { ...actor, name: 'Snapshot cash', accountType: 'cash',
    currency: 'NGN', openingBalance: '0', openingDate: '2026-01-01' });
  const accountId = fixture.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle', { ...actor, enabled: 1 });
  const money = require('../src/shared/money');
  const tables = ['sales_order', 'sales_order_item', 'order_payment', 'order_payment_item_allocation', 'order_payment_tender',
    'customer_commission_ledger', 'goods', 'customer', 'audit_log', 'stock_history', 'business_no_counter', 'dashboard_revision',
    'order_pricing_operation', 'order_pricing_history', 'sqlite_sequence', 'finance_account', 'finance_transaction',
    'finance_transaction_allocation', 'customer_commission_account', 'customer_return_account'];
  const read = () => Object.fromEntries(tables.map(table => [table, fixture.readTable(table)]));
  const create = async () => (await store.mutateDesktopOrderCreateInDatabase({ ...actor, customer: 'Snapshot buyer',
    salesRep: 'Snapshot representative', items: [{ goodsId: cheap.id, quantity: 2 }] })).order;
  const requestFor = order => ({ ...actor, id: order.id, orderNo: order.orderNo, customer: order.customer, salesRep: order.salesRep,
    items: order.items.map(item => ({ lineId: item.lineId, goodsId: item.goodsId, size: item.size, color: item.color,
      unitPrice: money.minorToDecimal(item.unitPrice, 'NGN'), quantity: item.quantity, amount: money.minorToDecimal(item.amount, 'NGN') })) });
  for (const idField of ['lineId', 'line_id', 'sourceOrderLineId']) await check('SQLite rejects ' + idField + ' substitution and rolls back every business table', async () => {
    const order = await create(), request = requestFor(order), before = read();
    delete request.items[0].lineId; request.items[0][idField] = order.items[0].lineId;
    request.items[0].goodsId = expensive.id; request.items[0].size = '22';
    await assert.rejects(store.mutateDesktopOrderSaveInDatabase(request), { code: 'ORDER_LINE_IDENTITY_CONFLICT', status: 409 });
    assert.deepEqual(read(), before);
  });
  for (const cashAmount of ['10000', '0']) await check('SQLite note edit preserves financial snapshots after collection ' + cashAmount, async () => {
    const order = await create();
    await store.mutateOrderPaymentInDatabase({ ...actor, orderNo: order.orderNo, cashAmount, collection: true,
      paymentTenders: cashAmount === '0' ? [] : [{ method: '现金', amount: cashAmount, financeAccountId: accountId }] });
    const before = read(), previous = (await store.loadState()).orders.find(row => row.id === order.id);
    assert.equal(api.orderHasFinancialActivity(previous), true);
    assert.equal(before.order_payment.find(row => row.order_id === order.id).recorded_action, 1);
    assert.equal(before.customer_commission_ledger.filter(row => row.order_id === order.id).reduce((sum, row) => sum + row.earned_amount, 0),
      cashAmount === '0' ? 0 : 20000);
    assert.equal(before.finance_transaction.filter(row => row.source_id === previous.paymentRecords[0].financeSourceId).length, cashAmount === '0' ? 0 : 1);
    const request = requestFor(previous); request.remark = 'Note after collection ' + cashAmount;
    const saved = await store.mutateDesktopOrderSaveInDatabase(request);
    assert.equal(saved.order.remark, request.remark);
    assert.deepEqual(saved.order.items, previous.items);
    assert.deepEqual(saved.order.paymentRecords, previous.paymentRecords);
    const after = read();
    for (const table of tables.filter(name => !['sales_order', 'audit_log', 'dashboard_revision', 'sqlite_sequence'].includes(name))) {
      assert.deepEqual(after[table], before[table], table + ' must not change during a note edit');
    }
    assert.equal(after.audit_log.length, before.audit_log.length + 1);
    assert.equal(after.audit_log.at(-1).action, '订单备注编辑');
    assert.deepEqual((await store.loadState()).orders.find(row => row.id === order.id), saved.order);
    for (const [field, value] of [['customerCommissionRate', 0], ['quantity', 3], ['unitPrice', '2000']]) {
      const changed = structuredClone(request); changed.items[0][field] = value;
      const stateBefore = read();
      await assert.rejects(store.mutateDesktopOrderSaveInDatabase(changed), error => error.status === 409);
      assert.deepEqual(read(), stateBefore);
    }
    const stateBeforeRollback = read();
    let sessionChecks = 0;
    await assert.rejects(store.mutateDesktopOrderSaveInDatabase({ ...request, remark: 'Must roll back' }, {
      assertSession() { if (++sessionChecks === 2) throw Object.assign(new Error('Session changed before commit'), { code: 'NOTE_SESSION_CHANGED' }); }
    }), { code: 'NOTE_SESSION_CHANGED' });
    assert.equal(sessionChecks, 2);
    assert.deepEqual(read(), stateBeforeRollback, 'note and audit must roll back together after the final session guard');
  });
}
(async () => {
  await sharedChecks();
  if (!process.argv.includes('--shared-only') && !sourceArgument) await databaseChecks();
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex'), report.sourceSha256);
  report.passed = report.checks.every(row => row.passed);
  const reportArgument = process.argv.find(value => value.startsWith('--report='));
  if (reportArgument) fs.writeFileSync(path.resolve(reportArgument.slice(9)), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report));
  if (!report.passed) process.exitCode = 1;
  else console.log('ORDER_EDIT_SNAPSHOT_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
