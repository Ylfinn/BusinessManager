'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
if (process.argv.includes('--native') && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const { moneySearchTerm, normalizeSearch } = require('../src/shared/order-search');
const source = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8');
const start = source.indexOf('function appendOrderSearchFilter('), end = source.indexOf('\nfunction appendDateRangeFilter(', start);
assert(start >= 0 && end > start);
const context = vm.createContext({ normalizeOrderSearch: normalizeSearch, moneySearchTerm,
  require: name => { assert.equal(name, './store/order-search-money'); return require('../src/store/order-search-money'); },
  likeParam: value => '%' + String(value).replace(/[\\%_]/g, character => '\\' + character) + '%' });
vm.runInContext(source.slice(start, end), context);
const Database = process.argv.includes('--native') ? require('../vendor/native-sqlite/node_modules/better-sqlite3') : require('node:sqlite').DatabaseSync;
const db = new Database(':memory:');
const currencySql = require('../src/store/order-summary-access').CURRENCY_SQL.replace(/\b(money_currency_code|commission_currency_code|payload_json)\b/g, 'sales_order.$1');
const checks = [];
try {
  db.exec(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_no TEXT,order_date TEXT,accounting_date TEXT,customer TEXT,sales_rep TEXT,status TEXT,
    quantity INTEGER,order_amount INTEGER,payable_amount INTEGER,paid_amount INTEGER,arrears_amount INTEGER,money_currency_code TEXT,commission_currency_code TEXT,payload_json TEXT);
    CREATE TABLE sales_order_item(order_no TEXT,item_name TEXT,size TEXT,color TEXT,quantity INTEGER,unit_price INTEGER,amount INTEGER,money_currency_code TEXT,payload_json TEXT);`);
  const insert = db.prepare('INSERT INTO sales_order VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const [id, amount, currency] of [[1, Number.MAX_SAFE_INTEGER, 'USD'], [2, Number.MAX_SAFE_INTEGER - 1, 'USD'], [3, 1234, 'USD'], [4, 1234, 'XOF']]) {
    insert.run(id, 'EXACT-' + id, '2026-11-07', '2026-11-07', 'Customer', 'Rep', '待收款', 1, amount, amount, 0, amount, currency, currency, '{}');
  }
  db.prepare('INSERT INTO sales_order_item VALUES(?,?,?,?,?,?,?,?,?)').run('EXACT-3', 'Historical item', 'S', 'BLUE', 1, 5678, 5678, 'XOF', '{"currencyCode":"XOF"}');
  const query = (search, currency, v2 = true) => {
    const where = [], params = {};
    context.appendOrderSearchFilter(where, params, search, 'sales_order', v2 ? currencySql : null);
    where.push('sales_order.money_currency_code=$currency'); params.$currency = currency;
    const statement = db.prepare('SELECT order_no FROM sales_order WHERE ' + where.join(' AND ') + ' ORDER BY id');
    statement.setAllowUnknownNamedParameters?.(true);
    const bindings = Object.fromEntries(Object.entries(params).map(([key, value]) => [key.replace(/^[$:@]/, ''), value]));
    return statement.all(bindings).map(row => row.order_no);
  };
  // Numeric search has always trimmed trailing zeroes and used LIKE. Keep that
  // partial matching behavior while preserving non-zero historical cents.
  for (const [search, currency, expected] of [['$90,071,992,547,409.91', 'USD', ['EXACT-1']], ['$90,071,992,547,409.90', 'USD', ['EXACT-1', 'EXACT-2']],
    ['$12.34', 'USD', ['EXACT-3']], ['$56.78', 'USD', ['EXACT-3']], ['1,234', 'XOF', ['EXACT-4']], ['EXACT-3', 'USD', ['EXACT-3']],
    ['%', 'USD', []], ['_', 'USD', []]]) {
    assert.deepEqual(query(search, currency), expected, 'Search displayed amounts with existing partial matching and the trusted currency filter: ' + search);
    checks.push(search);
  }
  assert.deepEqual(query('1234', 'USD', false), ['EXACT-3'], 'Keep the legacy raw numeric search path');
  console.log(JSON.stringify({ success: true, checks: checks.length + 1, engine: process.argv.includes('--native') ? 'native' : 'builtin', cases: checks }));
} finally { db.close(); }
