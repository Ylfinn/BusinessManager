'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const crypto = require('node:crypto');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
const helper = require('./store-source-fixture.cjs');
const snapshot = helper.captureStability(['src/store.js', 'src/store/customer-commission.js', 'src/shared/mobile-order.js'], [__filename, 'fixtures/money-v2-runtime.cjs']);
const record = { name: 'customer-delete-commission', engine: process.argv.includes('--native') ? 'better-sqlite3' : 'node:sqlite', checks: [],
  qualification: 'Isolated real disk SQLite actions and independent relational reads; no GUI, scale or release acceptance.' };
let f, api;
const actor = { actor: 'admin', actorId: 1, actorUsername: 'admin' };
function check(name, fn) { try { fn(); record.checks.push({ name, passed: true }); } catch (error) { record.checks.push({ name, passed: false, message: error.message }); } }
const tableNames = ['customer', 'customer_commission_account', 'customer_commission_ledger', 'customer_commission_adjustment',
  'customer_commission_period', 'customer_commission_payable', 'customer_commission_payable_item', 'customer_return_account', 'audit_log', 'business_no_counter', 'dashboard_revision'];
async function read(sql, params = {}) { const connection = await api.openSqliteDatabase(false); try { return api.sqlRows(connection.db, sql, params); } finally { connection.db.close(); } }
async function book() { const result = {}; for (const table of tableNames) result[table] = crypto.createHash('sha256').update(JSON.stringify(await read('SELECT * FROM ' + table + ' ORDER BY rowid'))).digest('hex'); return result; }
async function blocked(customer, label) {
  const preflight = await f.store.queryCustomerDeleteBlockReason({ id: customer.id });
  check(label + ': preflight rejects', () => assert(preflight.reason, 'Expected a commission dependency'));
  const before = await book(); let rejected = false;
  try { await f.store.mutateActionInDatabase('desktop-customer-delete', { id: customer.id, ...actor }); }
  catch (error) { rejected = true; record.checks.push({ name: label + ': dependency error', passed: /佣金|依赖|业务/.test(error.message), message: error.message }); }
  check(label + ': final action rejects', () => assert(rejected, 'The final transaction deleted this customer'));
  const after = await book();
  check(label + ': eleven relational tables unchanged', () => assert.deepEqual(after, before));
}
(async () => {
  let bodyError;
  try {
    f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', completeOnboarding: true }); record.directory = f.root;
    process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0';
    process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = process.argv.includes('--native') ? '0' : '1';
    api = helper.compileStore('openSqliteDatabase,sqlRows,syncSalesRepsAndCustomersIncremental', f.root).api;
    await f.store.mutateActionInDatabase('desktop-sales-rep-save', { name: 'Deletion Rep', baseSalary: '0', commissionRate: 0, ...actor });
    const make = name => f.store.mutateActionInDatabase('desktop-customer-save', { name, salesRep: 'Deletion Rep', ...actor });
    const periodDate = new Date(); periodDate.setUTCDate(1); periodDate.setUTCMonth(periodDate.getUTCMonth() - 1);
    const period = periodDate.toISOString().slice(0, 7);
    const adjustment = (customer, currencyCode, amount) => f.store.mutateCustomerCommissionInDatabase('desktop-commission-adjustment-save', {
      customerId: customer.id, currencyCode, amount, period, reason: 'Isolated deletion dependency', ...actor });
    const debt = await make('Deletion Debt'); await adjustment(debt, 'USD', '-100.00');
    const debtRows = await read('SELECT * FROM customer_commission_account WHERE customer_id=$id', { $id: debt.id });
    check('Debt fixture amount is independently verified', () => { assert.equal(debtRows.length, 1); assert.equal(debtRows[0].available_balance, 0); assert.equal(debtRows[0].recovery_balance, 10000); });
    await blocked(debt, 'Current-currency recovery');
    const foreign = await make('Deletion Foreign Debt'); await adjustment(foreign, 'NGN', '-100');
    await blocked(foreign, 'Other-currency recovery');
    const pending = await make('Deletion Unsettled'); await adjustment(pending, 'USD', '1.00');
    const pendingRows = await read('SELECT deferred_amount FROM customer_commission_ledger WHERE customer_id=$id', { $id: pending.id });
    check('Pending entitlement is independently verified', () => assert.equal(pendingRows[0].deferred_amount, 100));
    await blocked(pending, 'Ungenerated payable');
    await f.store.mutateCustomerCommissionInDatabase('desktop-commission-period-generate', { period, ...actor });
    await f.store.mutateCustomerCommissionInDatabase('desktop-commission-period-review', { period, reason: 'Isolated full review', ...actor });
    const payable = (await read('SELECT id FROM customer_commission_payable WHERE customer_id=$id', { $id: pending.id }))[0];
    await f.store.mutateCustomerCommissionInDatabase('desktop-commission-payable-settle', { payableId: payable.id, settlementType: 'offline_paid',
      paymentChannel: 'external', externalPaymentReference: 'DELETION-SETTLED', reason: 'Isolated recorded payment', ...actor });
    const settledBlock = await f.store.queryCustomerDeleteBlockReason({ id: pending.id });
    check('Fully settled immutable entitlement does not block deletion', () => assert.equal(settledBlock.reason, ''));
    const wallet = await make('Deletion Foreign Wallet');
    let connection = await api.openSqliteDatabase(false);
    try {
      connection.db.run('BEGIN');
      require('../src/store/customer-commission').setCustomerCommissionAccount(connection.db, wallet.id, 'EUR', { availableBalance: 1234, recoveryBalance: 0 });
      connection.db.run('COMMIT');
    } finally { connection.db.close(); }
    await blocked(wallet, 'Other-currency wallet');
    const duplicate = await make('Deletion Duplicate');
    connection = await api.openSqliteDatabase(false);
    let duplicateId;
    try {
      const original = api.sqlRows(connection.db, 'SELECT * FROM customer WHERE id=$id', { $id: duplicate.id })[0];
      duplicateId = Number(api.sqlRows(connection.db, 'SELECT MAX(id) AS id FROM customer')[0].id) + 1;
      const row = { ...original, id: duplicateId, name: original.name.toLowerCase(), payload_json: JSON.stringify({ ...JSON.parse(original.payload_json), id: duplicateId, name: original.name.toLowerCase() }) };
      const columns = Object.keys(row), params = Object.fromEntries(columns.map(column => ['$' + column, row[column]]));
      connection.db.run('BEGIN');
      connection.db.run('INSERT INTO customer(' + columns.join(',') + ') VALUES(' + columns.map(column => '$' + column).join(',') + ')', params);
      require('../src/store/customer-commission').setCustomerCommissionAccount(connection.db, duplicateId, 'EUR', { availableBalance: 0, recoveryBalance: 23 });
      connection.db.run('COMMIT');
    } finally { connection.db.close(); }
    await blocked(duplicate, 'Same-name second customer recovery');
    const beforeFinal = await book();
    connection = await api.openSqliteDatabase(false);
    try {
      const customers = api.sqlRows(connection.db, 'SELECT payload_json FROM customer WHERE id<>$id', { $id: duplicateId }).map(row => JSON.parse(row.payload_json));
      const salesReps = api.sqlRows(connection.db, 'SELECT payload_json FROM sales_representative').map(row => JSON.parse(row.payload_json));
      connection.db.run('BEGIN');
      check('Final removal guard checks each actual customer ID', () => assert.throws(() =>
        api.syncSalesRepsAndCustomersIncremental(connection.db, { customers, salesReps }, { protectCustomerDeletion: true }), /佣金|追偿/));
    } finally { connection.db.run('ROLLBACK'); connection.db.close(); }
    const afterFinal = await book();
    check('Final guard failure rolls back all eleven relational tables', () => assert.deepEqual(afterFinal, beforeFinal));
    const clean = await make('Deletion Clean');
    const cleanBlock = await f.store.queryCustomerDeleteBlockReason({ id: clean.id });
    check('Customer without any business obligation is allowed', () => assert.equal(cleanBlock.reason, ''));
    await f.store.mutateActionInDatabase('desktop-customer-delete', { id: clean.id, ...actor });
    const cleanRows = await read('SELECT id FROM customer WHERE id=$id', { $id: clean.id });
    check('Clean customer is absent from authoritative table', () => assert.equal(cleanRows.length, 0));
    const foreignKeys = await read('PRAGMA foreign_key_check');
    check('Foreign keys stay valid', () => assert.deepEqual(foreignKeys, []));
    record.assertionsCompleted = true;
    if (record.checks.some(row => !row.passed)) throw new Error(record.checks.filter(row => !row.passed).length + ' deletion checks failed');
  } catch (error) { bodyError = error; }
  finally { record.directory ||= helper.fixtureDirectory('customer-delete-failure'); await helper.finalize(record, bodyError, async () => { await f?.store.closeStoreWorkerConnections?.(); }, snapshot); }
})().catch(error => helper.failEarly(error, 'customer-delete-commission'));
