'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const access = require('../src/store/order-access-paths'), native = require('../src/store/backup-native');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-allocation-access-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
const update = 'UPDATE order_payment_item_allocation SET money_currency_code=$currency,amount_format_version=2 WHERE order_id=$id';
const explain = (sql, params) => native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + sql, params).map(row => row.detail);
try {
  db.run(`CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_date TEXT,accounting_date TEXT,deleted_at TEXT,
      customer_key TEXT,sales_rep_key TEXT,financial_effective INTEGER,collection_processed INTEGER,arrears_amount INTEGER,
      customer TEXT,sales_rep TEXT,order_no TEXT,status TEXT,quantity INTEGER,order_amount INTEGER,payable_amount INTEGER,paid_amount INTEGER);
    CREATE TABLE order_payment_item_allocation(id INTEGER PRIMARY KEY,order_id INTEGER,order_no TEXT,money_currency_code TEXT,
      amount_format_version INTEGER,payload_json TEXT);
    CREATE INDEX idx_payment_allocation_order ON order_payment_item_allocation(order_no,id);
    CREATE TABLE order_payment(id INTEGER PRIMARY KEY,order_id INTEGER,payload_json TEXT);
    CREATE TABLE sales_order_item(order_no TEXT,item_name TEXT,size TEXT,color TEXT,quantity INTEGER,unit_price INTEGER,amount INTEGER,payload_json TEXT);
    INSERT INTO order_payment VALUES(1,20000,'unchanged payment snapshot'),(2,30000,'other payment');
    INSERT INTO sales_order_item VALUES('SO-20000','Historical name','8','NATURE',2,1234,2468,'unchanged item snapshot');
    BEGIN`);
  const insert = db.native.prepare('INSERT INTO order_payment_item_allocation VALUES(?,?,?,?,?,?)');
  const payload = 'Unrelated historical snapshot '.repeat(80);
  for (let id = 1; id <= 10000; id++) insert.run(id, id, 'SO-' + id, 'NGN', 2, payload + id);
  // Include a mismatched legacy business number: access must preserve the
  // original parent-id semantics rather than narrowing an update by order_no.
  for (const id of [10001,10002,10003]) insert.run(id, 20000, id === 10002 ? 'LEGACY-NUMBER' : 'SO-20000', '', 1, 'owned-' + id);
  db.run('COMMIT');
  const beforePlan = explain(update, { $currency: 'USD', $id: 20000 });
  assert(beforePlan.some(value => /SCAN order_payment_item_allocation/.test(value)), 'The original plan must reproduce the full-history scan');
  const before = native.sqlRows(db, 'SELECT id,order_id,order_no,money_currency_code,amount_format_version,payload_json FROM order_payment_item_allocation ORDER BY id');
  access.ensure(db);
  const afterPlan = explain(update, { $currency: 'USD', $id: 20000 });
  assert(afterPlan.some(value => /SEARCH order_payment_item_allocation USING INDEX idx_order_access_v2_allocation_parent \(order_id=\?\)/.test(value)), JSON.stringify(afterPlan));
  assert(explain('SELECT 1 FROM order_payment WHERE order_id=$id LIMIT 1', { $id: 20000 }).some(value => value.includes('COVERING INDEX idx_order_access_v2_payment_parent')));
  const itemQuery = 'SELECT 1 FROM sales_order_item WHERE order_no=$no AND (item_name LIKE $term OR size LIKE $term OR color LIKE $term OR CAST(quantity AS TEXT) LIKE $term OR CAST(unit_price AS TEXT) LIKE $term OR CAST(amount AS TEXT) LIKE $term)';
  assert(explain(itemQuery, { $no: 'SO-20000', $term: '%Historical%' }).some(value => value.includes('COVERING INDEX idx_order_access_v2_item_search')));
  assert.equal(native.sqlRows(db, itemQuery, { $no: 'SO-20000', $term: '%Historical%' }).length, 1);
  assert.equal(native.sqlRows(db, itemQuery, { $no: 'SO-30000', $term: '%Historical%' }).length, 0);
  db.run('BEGIN');
  assert.equal(db.run(update, { $currency: 'USD', $id: 20000 }).changes, 3);
  const changed = native.sqlRows(db, 'SELECT id,order_no,money_currency_code,amount_format_version,payload_json FROM order_payment_item_allocation WHERE order_id=20000 ORDER BY id');
  assert(changed.every(row => row.money_currency_code === 'USD' && row.amount_format_version === 2));
  assert.equal(changed[1].order_no, 'LEGACY-NUMBER');
  assert.deepEqual(native.sqlRows(db, 'SELECT id,order_id,order_no,money_currency_code,amount_format_version,payload_json FROM order_payment_item_allocation WHERE order_id<>20000 ORDER BY id'), before.slice(0,10000));
  db.run('ROLLBACK');
  assert.deepEqual(native.sqlRows(db, 'SELECT id,order_id,order_no,money_currency_code,amount_format_version,payload_json FROM order_payment_item_allocation ORDER BY id'), before);
  assert.equal(db.run(update, { $currency: 'USD', $id: 30000 }).changes, 0, 'A new unpaid order has no unrelated allocations to stamp');
  const untouchedVersion = native.scalar(db, "SELECT updated_at FROM app_meta WHERE key='order_access_path_version'");
  access.ensure(db);
  assert.equal(native.scalar(db, "SELECT updated_at FROM app_meta WHERE key='order_access_path_version'"), untouchedVersion);
  db.run('DROP INDEX idx_order_access_v2_allocation_parent'); access.ensure(db);
  assert(explain(update, { $currency: 'USD', $id: 20000 }).some(value => value.includes('idx_order_access_v2_allocation_parent')));
  const report = { passed: true, engine: db.__engine, beforePlan, afterPlan, fixtureRows: before.length, changedOwnedRows: changed.length,
    definition: 'Focused SQLite access/correctness regression, not scale UI acceptance.' };
  fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(report, null, 2));
  console.log('ORDER_ALLOCATION_ACCESS_PASS', root);
} finally { db.close(); }
