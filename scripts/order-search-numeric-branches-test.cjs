'use strict';
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), vm = require('node:vm'), assert = require('node:assert/strict');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit'
  }); process.exit(child.status ?? 1);
}
if (!process.argv.includes('--native')) process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE = '1';
const shared = require('../src/shared/order-search'), moneySearch = require('../src/store/order-search-money');
const source = fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8'), start = source.indexOf('function appendOrderSearchFilter(');
const context = vm.createContext({ normalizeOrderSearch: shared.normalizeSearch, moneySearchTerm: shared.moneySearchTerm,
  likeParam: value => '%' + String(value).replace(/[\\%_]/g, char => '\\' + char) + '%',
  require: name => require(path.join(__dirname, '../src', name)) });
vm.runInContext(source.slice(start, source.indexOf('\nfunction appendDateRangeFilter(', start)), context);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'business-manager-numeric-search-'));
const db = require('../src/store/backup-native').openNativeDatabase(path.join(root, 'fixture.sqlite'));
const prepare = sql => { const statement = db.native.prepare(sql); statement.setAllowUnknownNamedParameters?.(true); return statement; };
let count = 0, failed;
// This oracle retains the complete previous text/numeric/displayed-money OR
// semantics independently of the production branch-selection helper.
function oracle(raw, currencySql) {
  const moneyTerm = shared.moneySearchTerm(raw), numberTerm = moneyTerm ?? raw;
  const textColumns = (columns, alias) => columns.map(name => alias + '.' + name + " LIKE $orderSearch ESCAPE '\\'");
  const numericColumns = (columns, alias) => columns.flatMap(name => {
    const expression = alias + '.' + name, result = ["CAST(" + expression + " AS TEXT) LIKE $orderNumberSearch ESCAPE '\\'"];
    if (currencySql && moneyTerm !== null) result.push(moneySearch.moneySearchSql(expression, currencySql) + " LIKE $orderNumberSearch ESCAPE '\\'");
    return result;
  });
  const parent = [...textColumns(['order_no', 'order_date', 'accounting_date', 'customer', 'sales_rep', 'status'], 'o'),
    ...numericColumns(['quantity', 'order_amount', 'payable_amount', 'paid_amount', 'arrears_amount'], 'o')];
  const children = [...textColumns(['item_name', 'size', 'color'], 'i'), ...numericColumns(['quantity', 'unit_price', 'amount'], 'i')];
  parent.push('EXISTS (SELECT 1 FROM sales_order_item i WHERE i.order_no=o.order_no AND (' + children.join(' OR ') + '))');
  return { sql: 'SELECT o.id FROM sales_order o WHERE (' + parent.join(' OR ') + ') ORDER BY o.id',
    params: { orderSearch: context.likeParam(raw), orderNumberSearch: context.likeParam(numberTerm) } };
}
try {
  db.run(fs.readFileSync(path.join(__dirname, '../database/schema-v2.sql'), 'utf8'));
  const insert = prepare(`INSERT INTO sales_order(id,order_no,order_date,accounting_date,customer,sales_rep,status,quantity,
    order_amount,payable_amount,paid_amount,arrears_amount,money_currency_code,commission_currency_code,payload_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const itemInsert = prepare('INSERT INTO sales_order_item(order_id,order_no,line_index,item_name,size,color,quantity,unit_price,amount,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?)');
  for (let id = 1; id <= 36; id++) {
    const code = ['NGN', 'USD', 'XOF'][id % 3], no = 'SO-20261015-' + String(id).padStart(5, '0');
    insert.run(id, no, '2026-10-15', '2026-11-15', id % 2 ? '客户甲 %_\\' : 'Second customer', 'Rep ' + id, '待收款', id,
      1000000 + id, 900000 + id, id % 4 ? 400000 : 0, id % 4 ? 500000 + id : 900000 + id, code, code, '{}');
    itemInsert.run(id, no, 0, id % 2 ? '历史商品 蓝色' : 'SO-reference %_\\', String(id), id % 2 ? 'BLUE' : '红色', id, 12345 + id, 24690 + id, '{}');
  }
  const terms = ['SO-20261015-00001', 'SO-', 'Second', '客户', '历史商品', '蓝色', 'BLUE', '红色', 'Rep 12', '2026-10',
    '%', '_', '\\', '1', '00001', '12', '0', '900004', '1000001', '$9000.04', 'USD 9,000.04', '9,000.04',
    'NGN 10,000.01', '123.46', '246.92', '+1', '-1', '1e+20', 'e', 'Inf', 'NaN', 'USD', '1,23', '1 2', '  客户  '];
  for (const currencySql of [null, 'o.money_currency_code']) for (const input of terms) {
    const raw = shared.normalizeSearch(input), where = [], params = {};
    context.appendOrderSearchFilter(where, params, input, 'o', currencySql);
    const sql = 'SELECT o.id FROM sales_order o WHERE ' + where[0] + ' ORDER BY o.id';
    const expected = oracle(raw, currencySql), actualBindings = Object.fromEntries(Object.entries(params).map(([name, value]) => [name.slice(1), value]));
    assert.deepEqual(prepare(sql).all(actualBindings).map(row => row.id), prepare(expected.sql).all(expected.params).map(row => row.id), input + ' under ' + currencySql);
    if (currencySql && shared.moneySearchTerm(raw) === null && !moneySearch.numericTextSearchMayMatch(raw)) {
      assert.equal(/CAST\(/.test(sql), false, 'No numeric conversion for an impossible term');
      assert.equal('orderNumberSearch' in actualBindings, false, 'No unused named parameter');
    } else assert((sql.match(/CAST\(/g) || []).length >= 8, 'Numeric and legacy searches retain all numeric branches');
    count++;
  }
} catch (error) { failed = error; }
finally { try { db.close(); } catch (error) { failed ||= error; } }
if (failed) { console.error(root, failed.stack); process.exitCode = 1; }
else console.log('ORDER_SEARCH_NUMERIC_BRANCHES_PASS (' + count + ' real SQL comparisons)');
