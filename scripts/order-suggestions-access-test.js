'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-suggestions-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
const source = fs.readFileSync(require.resolve('../src/store'), 'utf8');
const start = source.indexOf('function suggestionTableForModule('), end = source.indexOf('\nfunction listPayloadTableFromDb', start);
const queries = [];
const context = { DB_PAYLOAD_LIST_TABLES: {}, DB_SUGGESTION_FIELD_COLUMNS: { sales_order: { orderNo: ['order_no'], customer: ['customer'], salesRep: ['sales_rep'], status: ['status'] } },
  text: value => String(value ?? ''), number: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
  moneyFormatVersion: () => 2, dbScalar: native.scalar,
  require: module => { assert.equal(module, './store/order-summary-access'); return require('../src/store/order-summary-access'); },
  likeParam: value => '%' + String(value).replace(/[\\%_]/g, char => '\\' + char) + '%',
  appendSalesRepScopeFilter(where, params, column, filters) {
    if (!Array.isArray(filters.__scopeSalesReps)) return;
    if (!filters.__scopeSalesReps.length) { where.push('1=0'); return; }
    params.$scope = filters.__scopeSalesReps[0].toLowerCase(); where.push('LOWER(TRIM(' + column + '))=$scope');
  },
  sqlRows(handle, sql, values) { queries.push({ sql, values }); return native.sqlRows(handle, sql, values); }
};
vm.createContext(context); vm.runInContext(source.slice(start, end), context);
try {
  db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
  db.run('BEGIN');
  const insert = db.native.prepare(`INSERT INTO sales_order(id,order_no,order_date,accounting_date,financial_effective,collection_processed,
    customer,customer_key,sales_rep,sales_rep_key,order_amount,payable_amount,paid_amount,arrears_amount,quantity,status,deleted_at,money_currency_code,payload_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (let id = 1; id <= 240; id++) insert.run(id, 'SO-' + String(id).padStart(5, '0'), '2026-10-14', '2026-10-14', id % 3 ? 1 : 0, id % 3 ? 1 : 0,
    'Customer ' + id % 9, 'customer ' + id % 9, 'Rep ' + id % 2, 'rep ' + id % 2, 1000, 1000, 500, 500, 1,
    id % 3 ? '已结清' : '待收款', id % 13 ? null : '2026-10-15', 'NGN', JSON.stringify({ history: '宽订单付款历史'.repeat(1024) }));
  db.run('COMMIT');
  const rootpage = Number(native.scalar(db, "SELECT rootpage FROM sqlite_master WHERE name='sales_order'"));
  const result = [];
  for (const module of ['orderManage', 'orderMoney', 'arrearsOrder']) for (const scope of [null, ['Rep 1'], []]) {
    for (const [field, keyword] of [['orderNo',''], ['orderNo','SO-'], ['orderNo','0001'], ['customer',''], ['salesRep','Rep']]) {
      queries.length = 0;
      const actual = context.listSuggestionsFromDb(db, module, { suggest: true, suggestionFields: [field], keyword, pageSize: 80, filters: scope ? { __scopeSalesReps: scope } : {} });
      const column = { orderNo: 'order_no', customer: 'customer', salesRep: 'sales_rep' }[field];
      const where = ["(deleted_at IS NULL OR deleted_at='')", module === 'orderMoney' ? 'financial_effective=0 AND collection_processed=0' : 'financial_effective=1'];
      if (module === 'arrearsOrder') where.push('arrears_amount>0');
      if (scope) where.push(scope.length ? "sales_rep='Rep 1'" : '1=0');
      const expected = native.sqlRows(db, `SELECT DISTINCT TRIM(${column}) AS value FROM sales_order NOT INDEXED WHERE ${where.join(' AND ')}
        AND ${column} LIKE $keyword ORDER BY value COLLATE NOCASE LIMIT 80`, { $keyword: '%' + keyword + '%' }).map(row => row.value);
      assert.deepEqual(Array.from(actual.suggestions), expected, 'Suggestion values/scope must match independent source SQL');
      for (const query of queries) {
        const plan = native.sqlRows(db, 'EXPLAIN ' + query.sql, query.values);
        const tableCursors = plan.filter(op => op.opcode === 'OpenRead' && Number(op.p2) === rootpage).map(op => op.p1);
        const fullColumns = plan.filter(op => op.opcode === 'Column' && tableCursors.includes(op.p1));
        if (fullColumns.length) fs.writeFileSync(path.join(root, 'failure.json'), JSON.stringify({ module, scope, field, keyword, ...query, queryPlan: native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + query.sql, query.values), fullColumns }, null, 2));
        assert.equal(fullColumns.length, 0, 'Typing/focusing an order filter must not scan wide order histories: ' + module + '/' + field + '/' + keyword);
      }
      result.push({ module, scope, field, keyword, suggestions: actual.suggestions.length });
    }
  }
  console.log('ORDER_SUGGESTIONS_ACCESS_PASS', JSON.stringify({ root, cases: result.length }));
} finally { db.close(); }
