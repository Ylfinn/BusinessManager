'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' }); process.exit(child.status ?? 1);
}
const helper = require('./store-source-fixture.cjs');
const snapshot = helper.captureStability(['src/store.js', 'src/store/money-sql.js', 'src/shared/money.js'], [__filename, 'fixtures/money-v2-runtime.cjs']);
const record = { name: 'multi-currency-summary-range', engine: process.argv.includes('--native') ? 'better-sqlite3' : process.argv.includes('--builtin') ? 'node:sqlite' : 'sql.js', checks: [],
  qualification: 'Synthetic individually safe read-boundary values in an isolated V2 SQLite schema, using current query functions. Not an ordinary production-input or whole-ledger integrity test.' };
let fixture, sqlite;
async function check(name, fn) { try { await fn(); record.checks.push({ name, passed: true }); } catch (error) { record.checks.push({ name, passed: false, message: error.message }); } }
(async () => {
  let bodyError;
  try {
    fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({ currency: 'USD', native: process.argv.includes('--native') }); record.directory = fixture.root;
    if (process.argv.includes('--builtin')) { process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE = '0'; process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1'; }
    const { store } = fixture, actor = { actor: 'admin', actorId: 1 };
    await store.mutateActionInDatabase('desktop-sales-rep-save', { name: 'Range Rep', baseSalary: '0', commissionRate: 0, ...actor });
    const customer = await store.mutateActionInDatabase('desktop-customer-save', { name: 'Range Buyer', salesRep: 'Range Rep', ...actor });
    const second = await store.mutateActionInDatabase('desktop-customer-save', { name: 'Range Second', salesRep: 'Range Rep', ...actor });
    const selectedSource = process.argv.find(arg => arg.startsWith('--source='))?.slice(9);
    let api;
    if (selectedSource) {
      assert(process.argv.includes('--candidate'), 'Alternate-source controls require explicit qualification');
      const original = path.join(helper.repository, 'src/store.js'), compiled = new Module(original, module);
      compiled.filename = original; compiled.paths = Module._nodeModulePaths(path.dirname(original));
      const bytes = fs.readFileSync(selectedSource); record.alternateSource = { path: path.resolve(selectedSource), sha256: helper.hash(bytes), scope: 'Exact query functions with current helpers and isolated fixture' };
      compiled._compile(bytes.toString('utf8') + '\nmodule.exports.__range = {openSqliteDatabase,sqlRows,commissionLedgerStatsQueryFromDb,listMobileReturnsFromDb};', original);
      api = compiled.exports.__range;
    } else api = helper.compileStore('openSqliteDatabase,sqlRows,commissionLedgerStatsQueryFromDb,listMobileReturnsFromDb', fixture.root).api;
    sqlite = await api.openSqliteDatabase(false); const db = sqlite.db, large = 6000000000000000;
    const insert = (table, row) => { const columns = Object.keys(row), params = Object.fromEntries(columns.map(column => ['$' + column, row[column]]));
      db.run('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + columns.map(column => '$' + column).join(',') + ')', params); };
    for (const [index, currency] of ['USD', 'EUR'].entries()) {
      require('../src/store/customer-commission').setCustomerCommissionAccount(db, customer.id, currency, { availableBalance: large, recoveryBalance: 0 });
      insert('return_order', { id: index + 1, return_no: 'RANGE-' + index, return_date: '2020-01-01', customer: 'Range Buyer', customer_id: customer.id,
        customer_key: 'range buyer', sales_rep: 'Range Rep', sales_rep_key: 'range rep', quantity: 1, deduction_amount: large, money_currency_code: currency,
        payload_json: JSON.stringify({ currencyCode: currency, amountFormatVersion: 2 }) });
    }
    await check('Mobile returns suppress a cross-currency amount without overflowing', () => {
      const result = api.listMobileReturnsFromDb(db, { actor: { type: 'customer', name: 'Range Buyer' }, page: 1, pageSize: 20 });
      assert.equal(result.summary.deductionAmount, null); assert.equal(result.total, 2);
      assert.deepEqual(result.summary.byCurrency.map(row => [row.currencyCode, row.deductionAmount]).sort(), [['EUR', large], ['USD', large]]);
    });
    await check('Commission summary shows each safe currency without a cross-currency sum', () => {
      const result = api.commissionLedgerStatsQueryFromDb(db, {}, { page: 1, pageSize: 20 });
      assert.equal(result.summary.availableBalance, null);
      assert.deepEqual(result.summary.byCurrency.map(row => [row.currencyCode, row.availableBalance]), [['EUR', large], ['USD', large]]);
    });
    await check('A selected single-currency return amount remains exact', () => {
      const result = api.listMobileReturnsFromDb(db, { actor: { type: 'customer', name: 'Range Buyer' }, filters: { currencyCode: 'USD' }, page: 1, pageSize: 20 });
      assert.equal(result.summary.deductionAmount, large); assert.equal(result.total, 1);
    });
    insert('return_order', { id: 3, return_no: 'RANGE-SAME-CURRENCY', return_date: '2020-01-01', customer: 'Range Buyer', customer_id: customer.id,
      customer_key: 'range buyer', sales_rep: 'Range Rep', sales_rep_key: 'range rep', quantity: 1, deduction_amount: large, money_currency_code: 'USD',
      payload_json: JSON.stringify({ currencyCode: 'USD', amountFormatVersion: 2 }) });
    await check('Mobile return overflow inside one currency remains rejected', () => assert.throws(() =>
      api.listMobileReturnsFromDb(db, { actor: { type: 'customer', name: 'Range Buyer' }, page: 1, pageSize: 20 }), /安全|范围/));
    require('../src/store/customer-commission').setCustomerCommissionAccount(db, second.id, 'USD', { availableBalance: large, recoveryBalance: 0 });
    await check('Overflow within a single currency is still rejected', () => assert.throws(() =>
      api.commissionLedgerStatsQueryFromDb(db, { currencyCode: 'USD' }, { page: 1, pageSize: 20 }), /安全|范围/));
    const originalExec = db.exec.bind(db);
    db.exec = (sql, params) => {
      if (!String(sql).includes('FROM settlement_filtered')) return originalExec(sql, params);
      const rows = [large, large, -large].map((earnedAmount, index) => ({ __commissionRowId: index + 1, customerId: index + 1,
        name: 'Synthetic aggregate ' + index, currencyCode: 'USD', earnedAmount }));
      const columns = Object.keys(rows[0]); return [{ columns, values: rows.map(row => columns.map(column => row[column])) }];
    };
    try {
      await check('Individually safe signed aggregate rows retain a safe final total', () => {
        const result = api.commissionLedgerStatsQueryFromDb(db, { currencyCode: 'USD' }, { page: 1, pageSize: 20 });
        assert.equal(result.summary.earnedAmount, large); assert.equal(result.summary.byCurrency[0].earnedAmount, large);
      });
    } finally { db.exec = originalExec; }
    record.assertionsCompleted = true;
    if (record.checks.some(row => !row.passed)) throw new Error(record.checks.filter(row => !row.passed).length + ' range checks failed');
  } catch (error) { bodyError = error; }
  finally { record.directory ||= helper.fixtureDirectory('multi-currency-range-failed'); await helper.finalize(record, bodyError, async () => sqlite?.db.close(), snapshot); }
})().catch(error => helper.failEarly(error, 'multi-currency-summary-range'));
