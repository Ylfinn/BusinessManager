'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createMoneyV2RuntimeFixture } = require('./fixtures/money-v2-runtime.cjs');

async function main() {
  const fixture = await createMoneyV2RuntimeFixture({ currency: 'USD' });
  const { store, readTable } = fixture;
  const admin = { actor: 'admin', actorUsername: 'admin', actorId: 1 };
  const action = (name, payload, actor = admin) => store.mutateActionInDatabase('desktop-' + name, { ...payload, ...actor });
  const checks = [];
  const verify = async (label, run) => {
    try { await run(); checks.push({ label, passed: true }); }
    catch (error) { checks.push({ label, passed: false, error: error.message }); }
  };
  try {
    for (const name of ['Owner A', 'Owner B']) await action('sales-rep-save', { name, baseSalary: '0', commissionRate: 0 });
    const source = await action('customer-save', { name: 'Source buyer', salesRep: 'Owner A' });
    const target = await action('customer-save', { name: 'Merged buyer', salesRep: 'Owner A' });
    const category = await action('goods-category-save', { name: 'Scope regression' });
    const goods = await action('goods-save', { categoryId: category.id, name: 'Scope goods', size: '8', color: 'NATURE', originalPrice: '10.00', stock: 50 });
    const { order } = await store.mutateDesktopOrderCreateInDatabase({ ...admin, customer: source.name, items: [{ goodsId: goods.id, quantity: 5 }] });
    await store.mutateOrderPaymentInDatabase({ ...admin, orderNo: order.orderNo, cashAmount: '50.00', collection: true });
    const items = [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, size: '8', color: 'NATURE', quantity: 1 }];
    const original = (await action('return-save', { customer: source.name, salesRep: 'Owner A', sourceOrderNo: order.orderNo, items })).row;
    await store.mutateCustomerCommissionInDatabase('desktop-commission-customer-merge', { ...admin, sourceCustomerId: source.id, targetCustomerId: target.id, reason: 'Same verified business customer' });
    await action('customer-save', { id: target.id, name: target.name, salesRep: 'Owner B' });
    const role = await action('role-save', { code: 'fix28_scope', name: 'Fix28 scope', permissions: ['returnService', 'orderManage', 'orderMoney'], scope: '指定销售代表', dataScopeSalesReps: ['Owner A'] });
    const user = await action('user-save', { username: 'fix28_scope', nickname: 'Scope user', password: randomUUID(), roleId: role.id, status: '启用' });
    const restricted = { actor: user.username, actorUsername: user.username, actorId: user.id };
    const filters = { __scopeSalesReps: ['Owner A'] };
    const tables = ['sales_order', 'return_order', 'return_order_item', 'customer_return_account', 'customer_commission_account', 'customer_commission_ledger', 'goods', 'stock_history', 'business_no_counter', 'audit_log', 'dashboard_revision'];
    const snapshot = () => Object.fromEntries(tables.map(table => [table, readTable(table)]));
    const deny = async run => {
      const before = snapshot();
      let failure;
      try { await run(); } catch (error) { failure = error; }
      assert.equal(failure?.code, 'DATA_SCOPE_FORBIDDEN');
      assert.deepEqual(snapshot(), before);
    };
    await verify('A01 scoped preview rejects merged target', () => deny(() => store.queryDatabaseList({ module: 'commissionReturnPreview', businessNo: order.orderNo, filters, items })));
    await verify('A02 detail hides current return balance', async () => {
      const { row } = await store.queryDatabaseDetail({ module: 'orders', businessNo: order.orderNo, filters, includeReturns: true });
      assert.equal(row.customerReturnBalance, null);
      assert.equal(row.returnBalanceAccess, 'forbidden');
      assert.equal(row.customerReturnReservedBalance, null);
      assert.equal(row.otherOrdersArrearsStatus, 'forbidden');
      assert.equal(row.otherOrdersArrearsAmount, null);
      assert.equal(row.arrearsAmount, 0);
    });
    await verify('A02 detail hides current commission balance', async () => {
      const { row } = await store.queryDatabaseDetail({ module: 'orders', businessNo: order.orderNo, filters });
      assert.equal(row.customerCommissionBalance, null);
      assert.equal(row.commissionBalanceAccess, 'forbidden');
    });
    await verify('A01 final save rejects merged target atomically', () => deny(() => action('return-save', { customer: source.name, salesRep: 'Owner A', sourceOrderNo: order.orderNo, items }, restricted)));
    await verify('A01 final delete rejects merged target atomically', () => deny(() => action('return-delete', { id: original.id, returnNo: original.returnNo }, restricted)));
    await verify('A02 payment mutation cannot return unauthorized balances', () => deny(() => store.mutateOrderPaymentInDatabase({ ...restricted, orderNo: order.orderNo, cashAmount: '0', collection: true })));
    await verify('A02 authorized administrator retains current balances', async () => {
      const { row } = await store.queryDatabaseDetail({ module: 'orders', businessNo: order.orderNo });
      assert.equal(typeof row.customerReturnBalance, 'number');
      assert.equal(typeof row.customerCommissionBalance, 'number');
    });
    console.log(JSON.stringify({ checks }, null, 2));
    assert(checks.every(check => check.passed), 'Account scope regression failed');
  } finally {
    await store.closeStoreWorkerConnections();
    const root = path.resolve(fixture.root);
    assert.equal(fs.realpathSync(root), root);
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert(path.basename(root).startsWith('business-manager-money-v2-runtime-'));
    fs.rmSync(root, { recursive: true });
  }
  console.log('FIX28_ACCOUNT_SCOPE_PASS');
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
