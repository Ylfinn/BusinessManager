'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' }); process.exit(child.status ?? 1);
}
const helper = require('./store-source-fixture.cjs');
const snapshot = helper.captureStability(['src/store.js', 'src/shared/money.js', 'src/store/financial-events.js'], [__filename]);
const record = { name: 'legacy-scoped-report', engine: process.argv.includes('--native') ? 'better-sqlite3' : process.argv.includes('--builtin') ? 'node:sqlite' : 'sql.js', directory: helper.fixtureDirectory('legacy-scoped-report'), checks: [],
  qualification: 'Actual SQL and current report functions on an isolated legacy in-memory schema, with independent expected business events. No GUI or scale claim.' };
let db;
function check(name, fn) { try { fn(); record.checks.push({ name, passed: true }); } catch (error) { record.checks.push({ name, passed: false, message: error.message }); } }
(async () => {
  let bodyError;
  try {
    const { api } = helper.compileStore('wrapNativeSqliteDatabase,listOrderItemDetailsFromDb,todayReturnItemsFromDb,dailySalesStatsFromDb,dailySalesStatsPagedFromDb,salesRepStatsPagedFromDb,salesRankingStatsFromDb,salesRankingStatsPagedFromDb', record.directory);
    if (record.engine === 'sql.js') { const SQL = await helper.sqlJs(); db = new SQL.Database(); }
    else {
      const Native = process.argv.includes('--native') ? require('../vendor/native-sqlite/node_modules/better-sqlite3') : require('../src/store/maintenance-sqlite').MaintenanceSqlite;
      db = api.wrapNativeSqliteDatabase(new Native(':memory:'));
    }
    db.run(fs.readFileSync(path.join(helper.repository, 'database/schema.sql'), 'utf8'));
    const register = (name, callback) => db.native ? db.native.function(name, { deterministic: true }, callback) : db.create_function(name, callback);
    register('person_name_key', value => String(value || '').trim().toLowerCase());
    register('canonical_goods_name', (name, categoryName) => require('../src/shared/goods-name').canonicalGoodsDisplayName({ name, categoryName }));
    const insert = (table, row) => {
      const columns = Object.keys(row), params = Object.fromEntries(columns.map(column => ['$' + column, row[column]]));
      db.run('INSERT INTO ' + table + '(' + columns.join(',') + ') VALUES(' + columns.map(column => '$' + column).join(',') + ')', params);
    };
    insert('system_config', { id: 1, code: 'currency_code', name: '货币代码', value: 'USD', payload_json: '{}' });
    insert('sales_representative', { id: 1, name: 'Legacy Rep', name_key: 'legacy rep', base_salary: 0, commission_rate: 0.01, payload_json: '{}' });
    insert('customer', { id: 1, name: 'Legacy Buyer', name_key: 'legacy buyer', sales_rep: 'Legacy Rep', sales_rep_key: 'legacy rep', payload_json: '{}' });
    insert('goods_category', { id: 1, name: 'Legacy Category', priority: 1, payload_json: '{}' });
    insert('goods', { id: 1, category_id: 1, name: 'Legacy Item', size: '8', color: 'NATURE', price: 1000, payload_json: '{}' });
    const common = { customer: 'Legacy Buyer', customer_key: 'legacy buyer', sales_rep: 'Legacy Rep', sales_rep_key: 'legacy rep', financial_effective: 1 };
    insert('sales_order', { id: 1, order_no: 'LEGACY-1', order_date: '2019-05-01', accounting_date: '2019-05-01', quantity: 1,
      order_amount: 1000, payable_amount: 1000, paid_amount: 1000, arrears_amount: 0, ...common, payload_json: '{}' });
    insert('sales_order_item', { id: 1, order_id: 1, order_no: 'LEGACY-1', line_index: 0, goods_id: 1, item_name: 'Legacy Item', size: '8', color: 'NATURE', unit_price: 1000,
      quantity: 1, amount: 1000, accounting_date: '2019-05-01', ...common, payload_json: '{}' });
    check('Legacy item details expose the locked ledger currency without scaling amounts', () => {
      const details = api.listOrderItemDetailsFromDb(db, { pageSize: 20 });
      assert.equal(details.total, 1);
      assert.deepEqual(details.rows.map(row => [row.currencyCode, row.unitPrice, row.amount]), [['USD', 1000, 1000]]);
      assert.notEqual(details.amountFormatVersion, 2);
    });
    insert('order_payment', { id: 1, order_id: 1, order_no: 'LEGACY-1', customer: common.customer, customer_key: common.customer_key,
      sales_rep: common.sales_rep, sales_rep_key: common.sales_rep_key, pay_time: '2019-05-01', amount: 1000, cash_amount: 1000, recorded_action: 1,
      sales_commission_rate: 0.01, payload_json: '{}' });
    for (const currency of ['USD', 'CNY', 'NGN']) {
      db.run("UPDATE system_config SET value=$currency WHERE code='currency_code'", { $currency: currency });
      require('../src/shared/money').setActiveCurrency('NGN');
      const result = api.salesRepStatsPagedFromDb(db, { period: '2019-05', exactSalesRep: 'Legacy Rep', __scopeSalesReps: ['Legacy Rep'] }, { page: 1, pageSize: 20 });
      const expected = currency === 'NGN' ? 0 : 10;
      check(currency + ' row commission uses the trusted legacy currency', () => { assert.equal(result.rows.length, 1); assert.equal(result.rows[0].commissionAmount, expected); });
      check(currency + ' summary equals the same expected commission', () => assert.equal(result.summary.commissionAmount, expected));
    }
    db.run("UPDATE system_config SET value='USD' WHERE code='currency_code'");
    insert('financial_adjustment', { id: 1, adjustment_no: 'ADJUSTMENT-1', order_no: 'LEGACY-1', customer: common.customer, sales_rep: common.sales_rep, adjustment_date: '2019-05-02',
      order_amount: -1000, payable_amount: -1000, payload_json: JSON.stringify({ adjustmentType: 'order-delete' }) });
    db.run("UPDATE sales_order SET deleted_at='2019-05-02' WHERE id=1");
    const filters = { startDate: '2019-05-01', endDate: '2019-05-02', exactSalesRep: 'Legacy Rep', __scopeSalesReps: ['Legacy Rep'] };
    for (const paged of [false, true]) {
      const result = paged ? api.salesRankingStatsPagedFromDb(db, filters, { page: 1, pageSize: 20 }) : { rows: api.salesRankingStatsFromDb(db, filters) };
      check('Deleted scoped ranking nets to zero, paged=' + paged, () => {
        assert.equal(result.rows.reduce((sum, row) => sum + row.salesQty, 0), 0);
        assert.equal(result.rows.reduce((sum, row) => sum + row.salesAmount, 0), 0);
      });
    }
    insert('financial_adjustment', { id: 2, adjustment_no: 'ADJUSTMENT-2', order_no: 'LEGACY-1', customer: common.customer, sales_rep: common.sales_rep, adjustment_date: '2019-05-03',
      order_amount: 1000, payable_amount: 1000, payload_json: JSON.stringify({ adjustmentType: 'order-restore' }) });
    db.run("UPDATE sales_order SET deleted_at='' WHERE id=1"); filters.endDate = '2019-05-03';
    for (const paged of [false, true]) {
      const rows = paged ? api.dailySalesStatsPagedFromDb(db, filters, { page: 1, pageSize: 20 }).rows : api.dailySalesStatsFromDb(db, filters);
      const project = day => rows.filter(row => row.date === day).map(row => [row.orderCount, row.quantity, row.orderAmount]);
      check('Delete event preserves signed count, quantity and money, paged=' + paged, () => assert.deepEqual(project('2019-05-02'), [[-1, -1, -1000]]));
      check('Restore event restores count, quantity and money, paged=' + paged, () => assert.deepEqual(project('2019-05-03'), [[1, 1, 1000]]));
    }
    insert('return_order', { id: 1, return_no: 'OLD-RETURN', return_date: '2010-01-01', payload_json: '{}' });
    insert('return_order', { id: 2, return_no: 'TODAY-RETURN', return_date: '2019-05-03', payload_json: '{}' });
    db.run(`WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM n WHERE id<100000)
      INSERT INTO return_order_item(id,return_id,return_no,line_index,item_name,quantity,amount,payload_json)
      SELECT id,1,'OLD-RETURN',id,'History',1,1,'{}' FROM n`);
    for (const index of [2, 0, 1]) insert('return_order_item', { id: 100001 + index, return_id: 2, return_no: 'TODAY-RETURN', line_index: index,
      item_name: 'Current ' + index, quantity: 1, amount: 1, payload_json: '{}' });
    const originalExec = db.exec.bind(db), reads = []; db.exec = (sql, params) => {
      const result = originalExec(sql, params); reads.push({ sql, params, materialized: result.reduce((sum, row) => sum + row.values.length, 0) }); return result;
    };
    const items = api.todayReturnItemsFromDb(db, new Set([2]));
    check('Today report reads only the three selected detail rows from 100003 history rows', () => {
      assert.equal(items.length, 3); assert.equal(reads.reduce((sum, row) => sum + row.materialized, 0), 3);
      assert.deepEqual(items.map(row => row.itemName), ['Current 0', 'Current 1', 'Current 2']);
    });
    const readCount = reads.length, empty = api.todayReturnItemsFromDb(db, new Set());
    check('No daily return means no historical detail query', () => { assert.deepEqual(empty, []); assert.equal(reads.length, readCount); });
    const plan = originalExec('EXPLAIN QUERY PLAN ' + reads[0].sql, reads[0].params);
    record.todayReturnRead = { historyRows: 100003, returnedRows: items.length, query: reads[0].sql, plan };
    check('Selected return details use the return-parent index', () => assert(plan[0].values.some(row => row.some(value => /SEARCH i USING INDEX idx_return_item_return_id/i.test(String(value))))));
    record.assertionsCompleted = true;
    if (record.checks.some(row => !row.passed)) throw new Error(record.checks.filter(row => !row.passed).length + ' legacy report assertions failed');
  } catch (error) { bodyError = error; }
  finally { await helper.finalize(record, bodyError, async () => db?.close(), snapshot); }
})().catch(error => helper.failEarly(error, 'legacy-scoped-report'));
