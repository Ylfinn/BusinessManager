'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), queries = require('../src/store/ai-queries');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-ai-arrears-access-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
require('../src/store/money-sql').registerMoneySql(db.native, 'native');
const evidence = { root, sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../src/store/ai-queries.js'))).digest('hex'), plans: [], cases: [] };
try {
  db.run(`CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE sales_order(id INTEGER PRIMARY KEY,customer TEXT,customer_id INTEGER,customer_key TEXT,sales_rep TEXT,sales_rep_key TEXT,
      financial_effective INTEGER,deleted_at TEXT,arrears_amount INTEGER,accounting_date TEXT,money_currency_code TEXT,commission_currency_code TEXT,payload_json TEXT); BEGIN`);
  const input = [], insert = db.native.prepare('INSERT INTO sales_order VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (let id = 1; id <= 63; id++) {
    const row = { id, customer: 'Customer ' + id % 9, customerId: 100 + id % 9, key: 'customer-' + id % 9,
      rep: 'Rep ' + id % 2, repKey: 'rep-' + id % 2, effective: id % 7 ? 1 : 0,
      deleted: id % 11 ? (id % 2 ? null : '') : '2026-10-14', arrears: id % 13 ? 100000000001 + id : 0,
      date: id % 17 ? '2026-0' + (1 + id % 9) + '-01 12:00:00' : 'invalid',
      money: id % 3 === 0 ? 'USD' : id % 3 === 1 ? '' : null, commission: id % 4 === 0 ? 'XOF' : id % 4 === 1 ? '' : 'NGN' };
    row.payload = JSON.stringify({ customerId: 900000 + id, obsoleteArrears: 999999, history: '历史付款'.repeat(8192) });
    insert.run(row.id, row.customer, row.customerId, row.key, row.rep, row.repKey, row.effective, row.deleted, row.arrears, row.date, row.money, row.commission, row.payload); input.push(row);
  }
  db.run('COMMIT');
  const accessPath = path.join(__dirname, '../src/store/ai-query-access.js');
  if (fs.existsSync(accessPath)) { const access = require(accessPath); access.ensure(db); access.ensure(db); db.run('DROP INDEX idx_ai_arrears_v1'); access.ensure(db); }
  const before = native.sqlRows(db, 'SELECT id,payload_json FROM sales_order ORDER BY id');
  const tablePage = Number(native.scalar(db, "SELECT rootpage FROM sqlite_master WHERE name='sales_order'"));
  let format = 2;
  const record = (kind, sql, params) => {
    const plan = native.sqlRows(db, 'EXPLAIN ' + sql, params);
    const tableCursors = plan.filter(op => op.opcode === 'OpenRead' && op.p2 === tablePage).map(op => op.p1);
    evidence.plans.push({ kind, sql, queryPlan: native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + sql, params),
      tableColumns: plan.filter(op => op.opcode === 'Column' && tableCursors.includes(op.p1)).map(op => op.p2) });
  };
  const helpers = { get format() { return format; }, currency: 'NGN', identity: { generation: 'fixture', sourceRevision: 7 },
    appendSalesRepScopeFilter(where, params, column, filters) {
      if (!Array.isArray(filters.__scopeSalesReps)) return;
      if (!filters.__scopeSalesReps.length) { where.push('0'); return; }
      const names = filters.__scopeSalesReps.map((value, index) => { params['$rep' + index] = value; return '$rep' + index; }); where.push(column + ' IN (' + names.join(',') + ')');
    },
    scalar(handle, sql, params, fallback) { record('count', sql, params); return native.scalar(handle, sql, params, fallback); },
    rows(handle, sql, params) { record('page', sql, params); return native.sqlRows(handle, sql, params); } };
  for (const scope of [null, ['rep-1'], []]) for (const page of [1, 2, 99]) {
    const grouped = new Map();
    for (const row of input) {
      if (!row.effective || row.deleted || row.arrears <= 0 || row.date.length < 10 || (scope && !scope.includes(row.repKey))) continue;
      const currency = row.money || row.commission || 'NGN', key = JSON.stringify([row.key, currency]);
      const previous = grouped.get(key);
      if (previous) { previous.orderCount++; previous.arrearsAmount += row.arrears; previous.oldestDate = [previous.oldestDate, row.date.slice(0, 10)].sort()[0]; }
      else grouped.set(key, { firstId: row.id, name: row.customer, sourceCustomerId: row.customerId, salesRep: row.rep, currencyCode: currency, orderCount: 1, oldestDate: row.date.slice(0, 10), arrearsAmount: row.arrears });
    }
    const all = [...grouped.values()].sort((a, b) => a.firstId - b.firstId), pageCount = Math.max(1, Math.ceil(all.length / 4)), actualPage = Math.min(page, pageCount);
    const actual = queries.queryArrears(db, { page, pageSize: 4, filters: scope ? { __scopeSalesReps: scope } : {} }, helpers);
    assert.equal(actual.total, all.length); assert.equal(actual.page, actualPage);
    assert.deepEqual(actual.rows, all.slice((actualPage - 1) * 4, actualPage * 4).map(({ firstId, ...row }) => row), 'Exact grouped amounts, currency fallback, representative order and trusted scope must use relational columns');
    evidence.cases.push({ scope, page, total: actual.total, rows: actual.rows.length });
  }
  for (const plan of evidence.plans) {
    assert.equal(plan.tableColumns.includes(12), false, 'No page or aggregation may read payload_json');
    if (plan.kind === 'count') assert.deepEqual(plan.tableColumns, [], 'The aggregate scans the narrow index without loading order/history table pages');
    else assert(plan.tableColumns.every(column => [1, 2, 4].includes(column)), 'Only the paged name/customer-id/representative metadata may visit order rows');
  }
  assert.deepEqual(native.sqlRows(db, 'SELECT id,payload_json FROM sales_order ORDER BY id'), before);
  db.run("UPDATE sales_order SET payload_json='not JSON' WHERE id=1");
  assert.doesNotThrow(() => queries.queryArrears(db, { page: 1, pageSize: 4 }, helpers), 'Compatibility JSON cannot determine an authoritative arrears page');
  const original = queries.queryArrears(db, { page: 1, pageSize: 200 }, helpers);
  db.run('BEGIN; UPDATE sales_order SET arrears_amount=arrears_amount+123 WHERE id=1; ROLLBACK;');
  assert.deepEqual(queries.queryArrears(db, { page: 1, pageSize: 200 }, helpers), original, 'Rollback restores the derived index and the aggregate together');
  evidence.passed = true;
  console.log('AI_ARREARS_ACCESS_PASS', JSON.stringify({ root, cases: evidence.cases.length, engine: process.argv.includes('--native') ? 'native' : 'builtin' }));
} catch (error) { evidence.passed = false; evidence.error = { message: error.message, stack: error.stack }; console.error(error.stack); process.exitCode = 1; }
finally { db.close(); fs.writeFileSync(path.join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n'); console.log('Evidence:', path.join(root, 'evidence.json')); }
