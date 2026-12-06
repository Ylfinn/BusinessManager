'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
(async () => {
  const files = ['src/store.js', 'src/store/return-funds.js', 'src/store/money-sql.js', 'src/shared/mobile-order.js', 'scripts/scale200k-linked-return-rate-test.js'];
  const hashes = () => Object.fromEntries(files.map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', name))).digest('hex')]));
  const before = hashes(), f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN' });
  const act = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const category = await act('desktop-goods-category-save', { name: 'Tiny linked return' });
  await act('desktop-sales-rep-save', { name: 'Tiny linked rep', commissionRate: 0.0000001, baseSalary: '0' });
  await act('desktop-customer-save', { name: 'Tiny linked buyer', salesRep: 'Tiny linked rep' });
  const goods = await act('desktop-goods-save', { categoryId: category.id, name: 'Tiny rate item', size: '8', color: 'NATURE', originalPrice: '1000', stock: 20 });
  await f.store.mutateFinanceInDatabase('desktop-finance-account-save', { name: 'Tiny rate bank', accountType: 'cash', currency: 'NGN', openingBalance: '0', openingDate: '2026-01-01', actorId: 1 });
  await f.store.mutateFinanceInDatabase('desktop-finance-link-toggle', { enabled: 1, actorId: 1 });
  const accountId = f.readTable('finance_account')[0].id;
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Tiny linked buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', actorId: 1 })).order;
  await f.store.mutateOrderPaymentInDatabase({ orderNo: order.orderNo, cashAmount: '1000', collection: true,
    paymentTenders: [{ method: '现金', amount: '1000', financeAccountId: accountId }], actor: 'admin', actorId: 1 });
  const payment = f.readTable('order_payment').find(row => row.order_no === order.orderNo);
  assert.equal(payment.sales_commission_rate, 0.0000001);
  const paymentJson = JSON.stringify(payment);
  let result, error;
  const tables = ['return_order', 'customer_fund_source', 'customer_fund_movement', 'finance_transaction', 'stock_history', 'business_no_counter'];
  const state = () => JSON.stringify(tables.map(table => f.readTable(table)));
  const prior = state();
  try { result = await act('desktop-return-save', { sourceOrderNo: order.orderNo, customer: 'Tiny linked buyer',
    items: [{ goodsId: goods.id, sourceOrderLineId: order.items[0].lineId, quantity: 1, unitPrice: '1000', size: '8', color: 'NATURE' }] }); }
  catch (failure) { error = { code: failure.code, message: failure.message, stack: failure.stack }; }
  const row = result ? f.readTable('return_order').find(entry => entry.return_no === result.returnNo) : null;
  const invalidRates = [];
  if (!error) {
    assert.equal(row.deduction_amount, 100000);
    assert.deepEqual(JSON.parse(row.payload_json).fundsSettlement.salesCommissionRaw,
      { encoding: 'exact-ratio', numerator: '1', denominator: '100' });
    assert.equal(JSON.stringify(f.readTable('order_payment').find(entry => entry.id === payment.id)), paymentJson);
    const badOrder = (await f.store.mutateDesktopOrderCreateInDatabase({ customer: 'Tiny linked buyer', items: [{ goodsId: goods.id, quantity: 1 }], actor: 'admin', actorId: 1 })).order;
    await f.store.mutateOrderPaymentInDatabase({ orderNo: badOrder.orderNo, cashAmount: '1000', collection: true,
      paymentTenders: [{ method: '现金', amount: '1000', financeAccountId: accountId }], actor: 'admin', actorId: 1 });
    for (const invalidRate of [-0.1, 1.1, 'invalid-rate']) {
      const raw = new (require('node:sqlite').DatabaseSync)(f.file);
      try { raw.prepare('UPDATE order_payment SET sales_commission_rate=? WHERE order_no=?').run(invalidRate, badOrder.orderNo); }
      finally { raw.close(); }
      const beforeInvalid = state();
      let failure;
      try { await act('desktop-return-save', { sourceOrderNo: badOrder.orderNo, customer: 'Tiny linked buyer',
        items: [{ goodsId: goods.id, sourceOrderLineId: badOrder.items[0].lineId, quantity: 1, unitPrice: '1000', size: '8', color: 'NATURE' }] }); }
      catch (caught) { failure = { code: caught.code, message: caught.message }; }
      invalidRates.push({ invalidRate, rejected: Boolean(failure), rolledBack: beforeInvalid === state(), error: failure });
    }
  }
  const after = hashes(), dir = require('./test-evidence-path').validationPath('reviews');
  fs.mkdirSync(dir, { recursive: true });
  const output = path.join(dir, 'linked-return-rate-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
  fs.writeFileSync(output, JSON.stringify({ kind: 'author-regression-after-independent-finding', createdAt: new Date().toISOString(), fixture: f.root, sourceHashesBefore: before,
    sourceHashesAfter: after, changedDuringRun: files.filter(name => before[name] !== after[name]),
    passed: !error && invalidRates.every(entry => entry.rejected && entry.rolledBack), acceptedRate: payment.sales_commission_rate,
    error, invalidRates, failedAttemptRolledBack: error ? prior === state() : null,
    returned: row ? { amount: row.deduction_amount, snapshot: JSON.parse(row.payload_json).fundsSettlement } : null }, null, 2) + '\n');
  console.log(JSON.stringify({ output, passed: !error, error }, null, 2));
  assert(!error, 'An accepted tiny sales commission rate must remain valid for a linked return');
  assert(invalidRates.every(entry => entry.rejected && entry.rolledBack), 'Invalid saved rate domains must remain blocked and roll back the return');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
