const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
(async () => {
  const fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN', native });
  const { store } = fixture;
  const state = await store.loadState();
  const admin = state.users.find(user => user.roleId === state.settings.systemAdminRoleId) || state.users[0];
  const actor = { actor: admin.username, actorUsername: admin.username, actorId: admin.id };
  const action = (name, payload) => store.mutateActionInDatabase(name, { ...payload, ...actor });
  const category = await action('desktop-goods-category-save', { name: 'Pricing test' });
  const a = await action('desktop-goods-save', { categoryId: category.id, name: 'A', color: 'NATURE', size: '8', originalPrice: '30000', discount: 1, stock: 100, customerCommissionRate: 0 });
  const b = await action('desktop-goods-save', { categoryId: category.id, name: 'B', color: 'NATURE', size: '10', originalPrice: '20000', discount: 1, stock: 100, customerCommissionRate: 0 });
  await action('desktop-sales-rep-save', { name: 'Pricing rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Pricing customer', salesRep: 'Pricing rep', returnBalance: '0', commissionBalance: '0' });
  const items = [{ goodsId: a.id, quantity: 2 }, { goodsId: b.id, quantity: 2 }];
  const pricing = { lines: [{ goodsId: a.id, kind: 'unit-price', value: '25000' }], order: { kind: 'amount', value: '9000' } };
  const preview = (await store.queryDatabaseDetail({ module: 'orderPricingPreview', customer: 'Pricing customer', items, pricing, ...actor })).row;
  assert.equal(preview.orderAmount, 8100000);
  const payload = { customer: 'Pricing customer', items, pricing, reason: 'Bulk order price', operationId: 'pricing-test-create-0001',
    previewFingerprint: preview.previewFingerprint, expectedDatabaseRevision: preview.databaseRevision, ...actor };
  const created = await store.mutateDesktopOrderCreateInDatabase(payload);
  assert.equal(created.order.orderAmount, 8100000);
  assert.equal(created.order.pricingRevision, 1);
  assert.deepEqual(created.order.items.map(item => item.amount).sort((x, y) => x - y), [3600000, 4500000]);
  assert.equal(fixture.readTable('order_pricing_history').length, 1);
  assert.equal(fixture.readTable('order_payment').length, 0);
  assert.equal(fixture.readTable('finance_transaction').length, 0);
  const stock = fixture.readTable('goods').map(row => [row.id, row.stock]);
  const repeated = await store.mutateDesktopOrderCreateInDatabase(payload);
  assert.equal(repeated.replayed, true);
  const repeatedAfterClockTick = await store.mutateDesktopOrderCreateInDatabase({...payload,date:'2026-10-11 09:05:01',orderNo:'SO-20261011-00099'});
  assert.equal(repeatedAfterClockTick.replayed,true,'a regenerated display date/preview number cannot invalidate a committed receipt');
  assert.equal(repeatedAfterClockTick.orderNo,created.orderNo);
  assert.equal(fixture.readTable('sales_order').length, 1);
  assert.deepEqual(fixture.readTable('goods').map(row => [row.id, row.stock]), stock);
  const next = (await store.queryDatabaseDetail({ module: 'orderPricingPreview', businessNo: created.orderNo, pricing, ...actor })).row;
  const saved = await store.mutateOrderPricingInDatabase({ orderNo: created.orderNo, pricing, reason: 'Reconfirm original basis', operationId: 'pricing-test-save-000001',
    expectedDatabaseRevision: next.databaseRevision, previewFingerprint: next.previewFingerprint, ...actor });
  assert.equal(saved.order.orderAmount, 8100000, 'Repeating a discount must not compound it.');
  assert.deepEqual(fixture.readTable('goods').map(row => [row.id, row.stock]), stock);
  assert.equal(fixture.readTable('order_pricing_history').length, 2);
  const reset = (await store.queryDatabaseDetail({ module: 'orderPricingPreview', businessNo: created.orderNo, pricing: { reset: true }, ...actor })).row;
  const restored = await store.mutateOrderPricingInDatabase({ orderNo: created.orderNo, pricing: { reset: true }, reason: 'Cancel discount', operationId: 'pricing-test-reset-00001',
    expectedDatabaseRevision: reset.databaseRevision, previewFingerprint: reset.previewFingerprint, ...actor });
  assert.equal(restored.order.orderAmount, 10000000);
  const backup = await store.queryBusinessBackupSnapshot();
  assert.equal(backup.schemaVersion, 10); assert.equal(backup.snapshot.version, 4);
  assert.equal(backup.snapshot.modules.business.tables.order_pricing_history.length, 3);
  await store.mutateOrderPaymentInDatabase({ orderNo: created.orderNo, parts: { cashAmount: '0' }, collection: true, method: '现金', ...actor });
  await assert.rejects(() => store.queryDatabaseDetail({ module: 'orderPricingPreview', businessNo: created.orderNo, pricing, ...actor }), { code: 'ORDER_PRICING_FINANCIAL_LOCKED' });
  assert.equal(fixture.readTable('order_pricing_history').length, 3, 'Payment synchronization preserves price history.');
  console.log('ORDER_PRICING_STORE_PASS ' + (native ? 'native' : 'sqljs') + ' ' + fixture.root);
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
