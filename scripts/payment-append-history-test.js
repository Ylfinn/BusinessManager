'use strict';
const assert = require('node:assert/strict');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native: process.argv.includes('--native') });
  const native = require('../src/store/backup-native'), actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
  const action = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, ...actor });
  const category = await action('desktop-goods-category-save', { name: 'Append History' });
  await action('desktop-sales-rep-save', { name: 'Append Rep', commissionRate: 0.07, baseSalary: '0' });
  await action('desktop-customer-save', { name: 'Append Buyer', salesRep: 'Append Rep' });
  const goods = await action('desktop-goods-save', { name: 'Append Item', categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '100', stock: 100 });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Append Buyer', items: [{ goodsId: goods.id, quantity: 2 }], ...actor })).order;
  const collect = () => f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '10', collection: true, ...actor });
  await collect(); await collect();
  const db = native.openNativeDatabase(f.file);
  const old = {};
  try {
    for (const table of ['order_payment','order_payment_tender','order_payment_item_allocation']) {
      old[table] = native.sqlRows(db, 'SELECT * FROM ' + table + ' ORDER BY id');
      const maximum = Math.max(...old[table].map(row => row.id));
      assert(maximum > 0);
      for (const event of ['UPDATE','DELETE']) db.run(`CREATE TRIGGER append_guard_${table}_${event} BEFORE ${event} ON ${table}
        WHEN OLD.id<=${maximum} BEGIN SELECT RAISE(ABORT,'old-payment-history-was-rewritten'); END`);
    }
  } finally { db.close(); }
  const result = await collect();
  assert.equal(result.order.paymentRecords.length, 3); assert.equal(result.order.paidAmount, 3000);
  const verify = native.openNativeDatabase(f.file, { readonly: true });
  try {
    for (const [table, rows] of Object.entries(old)) {
      const maximum = Math.max(...rows.map(row => row.id));
      assert.deepEqual(native.sqlRows(verify, 'SELECT * FROM ' + table + ' WHERE id<=$id ORDER BY id', { $id: maximum }), rows, 'Existing ' + table + ' rows must remain byte-for-byte stable');
    }
    assert.equal(native.scalar(verify, 'SELECT COUNT(*) FROM order_payment WHERE order_id=$id', { $id: order.id }), 3);
    assert.equal(native.scalar(verify, 'SELECT SUM(cash_amount) FROM order_payment WHERE order_id=$id', { $id: order.id }), 3000);
    assert.deepEqual(native.sqlRows(verify, 'PRAGMA foreign_key_check'), []);
  } finally { verify.close(); }
  console.log('PAYMENT_APPEND_HISTORY_PASS', f.root);
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
