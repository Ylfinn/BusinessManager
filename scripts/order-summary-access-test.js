'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
if (process.argv.includes('--native') && !process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(result.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const native = require('../src/store/backup-native'), access = require('../src/store/order-summary-access');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-summary-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
try {
  db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
  // Use the old V2 database state, then exercise first/repeated setup and repair.
  db.run('DROP INDEX idx_order_summary_v1_active; DROP INDEX idx_order_summary_v1_trash; DROP INDEX idx_order_summary_v3_pending;');
  const insert = db.native.prepare(`INSERT INTO sales_order(id,order_no,order_date,accounting_date,financial_effective,
    customer,customer_key,sales_rep,sales_rep_key,quantity,order_amount,payable_amount,paid_amount,arrears_amount,
    status,collection_processed,deleted_at,money_currency_code,commission_currency_code,return_receivable_reduction,payload_json)
    VALUES(@id,@no,@date,@date,@effective,@customer,@customer,@rep,@rep,@quantity,@orderAmount,@payableAmount,@paidAmount,@arrearsAmount,
      @status,@processed,@deleted,@currency,@commissionCurrency,@reduction,@payload)`);
  const expected = [];
  db.run('BEGIN');
  for (let id = 1; id <= 36; id++) {
    const currency = ['NGN', 'USD', 'XOF'][id % 3];
    const row = { id, no: 'SUMMARY-' + id, date: id % 2 ? '2026-10-15' : '2024-12-31', effective: id % 4 === 0 ? 0 : 1,
      customer: id % 2 ? 'first customer' : 'second customer', rep: id % 2 ? 'first rep' : 'second rep', quantity: id,
      orderAmount: 1000000 + id, payableAmount: 900000 + id, paidAmount: id % 4 === 0 ? 0 : id % 4 === 1 ? 0 : 400000,
      status: id % 4 === 0 ? '待收款' : '已处理', processed: id % 4 === 0 ? 0 : 1, deleted: id % 9 === 0 ? '2026-10-16' : null,
      currency: id % 3 === 0 ? currency : id % 3 === 1 ? '' : null,
      commissionCurrency: currency, reduction: id % 5 === 0 ? 1000 : 0 };
    row.arrearsAmount = row.payableAmount - row.paidAmount - row.reduction;
    row.payload = JSON.stringify({ currencyCode: id % 3 === 0 ? 'USD' : id % 3 === 1 ? currency : undefined,
      preservedHistory: '历史付款和费率'.repeat(8192) });
    expected.push({ ...row, currency }); insert.run(row);
  }
  db.run('COMMIT');
  const unchanged = native.sqlRows(db, 'SELECT id,payload_json FROM sales_order ORDER BY id');
  access.ensure(db); access.ensure(db);
  assert.equal(native.scalar(db, "SELECT value FROM app_meta WHERE key='order_summary_access_version'"), String(access.VERSION));
  db.run('DROP INDEX idx_order_summary_v1_active'); access.ensure(db);
  assert.deepEqual(native.sqlRows(db, 'SELECT id,payload_json FROM sales_order ORDER BY id'), unchanged, 'Index setup must preserve all historical snapshots');
  const active = "(sales_order.deleted_at IS NULL OR sales_order.deleted_at='')";
  const cases = [
    ['orderManage', active + ' AND financial_effective=1', {}, row => !row.deleted && row.effective],
    ['orderManage', active + ' AND financial_effective=1 AND accounting_date >= $day AND accounting_date <= $end', { $day: '2026-10-15', $end: '2026-10-15 23:59:59' }, row => !row.deleted && row.effective && row.date === '2026-10-15'],
    ['orderMoney', active + ' AND financial_effective=0 AND collection_processed=0', {}, row => !row.deleted && !row.effective && !row.processed],
    ['arrearsOrder', active + ' AND financial_effective=1 AND arrears_amount>0', {}, row => !row.deleted && row.effective && row.arrearsAmount > 0],
    ['orderManage', active + ' AND financial_effective=1 AND customer_key=$customer', { $customer: 'first customer' }, row => !row.deleted && row.effective && row.customer === 'first customer'],
    ['orderManage', active + ' AND financial_effective=1 AND sales_rep_key IN ($rep)', { $rep: 'second rep' }, row => !row.deleted && row.effective && row.rep === 'second rep'],
    ['orderManage', active + ' AND financial_effective=1 AND 1=0', {}, () => false],
    ['mobileOrders', active + ' AND customer LIKE $customer AND order_date <= $end', { $customer: '%second%', $end: '2025-01-01' }, row => !row.deleted && row.customer.includes('second') && row.date <= '2025-01-01'],
    ['orderTrash', "(sales_order.deleted_at IS NOT NULL AND sales_order.deleted_at<>'') AND deleted_at >= $day", { $day: '2026-10-16' }, row => !!row.deleted]
  ];
  const tablePage = Number(native.scalar(db, "SELECT rootpage FROM sqlite_master WHERE type='table' AND name='sales_order'"));
  const pendingQuery = `SELECT sales_order.id,sales_order.order_date AS page_date FROM sales_order INDEXED BY ${require('../src/store/order-access-paths').pageIndexFor('orderMoney')}
    WHERE ${active} AND financial_effective=0 AND collection_processed=0
      AND (customer LIKE $term OR order_no LIKE $term OR accounting_date LIKE $term OR CAST(order_amount AS TEXT) LIKE $term)
    ORDER BY order_date,id LIMIT 30`;
  const pendingParams = { $term: '%second%' };
  assert.deepEqual(native.sqlRows(db, pendingQuery, pendingParams), expected.filter(row => !row.deleted && !row.effective && row.customer.includes('second'))
    .sort((a,b) => a.date.localeCompare(b.date) || a.id-b.id).map(row => ({ id: row.id, page_date: row.date })));
  const pendingPlan = native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + pendingQuery, pendingParams);
  assert(!pendingPlan.some(row => row.detail.includes('TEMP B-TREE')), 'An ordered pending page must not sort all matching history');
  const pendingVm = native.sqlRows(db, 'EXPLAIN ' + pendingQuery, pendingParams);
  const pendingTableCursors = pendingVm.filter(row => row.opcode==='OpenRead' && Number(row.p2)===tablePage).map(row => row.p1);
  assert(!pendingVm.some(row => row.opcode==='Column' && pendingTableCursors.includes(row.p1)), 'Search filters must stay on the narrow page index');
  for (const [module, condition, params, select] of cases) {
    const sql = access.summarySql(module, 'WHERE ' + condition);
    const actual = native.sqlRows(db, sql, params);
    const old = native.sqlRows(db, sql.replace('INDEXED BY ' + access.indexFor(module), 'NOT INDEXED'), params);
    assert.deepEqual(actual, old, 'Original currency fallback/aggregation must stay exact: ' + module + condition);
    const groups = new Map();
    for (const row of expected.filter(select)) {
      const group = groups.get(row.currency) || { currencyCode: row.currency, total: 0, quantity: 0, orderAmount: 0, payableAmount: 0, paidAmount: 0, arrearsAmount: 0, receivableReduction: 0 };
      group.total++; group.quantity += row.quantity;
      for (const field of ['orderAmount', 'payableAmount', 'paidAmount', 'arrearsAmount']) group[field] += row[field];
      group.receivableReduction += row.reduction; groups.set(row.currency, group);
    }
    assert.deepEqual(actual, [...groups.values()].sort((a, b) => a.currencyCode.localeCompare(b.currencyCode)), 'Independent relational oracle: ' + module + condition);
    for (const query of [sql, `SELECT COUNT(*) AS total FROM sales_order INDEXED BY ${access.indexFor(module)} WHERE ${condition}`]) {
      if (module === 'orderMoney') {
        const plan = native.sqlRows(db, 'EXPLAIN QUERY PLAN ' + query, params);
        assert(plan.some(row => row.detail.includes('idx_order_summary_v3_pending')), 'Pending counts and sums must use the existing pending partial index');
      }
      const vm = native.sqlRows(db, 'EXPLAIN ' + query, params);
      const cursors = vm.filter(op => op.opcode === 'OpenRead' && Number(op.p2) === tablePage).map(op => op.p1);
      if (vm.some(op => op.opcode === 'Column' && cursors.includes(op.p1))) {
        fs.writeFileSync(path.join(root, 'failed-query.json'), JSON.stringify({ query, vm }, null, 2));
        console.error(JSON.stringify({ root, query, tableColumns: vm.filter(op => op.opcode === 'Column' && cursors.includes(op.p1)) }));
      }
      assert(!vm.some(op => op.opcode === 'Column' && cursors.includes(op.p1)), 'Counts and sums must not read order/history pages: ' + module + condition);
    }
  }
  // Build the actual store search predicate, including accounting_date and item EXISTS.
  const searchSource = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8');
  const searchStart = searchSource.indexOf('function appendOrderSearchFilter(');
  const searchEnd = searchSource.indexOf('\nfunction appendDateRangeFilter(', searchStart);
  assert(searchStart >= 0 && searchEnd > searchStart);
  const searchHelpers = require('../src/shared/order-search');
  const searchContext = require('node:vm').createContext({
    normalizeOrderSearch: searchHelpers.normalizeSearch, moneySearchTerm: searchHelpers.moneySearchTerm,
    likeParam: value => '%' + String(value).replace(/[\\%_]/g, character => '\\' + character) + '%',
    require: name => { assert.equal(name, './store/order-search-money'); return require('../src/store/order-search-money'); }
  });
  require('node:vm').runInContext(searchSource.slice(searchStart, searchEnd), searchContext);
  const searchedCases = ['second', 'SUMMARY-4', '$9000.04', '%', '_'];
  for (const term of searchedCases) {
    const predicates = [], bindings = {};
    const currencySql = access.CURRENCY_SQL.replace(/\b(money_currency_code|commission_currency_code|payload_json)\b/g, 'sales_order.$1');
    searchContext.appendOrderSearchFilter(predicates, bindings, term, 'sales_order', currencySql);
    const condition = active + ' AND financial_effective=0 AND collection_processed=0 AND ' + predicates[0];
    const searchedSql = access.summarySql('orderMoney', 'WHERE ' + condition);
    assert.deepEqual(native.sqlRows(db, searchedSql, bindings), native.sqlRows(db, searchedSql.replace('INDEXED BY ' + access.indexFor('orderMoney'), 'NOT INDEXED'), bindings), 'Search totals stay exact: ' + term);
    for (const query of [searchedSql, 'SELECT COUNT(*) AS total FROM sales_order INDEXED BY ' + access.indexFor('orderMoney') + ' WHERE ' + condition]) {
      const bytecode = native.sqlRows(db, 'EXPLAIN ' + query, bindings);
      const cursors = bytecode.filter(op => op.opcode === 'OpenRead' && Number(op.p2) === tablePage).map(op => op.p1);
      assert(!bytecode.some(op => op.opcode === 'Column' && cursors.includes(op.p1)), 'Actual searched summary/count must not read order payload pages: ' + term);
    }
  }
  const before = native.sqlRows(db, access.summarySql('orderManage', 'WHERE ' + active + ' AND financial_effective=1'));
  db.run('BEGIN; UPDATE sales_order SET paid_amount=paid_amount+123,arrears_amount=arrears_amount-123 WHERE id=1; ROLLBACK;');
  assert.deepEqual(native.sqlRows(db, access.summarySql('orderManage', 'WHERE ' + active + ' AND financial_effective=1')), before, 'Rolling back the action also rolls back its summary index');
  db.run('UPDATE sales_order SET paid_amount=paid_amount+123,arrears_amount=arrears_amount-123 WHERE id=1');
  const after = native.sqlRows(db, access.summarySql('orderManage', 'WHERE ' + active + ' AND financial_effective=1'));
  assert.equal(after.find(row => row.currencyCode === 'USD').paidAmount, before.find(row => row.currencyCode === 'USD').paidAmount + 123);
  assert.equal(after.find(row => row.currencyCode === 'USD').arrearsAmount, before.find(row => row.currencyCode === 'USD').arrearsAmount - 123);
  assert.deepEqual(native.sqlRows(db, 'SELECT id,payload_json FROM sales_order ORDER BY id'), unchanged);
  console.log('ORDER_SUMMARY_ACCESS_PASS', JSON.stringify({ root, cases: cases.length, searchedCases: searchedCases.length, engine: process.argv.includes('--native') ? 'native' : 'builtin' }));
} finally { db.close(); }
