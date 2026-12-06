'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const vm = require('node:vm'), crypto = require('node:crypto'), { createRequire } = require('node:module');
const useNative = process.argv.includes('--native');
if (useNative && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(child.status ?? 1);
}
if (!useNative) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const repo = path.resolve(__dirname, '..'), native = require('../src/store/backup-native');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-order-count-independent-'));
const db = native.openNativeDatabase(path.join(root, 'fixture.sqlite'));
const bytes = fs.readFileSync(path.join(repo, 'src/store.js')), source = bytes.toString('utf8');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const extract = name => { const match = source.match(new RegExp('function ' + name + '\\([^]*?\\r?\\n\\}')); assert(match, name); return match[0]; };
const sourceNames = ['text', 'number', 'booleanFilterValue', 'parsePayloadJson', 'clampPage', 'clampPageSize',
  'likeParam', 'appendLikeFilter', 'appendNormalizedKeyFilter', 'appendSalesRepScopeFilter', 'hasSalesRepScopeFilter',
  'appendOrderSearchFilter', 'appendDateRangeFilter', 'appendMobileOrderActorFilter', 'returnSalesBaseSql', 'listOrdersFromDb'];
const srcRequire = createRequire(path.join(repo, 'src/store.js'));
let version = 2, revision = 1, calls = [];
const summaryStub = {
  DESKTOP_MODULES: new Set(['orderManage', 'orderMoney', 'orderTrash', 'arrearsOrder']),
  readOrderListSummaries: (_db, keys) => keys.map(key => JSON.parse(native.sqlRows(db,
    'SELECT payload_json FROM sales_order WHERE id=$id', { $id: key.id })[0].payload_json))
};
const context = {
  require: name => name === './store/order-list-summary' ? summaryStub : srcRequire(name),
  recognizedReturnsSql: require('../src/store/financial-events').recognizedReturnsSql,
  moneyFormatVersion: () => version, moneyContext: require('../src/shared/money').moneyContext,
  checkedMinor: require('../src/shared/money').checkedMinor,
  normalizeOrderSearch: require('../src/shared/order-search').normalizeSearch,
  moneySearchTerm: require('../src/shared/order-search').moneySearchTerm,
  sqlRows: (_db, sql, params = {}) => { calls.push({ sql, params: { ...params } }); return native.sqlRows(db, sql, params); },
  dbScalar: (_db, sql, params = {}, fallback = 0) => native.scalar(db, sql, params, fallback),
  currentStatsCacheSignature: () => `${root}:${revision}`, financeDefaultCurrencyFromDb: () => 'NGN',
  tableColumnNames: () => [], hydrateOrderReturnAccount: (_db, row) => row, console, Buffer
};
vm.createContext(context); vm.runInContext(sourceNames.map(extract).join('\n'), context);
const currency = row => row.currency || row.snapshotCurrency || row.commissionCurrency || null;
const row = (id, kind, code, customer, rep, date, accounting, paid = 0, deleted = null, snapshotCurrency = null, commissionCurrency = code) => ({
  id, kind, currency: code, customer, rep, date, accounting, paid, deleted, snapshotCurrency, commissionCurrency,
  no: id === 9 ? 'P%_9' : 'COUNT-' + id, quantity: id % 3 + 1, amount: 10000 + id * 100, arrears: 10000 + id * 100 - paid
});
const records = [
  row(1, 'pending', 'NGN', 'A', 'A', '2026-10-31T23:59:59.999Z', ''),
  row(2, 'pending', 'USD', 'B', 'B', '2026-11-01 00:00:00', '', 0, null, 'NGN'),
  row(3, 'pending', '', 'A', 'A', '2026-11-01', '', 0, null, 'USD', 'NGN'),
  row(4, 'pending', null, 'B', 'B', '2026-11-02', '', 0, null, null, 'XOF'),
  row(5, 'effective', 'NGN', 'A', 'A', '2026-10-31', '2026-11-01T00:00:00.000Z'),
  row(6, 'effective', 'USD', 'B', 'B', '2026-11-01', '2026-11-02', 3000),
  row(7, 'effective', 'USD', 'A', 'A', '2026-10-30', '2026-11-01', 10700),
  row(8, 'effective', 'NGN', 'A', 'A', '2026-10-01', '2026-10-02', 0, '2026-11-01T01:00:00.000Z'),
  row(9, 'pending', null, 'A', 'A', '2026-11-03', '', 0, null, null, null),
  row(10, 'effective', 'XOF', 'B', 'B', '2026-10-20', '2026-11-02', 3000),
  row(11, 'pending', 'NGN', 'B', 'B', '2026-10-31 23:59:59.999', ''),
  row(12, 'pending', 'NGN', 'A', 'A', '2026-11-03', '', 0, '')
];
const report = { kind: 'independent-full-list-function-small-sqlite-regression', root, engine: useNative ? 'native' : 'builtin',
  sourceSha256: sha(bytes), functionSha256: sha(Buffer.from(extract('listOrdersFromDb'))), cases: [],
  limitation: 'The actual list/filter/page-key and summary SQL run on SQLite. Row hydration, money-format metadata and revision signature are supplied test boundaries; main-process session authorization and real GUI are not asserted.' };
try {
  db.run(fs.readFileSync(path.join(repo, 'database/schema-v2.sql'), 'utf8'));
  for (const suffix of ['A', 'B']) db.run('INSERT INTO customer(id,name,name_key,sales_rep,sales_rep_key,payload_json) VALUES($id,$name,$key,$rep,$repKey,$payload)', {
    $id: suffix === 'A' ? 1 : 2, $name: 'Buyer ' + suffix, $key: 'buyer ' + suffix.toLowerCase(), $rep: 'Rep ' + suffix, $repKey: 'rep ' + suffix.toLowerCase(), $payload: '{}'
  });
  for (const entry of records) db.run(`INSERT INTO sales_order(id,order_no,order_date,accounting_date,customer,customer_key,sales_rep,sales_rep_key,
    quantity,order_amount,payable_amount,paid_amount,arrears_amount,status,financial_effective,collection_processed,deleted_at,
    money_currency_code,commission_currency_code,return_receivable_reduction,payload_json)
    VALUES($id,$no,$date,$accounting,$customer,$customerKey,$rep,$repKey,$quantity,$amount,$amount,$paid,$arrears,$status,$effective,$effective,
      $deleted,$currency,$commissionCurrency,0,$payload)`, {
    $id: entry.id, $no: entry.no, $date: entry.date, $accounting: entry.accounting, $customer: 'Buyer ' + entry.customer,
    $customerKey: 'buyer ' + entry.customer.toLowerCase(), $rep: 'Rep ' + entry.rep, $repKey: 'rep ' + entry.rep.toLowerCase(),
    $quantity: entry.quantity, $amount: entry.amount, $paid: entry.paid, $arrears: entry.arrears, $status: entry.kind === 'pending' ? '待收款' : '已处理',
    $effective: entry.kind === 'pending' ? 0 : 1, $deleted: entry.deleted, $currency: entry.currency,
    $commissionCurrency: entry.commissionCurrency,
    $payload: JSON.stringify({ id: entry.id, orderNo: entry.no, currencyCode: entry.snapshotCurrency, date: entry.date,
      accountingDate: entry.accounting, historicalName: '历史中文快照', customer: 'Buyer ' + entry.customer })
  });
  // Repeated matching child lines must never multiply the parent count.
  for (const id of [1, 3]) for (let line = 1; line <= 3; line++) db.run(`INSERT INTO sales_order_item(order_id,order_no,line_index,line_id,item_name,
    quantity,unit_price,amount,payload_json) VALUES($id,$no,$line,$lineId,$name,1,10000,10000,'{}')`, {
    $id: id, $no: records.find(entry => entry.id === id).no, $line: line, $lineId: 'LINE-' + id + '-' + line, $name: '重复匹配产品'
  });
  require('../src/store/order-access-paths').ensure(db); require('../src/store/order-summary-access').ensure(db);
  const original = native.sqlRows(db, 'SELECT id,order_no,payload_json FROM sales_order ORDER BY id');
  const active = entry => !entry.deleted;
  const pending = entry => active(entry) && entry.kind === 'pending';
  const financial = entry => active(entry) && entry.kind === 'effective';
  const cases = [
    ['pending-all', 'orderMoney', {}, pending],
    ['pending-NGN', 'orderMoney', { currencyCode: 'NGN' }, entry => pending(entry) && currency(entry) === 'NGN'],
    ['pending-USD-fallback', 'orderMoney', { currencyCode: 'USD' }, entry => pending(entry) && currency(entry) === 'USD'],
    ['pending-XOF-fallback', 'orderMoney', { currencyCode: 'XOF' }, entry => pending(entry) && currency(entry) === 'XOF'],
    ['pending-scope-A-normalized', 'orderMoney', { __scopeSalesReps: [' REP A ', 'rep a', ''] }, entry => pending(entry) && entry.rep === 'A'],
    ['pending-empty-scope', 'orderMoney', { __scopeSalesReps: [] }, () => false],
    ['conflicting-rep-cannot-widen', 'orderMoney', { __scopeSalesReps: ['rep a'], exactSalesRep: 'Rep B' }, () => false],
    ['pending-end-millisecond', 'orderMoney', { startDate: '2026-10-31', endDate: '2026-10-31' }, entry => pending(entry) && entry.date.startsWith('2026-10-31')],
    ['pending-next-month', 'orderMoney', { month: '2026-11' }, entry => pending(entry) && entry.date.startsWith('2026-11')],
    ['pending-repeated-child-search', 'orderMoney', { search: '重复匹配产品' }, entry => entry.id === 1 || entry.id === 3],
    ['pending-literal-wildcards', 'orderMoney', { orderNo: '%_' }, entry => entry.id === 9],
    ['pending-no-search-result', 'orderMoney', { search: 'NO_MATCHING_COUNT_WORD' }, () => false],
    ['financial-zero-included', 'orderManage', {}, financial],
    ['financial-accounting-date', 'orderManage', { startDate: '2026-11-01', endDate: '2026-11-01' }, entry => financial(entry) && entry.accounting.startsWith('2026-11-01')],
    ['financial-full-paid', 'orderManage', { hasArrears: 'no' }, entry => financial(entry) && entry.arrears === 0],
    ['financial-USD', 'orderManage', { currencyCode: 'USD' }, entry => financial(entry) && currency(entry) === 'USD'],
    ['financial-scope-A', 'orderManage', { __scopeSalesReps: ['rep a'] }, entry => financial(entry) && entry.rep === 'A'],
    ['arrears-zero-collection', 'arrearsOrder', {}, entry => financial(entry) && entry.arrears > 0],
    ['trash-date', 'orderTrash', { startDate: '2026-11-01', endDate: '2026-11-01' }, entry => !!entry.deleted],
    ['mobile-customer-A', 'mobileOrders', {}, entry => active(entry) && entry.customer === 'A', { type: 'customer', name: 'Buyer A' }],
    ['mobile-empty-user-scope', 'mobileOrders', {}, () => false, { type: 'user', salesRepScope: [], capabilities: { canViewOrders: true } }],
    ['mobile-seller-A', 'mobileOrders', {}, entry => active(entry) && entry.rep === 'A', { type: 'salesRep', name: 'Rep A' }],
    ['V1-financial-count-branch', 'orderManage', {}, financial, undefined, 1],
    ['V1-mobile-count-branch', 'mobileOrders', {}, entry => active(entry) && entry.customer === 'A', { type: 'customer', name: 'Buyer A' }, 1]
  ];
  function verify(name, module, filters, accepts, actor, format = 2) {
    version = format;
    const descending = ['mobileOrders', 'orderTrash'].includes(module), field = module === 'orderTrash' ? 'deleted'
      : ['orderMoney', 'mobileOrders'].includes(module) ? 'date' : 'accounting';
    const expected = records.filter(accepts).sort((a, b) => ((a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : a.id - b.id) * (descending ? -1 : 1)));
    const pageCount = Math.max(1, Math.ceil(expected.length / 2)), seen = [];
    for (let page = 1; page <= pageCount + 1; page++) {
      calls = [];
      const result = context.listOrdersFromDb(db, module, { filters, actor, page: page === pageCount + 1 ? 999 : page, pageSize: 2, summaryOnly: true });
      assert.equal(result.total, expected.length, name); assert.equal(result.summary.total, expected.length, name);
      assert.equal(result.pageCount, pageCount, name); assert.equal(result.page, Math.min(page, pageCount), name);
      const offset = (result.page - 1) * 2, actualIds = Array.from(result.rows, value => value.id);
      assert.deepEqual(actualIds, expected.slice(offset, offset + 2).map(value => value.id), name + ': exact bounded page');
      if (page <= pageCount) seen.push(...actualIds);
      const grouped = calls.filter(call => call.sql.includes('WITH matched_orders AS MATERIALIZED'));
      const ungrouped = calls.filter(call => /^\s*SELECT COUNT\(\*\) AS total/.test(call.sql));
      if (format === 2 && module !== 'mobileOrders') {
        assert.equal(grouped.length, 1, name + ': one currency/count aggregation');
        assert.equal(ungrouped.length, 0, name + ': no duplicate COUNT traversal');
        const groups = new Map();
        for (const entry of expected) {
          const code = currency(entry), group = groups.get(code) || { total: 0, paid: 0, arrears: 0 };
          group.total++; group.paid += entry.paid; group.arrears += entry.arrears; groups.set(code, group);
        }
        assert.equal(result.summary.byCurrency.length, groups.size, name);
        for (const group of result.summary.byCurrency) {
          assert.equal(group.total, groups.get(group.currencyCode).total, name);
          assert.equal(group.paidAmount, groups.get(group.currencyCode).paid, name);
          assert.equal(group.arrearsAmount, groups.get(group.currencyCode).arrears, name);
        }
      } else {
        assert.equal(grouped.length, 0, name + ': original V1/mobile count branch');
        assert.equal(ungrouped.length, 1, name + ': one original count query');
        if (format === 2) assert.equal(result.summary.byCurrency, undefined, name + ': mobile early-return shape');
      }
    }
    assert.deepEqual(seen, expected.map(entry => entry.id), name + ': no omissions or duplicate parents');
    report.cases.push({ name, passed: true, format, total: expected.length, pages: pageCount });
  }
  for (const args of cases) verify(...args);
  version = 2;
  const before = context.listOrdersFromDb(db, 'orderMoney', { page: 1, pageSize: 2, summaryOnly: true });
  db.run('BEGIN; UPDATE sales_order SET deleted_at=\'2026-11-07\' WHERE id=1; ROLLBACK;');
  assert.equal(context.listOrdersFromDb(db, 'orderMoney', { page: 1, pageSize: 2, summaryOnly: true }).total, before.total, 'Rollback keeps indexed parent counts');
  db.run('UPDATE sales_order SET deleted_at=\'2026-11-07\' WHERE id=1'); records[0].deleted = '2026-11-07'; revision++;
  verify('new-revision-excludes-deleted-parent', 'orderMoney', {}, pending);
  assert.deepEqual(native.sqlRows(db, 'SELECT id,order_no,payload_json FROM sales_order ORDER BY id'), original, 'Index/count changes preserve business numbers and Chinese snapshots');
  report.passed = true; report.fixtureParents = records.length;
  report.sourceSha256After = sha(fs.readFileSync(path.join(repo, 'src/store.js')));
  report.sourceChangedDuringRun = report.sourceSha256After !== report.sourceSha256;
  const resultFile = path.join(root, 'result.json'); fs.writeFileSync(resultFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
  const resultArg = process.argv.find(value => value.startsWith('--result='));
  if (resultArg) fs.writeFileSync(path.resolve(resultArg.slice('--result='.length)), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('ORDER_COUNT_REUSE_INDEPENDENT_PASS', JSON.stringify({ root, engine: report.engine, cases: report.cases.length, sourceChangedDuringRun: report.sourceChangedDuringRun }));
} catch (error) {
  report.passed = false; report.failure = error.stack;
  fs.writeFileSync(path.join(root, 'failed-result.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.error(root, error.stack); process.exitCode = 1;
} finally { db.close(); require('../src/store/order-page-keys').clear(); }
