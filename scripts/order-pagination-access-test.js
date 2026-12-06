'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), paging = require('../src/store/order-page-keys'), indexes = require('../src/store/order-access-paths');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-page-access-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
try {
  db.run(`CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_date TEXT,accounting_date TEXT,deleted_at TEXT,
      customer_key TEXT,sales_rep_key TEXT,financial_effective INTEGER,collection_processed INTEGER,arrears_amount INTEGER,payload_json TEXT,
      customer TEXT,sales_rep TEXT,order_no TEXT,status TEXT,quantity INTEGER,order_amount INTEGER,payable_amount INTEGER,paid_amount INTEGER);
    CREATE INDEX date_cover ON sales_order(order_date,id);
    CREATE INDEX idx_order_pending_collection ON sales_order(financial_effective,collection_processed);
    CREATE TABLE order_payment_item_allocation(id INTEGER PRIMARY KEY,order_id INTEGER);
    CREATE TABLE order_payment(id INTEGER PRIMARY KEY,order_id INTEGER);
    CREATE TABLE sales_order_item(order_no TEXT,item_name TEXT,size TEXT,color TEXT,quantity INTEGER,unit_price INTEGER,amount INTEGER);
    BEGIN`);
  const insert = db.native.prepare('INSERT INTO sales_order(id,order_date,accounting_date,deleted_at,customer_key,sales_rep_key,financial_effective,collection_processed,arrears_amount,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)');
  for (let id = 1; id <= 345; id++) {
    const date = id % 7 === 0 ? null : id % 11 === 0 ? '' : '2026-10-' + String(1 + id % 28).padStart(2, '0');
    insert.run(id, date, date, id % 5 === 0 ? '2026-10-12' : null, 'customer-' + id % 3, 'rep-' + id % 2,
      id % 2, id % 2, id % 3 * 100, JSON.stringify({ irrelevantHistory: 'x'.repeat(16384) }));
  }
  db.run('COMMIT'); indexes.ensure(db); indexes.ensure(db);
  db.run("CREATE INDEX idx_order_summary_v2_pending ON sales_order(order_date,id) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0");
  assert.equal(native.scalar(db, "SELECT value FROM app_meta WHERE key='order_access_path_version'"), String(indexes.VERSION));
  db.run('DROP INDEX idx_order_access_v1_pending'); indexes.ensure(db);
  assert.equal(native.scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE name='idx_order_access_v1_pending'"), 1);
  for (const direction of ['ASC', 'DESC']) for (const filtered of [false, true]) {
    paging.clear();
    const whereSql = filtered ? 'WHERE sales_order.customer_key=$customer' : '';
    const params = filtered ? { $customer: 'customer-1' } : {};
    const oracle = native.sqlRows(db, `SELECT id,order_date AS page_date FROM sales_order ${whereSql} ORDER BY order_date ${direction},id ${direction}`, params);
    const pageSize = 17, lastPage = Math.ceil(oracle.length / pageSize), history = [];
    for (const page of [1,2,lastPage,lastPage-1,3,4,2,1]) {
      const got = paging.readOrderPageKeys(db, { rows: (db, sql, values) => { history.push({ page, sql, values }); return native.sqlRows(db, sql, values); },
        whereSql, params, dateColumn: 'sales_order.order_date', direction, page, pageSize, total: oracle.length, signature: 'ledger-a:revision-1:actor-1' });
      assert.deepEqual(got, oracle.slice((page - 1) * pageSize, page * pageSize), `${direction} page=${page},filtered=${filtered}`);
    }
    assert(history.every(row => !row.sql.includes('payload_json')), 'Index positioning must not read order bodies');
    assert(!history[1].sql.includes(' OFFSET '), 'Adjacent pages seek from a boundary');
    assert(!history[2].sql.includes(' OFFSET '), 'The last page may seek from the end of the narrow index');
    assert(!history[3].sql.includes(' OFFSET '), 'Backwards navigation seeks before the next page');
    // A changed ledger/revision/actor cannot reuse a preceding page boundary.
    for (const signature of ['ledger-a:revision-2:actor-1','ledger-b:revision-1:actor-1','ledger-a:revision-1:actor-2']) {
      let observed;
      paging.readOrderPageKeys(db, { rows: (db, sql, values) => { observed = sql; return native.sqlRows(db, sql, values); },
        whereSql, params, dateColumn: 'sales_order.order_date', direction, page: 2, pageSize, total: oracle.length, signature });
      assert(observed.includes(' OFFSET '), 'An unrecognized snapshot/scope must locate the page again');
    }
  }
  let pendingSql, pendingParams;
  const pendingWhere = "WHERE (sales_order.deleted_at IS NULL OR sales_order.deleted_at='') AND sales_order.financial_effective=0 AND sales_order.collection_processed=0";
  const pending = paging.readOrderPageKeys(db, { rows: (handle, sql, values) => { pendingSql = sql; pendingParams = values; return native.sqlRows(handle, sql, values); },
    whereSql: pendingWhere, params: {}, dateColumn: 'sales_order.order_date', direction: 'ASC', page: 1, pageSize: 30,
    total: Number(native.scalar(db, 'SELECT COUNT(*) FROM sales_order ' + pendingWhere)), indexName: indexes.pageIndexFor('orderMoney') });
  assert.deepEqual(pending, native.sqlRows(db, 'SELECT id,order_date AS page_date FROM sales_order ' + pendingWhere + ' ORDER BY order_date,id LIMIT 30'));
  const plan = native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + pendingSql, pendingParams);
  assert(plan.some(row => String(row.detail).includes(indexes.pageIndexFor('orderMoney'))), JSON.stringify(plan));
  assert(!plan.some(row => String(row.detail).includes('TEMP B-TREE')), JSON.stringify(plan));
  assert.throws(() => paging.readOrderPageKeys(db, { rows: native.sqlRows, whereSql: pendingWhere, params: {},
    dateColumn: 'sales_order.order_date', direction: 'ASC', page: 1, pageSize: 30, total: 1, indexName: 'renderer_supplied_index' }), /Invalid internal order page index/);
  console.log('ORDER_PAGINATION_ACCESS_PASS', root);
} finally { paging.clear(); db.close(); }
