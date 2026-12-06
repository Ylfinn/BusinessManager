'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  });
  process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), queries = require('../src/store/ai-queries');
const mode = process.argv.includes('--large') ? 'large' : 'authority';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ai-relational-'));
const db = native.openNativeDatabase(path.join(root, 'source.sqlite'));
const source = 'src/store/ai-queries.js';
const hash = () => crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname, '..', source))).digest('hex');
const evidence = { mode, native: process.argv.includes('--native'), root, before: hash(), startedAt: new Date().toISOString() };
const months = ['2026-07', '2026-08', '2026-09'];
let iterations = 0;
const helpers = {
  format: 1, signature: 'ledger-one:revision-one:admin', identity: { generation: 'ledger-one', sourceRevision: 1 },
  categoryCte: () => 'WITH category_path AS (SELECT id,name AS path FROM goods_category)',
  *iterate(sql, params) { iterations++; yield* db.iterate(sql, params); }
};
try {
  db.run(`CREATE TABLE goods_category(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE goods(id INTEGER PRIMARY KEY,category_id INTEGER,name TEXT,size TEXT,color TEXT,stock REAL,warn REAL,payload_json TEXT);
    CREATE TABLE sales_order(id INTEGER PRIMARY KEY,accounting_date TEXT,financial_effective INTEGER,deleted_at TEXT);
    CREATE TABLE sales_order_item(order_id INTEGER,goods_id INTEGER,quantity INTEGER);
    CREATE TABLE inventory_move(id INTEGER PRIMARY KEY,deleted_at TEXT,status TEXT,move_type TEXT);
    CREATE TABLE inventory_move_item(move_id INTEGER,goods_id INTEGER,quantity INTEGER);
    INSERT INTO goods_category VALUES(1,'现有分类'); BEGIN`);
  const insert = db.native.prepare('INSERT INTO goods VALUES(?,?,?,?,?,?,?,?)');
  const count = mode === 'large' ? 20041 : 1;
  const expected = [];
  for (let id = 1; id <= count; id++) {
    const name = id % 3 === 0 ? '彩色商品 ' + id : id % 3 === 1 ? '商品 ' + id : 'Alpha ' + id;
    const warn = 10 + id % 17;
    const payload = mode === 'authority'
      ? { name: '过期商品', categoryName: '过期分类', size: '99', color: 'OLD', stock: 100, warn: 0, sku: 'KEEP-SKU' }
      : { name, size: '8', color: 'BLACK', stock: 0, warn };
    insert.run(id, 1, name, '8', 'BLACK', 0, warn, JSON.stringify(payload));
    expected.push({ goodsId: id, name: '现有分类 ' + name, quantity: warn });
  }
  db.run('COMMIT');
  const query = (page, filters = {}) => queries.queryRestock(db, { page, pageSize: 200, filters: { months, ...filters } }, helpers);
  const started = performance.now(), first = query(1);
  evidence.firstPageMs = performance.now() - started;
  evidence.firstPage = { total: first.total, sample: first.rows[0] };
  assert.equal(first.total, count, 'Authoritative stock and warning columns must determine replenishment eligibility');
  if (mode === 'authority') {
    assert.equal(first.rows[0].name, expected[0].name);
    assert.equal(first.rows[0].size, '8'); assert.equal(first.rows[0].color, 'BLACK');
    assert.equal(first.rows[0].currentStock, 0); assert.equal(first.rows[0].safetyStock, 11);
    assert.equal(first.rows[0].recommendedQuantity, 11); assert.equal(first.rows[0].sku, 'KEEP-SKU');
  } else {
    expected.sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name) || a.goodsId - b.goodsId);
    assert.deepEqual(first.rows.map(row => row.goodsId), expected.slice(0, 200).map(row => row.goodsId));
    const beforePage = iterations, lastStarted = performance.now(), last = query(101);
    evidence.lastPageMs = performance.now() - lastStarted; evidence.catalogScans = iterations;
    assert.equal(last.rows.length, 41); assert.equal(last.page, 101);
    assert.deepEqual(last.rows.map(row => row.goodsId), expected.slice(20000).map(row => row.goodsId));
    assert.equal(iterations, beforePage, 'A 20,041-item catalog must not be scanned and externally sorted again for each page');
    helpers.signature = 'ledger-one:revision-two:admin';
    const refreshed = query(1); assert.equal(refreshed.total, count); assert.equal(iterations, beforePage + 1, 'Revision changes invalidate the materialized query');
    helpers.signature = 'ledger-two:revision-two:admin'; query(1);
    assert.equal(iterations, beforePage + 2, 'A replaced ledger must not reuse the old sorted rows');
    assert.throws(() => query(1, { __scopeSalesReps: ['restricted'] }), /全公司/);
  }
  evidence.passed = true;
  console.log('AI_RESTOCK_RELATIONAL_PASS', mode, root);
} catch (error) {
  evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; console.error(error.stack); process.exitCode = 1;
} finally {
  queries.clearCaches(); db.close(); evidence.after = hash(); evidence.finishedAt = new Date().toISOString();
  const reportRoot = require('./test-evidence-path').validationPath('business');
  fs.mkdirSync(reportRoot, { recursive: true });
  const file = path.join(reportRoot, 'ai-restock-relational-' + mode + '-' + Date.now() + '.json');
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2)); console.log('Evidence:', file);
}
