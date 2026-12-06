const assert = require('node:assert/strict'), path = require('node:path');
const native = require('../src/store/backup-native');
const validation = require('../src/store/backup-validation-store');
const { validateV2FundsTables } = require('../src/store/money-v2-integrity');
const { verifyEmbeddedPayments } = require('../src/store/money-migration');
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'NGN' });
  const action = (name, payload) => f.store.mutateActionInDatabase(name, { ...payload, actor: 'admin', actorId: 1 });
  const finance = (name, payload) => f.store.mutateFinanceInDatabase(name, { ...payload, actorId: 1, actorUsername: 'admin' });
  const category = await action('desktop-goods-category-save', { name: 'Streamed validation' });
  await action('desktop-sales-rep-save', { name: 'Stream rep', baseSalary: '0', commissionRate: 0 });
  await action('desktop-customer-save', { name: 'Stream customer', salesRep: 'Stream rep', returnBalance: '0', commissionBalance: '0' });
  const customer = f.readTable('customer').find(row => row.name === 'Stream customer');
  const goods = await action('desktop-goods-save', { categoryId: category.id, size: '8', color: 'NATURE', originalPrice: '100', stock: 20 });
  const order = (await f.store.mutateDesktopOrderCreateInDatabase({ actor: 'admin', customer: customer.name, items: [{ goodsId: goods.id, quantity: 2 }] })).order;
  await finance('desktop-finance-account-save', { name: 'Stream bank', accountType: 'bank', bankName: 'Fixture', accountNumber: '0001', currency: 'NGN', openingBalance: '0', openingDate: '2026-01-01' });
  const accountId = f.readTable('finance_account')[0].id;
  await finance('desktop-finance-link-toggle', { enabled: 1 });
  const generation = await f.store.queryLedgerGeneration(); let sequence = 0;
  const funds = async (suffix, payload) => f.store.mutateCustomerFundsInDatabase('desktop-customer-funds-' + suffix, {
    ...payload, customerId: customer.id, actorId: 1, ledgerGeneration: generation,
    expectedLedgerRevision: await f.store.queryDashboardRevision(), requestId: 'stream-validation-' + (++sequence)
  });
  await funds('receive', { accountId, amount: '250', voucher: 'isolated', orderAllocations: [{ orderNo: order.orderNo, amount: '200' }] });
  const refund = await funds('refund-draft', { amount: '50', reason: 'isolated refund', sourceKind: 'prepayment' });
  await funds('refund-reserve', { refundId: refund.refundId });
  await funds('refund-pay', { refundId: refund.refundId, accountId });
  const file = path.join(f.root, 'validation-source.sqlite'); await native.copyDatabaseConsistent(f.file, file);
  const db = native.openNativeDatabase(file);
  const names = native.sqlRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map(row => row.name);
  const arrays = () => Object.fromEntries(names.map(name => [name, native.sqlRows(db, 'SELECT * FROM ' + native.quoted(name) + ' ORDER BY ' + native.tableOrder(db, name))]));
  const outcome = tables => {
    try { validateV2FundsTables(tables); const issues = []; verifyEmbeddedPayments(tables, issues); return { ok: true, issues }; }
    catch (error) { return { ok: false, code: error.code, message: error.message }; }
  };
  function compare(expectedValid) {
    const expected = outcome(arrays()), disk = validation.createValidationTables(db, { workDirectory: f.root });
    try { assert.deepEqual(outcome(disk.tables), expected); assert.equal(expected.ok, expectedValid); }
    finally { disk.close(); }
  }
  try {
    compare(true);
    for (const mutation of [
      'UPDATE customer_fund_source SET available_minor=100',
      "UPDATE sales_order_item SET money_currency_code='USD'",
      'UPDATE customer_refund SET amount_minor=amount_minor+100'
    ]) {
      db.run('SAVEPOINT invalid_fixture'); db.run(mutation); compare(false); db.run('ROLLBACK TO invalid_fixture; RELEASE invalid_fixture');
    }
    db.run('SAVEPOINT payment_fixture');
    db.run("UPDATE sales_order SET payload_json=json_set(payload_json,'$.paymentRecords',json('[]'))");
    const expected = [], disk = validation.createValidationTables(db, { workDirectory: f.root });
    try { verifyEmbeddedPayments(arrays(), expected); const actual = []; verifyEmbeddedPayments(disk.tables, actual); assert.deepEqual(actual, expected); assert(actual.length > 0); }
    finally { disk.close(); }
    db.run('ROLLBACK TO payment_fixture; RELEASE payment_fixture');
    // Force the old-schema fallback, so validation cannot perform one full
    // order_payment scan for every order when its FK access path is missing.
    for (const row of native.sqlRows(db, 'PRAGMA index_list(order_payment)')) if (row.origin === 'c') db.run('DROP INDEX ' + native.quoted(row.name));
    compare(true);
  } finally { db.close(); }
  console.log('BACKUP_NATIVE_VALIDATION_TEST_PASS');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
