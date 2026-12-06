'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
const oracle = fs.readFileSync(path.join(__dirname, 'fixtures/scale-daily-sales-oracle.sql'), 'utf8');
try {
  db.exec(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,money_currency_code TEXT,financial_effective INTEGER,accounting_date TEXT,
    quantity INTEGER,order_amount INTEGER,payable_amount INTEGER,paid_amount INTEGER,arrears_amount INTEGER,deleted_at TEXT);
    CREATE TABLE financial_adjustment(order_id INTEGER,adjustment_date TEXT,order_amount INTEGER,payable_amount INTEGER,payload_json TEXT);
    CREATE TABLE order_payment(order_id INTEGER,pay_time TEXT,cash_amount INTEGER,recorded_action INTEGER,deleted_at TEXT);
    CREATE TABLE return_order(money_currency_code TEXT,return_date TEXT,deduction_amount INTEGER,quantity INTEGER,deleted_at TEXT);
    INSERT INTO sales_order VALUES
      (1,'NGN',1,'2019-03-02',12,35900000,35900000,35900000,0,'2026-10-14'),
      (2,'USD',1,'2026-10-14',2,1234,1000,1000,500,NULL),
      (3,'USD',1,'2026-10-14',5,0,0,0,0,'2026-10-15'),
      (4,'NGN',0,'2026-10-14',100,100000,100000,0,100000,NULL);
    INSERT INTO financial_adjustment VALUES
      (1,'2026-10-14',-35900000,-35900000,'{"adjustmentType":"order-delete"}'),
      (3,'2026-10-15',0,0,'{"adjustmentType":"order-delete"}');
    INSERT INTO order_payment VALUES
      (1,'2026-10-14 12:01:02',-12300,1,NULL),
      (1,'2026-10-14',100000,1,'2026-10-14'),
      (1,'2026-10-14',999999,0,NULL),
      (2,'2026-10-14',600,1,NULL),
      (2,'2026-10-13',400,1,NULL),
      (3,'2026-10-14',0,1,NULL);
    INSERT INTO return_order VALUES ('USD','2026-10-14',100,1,NULL),('NGN','2026-10-14',9999,1,'2026-10-14');`);
  const read = day => db.prepare(oracle).all(day).map(row => ({ ...row }));
  assert.deepEqual(read('2026-10-14'), [
    { currency: 'NGN', orderCount: -1, quantity: -12, orderMinor: -35900000, payableMinor: -35900000, paidMinor: -12300, arrearsMinor: 0, returnsMinor: 0, returnsQty: 0 },
    { currency: 'USD', orderCount: 2, quantity: 7, orderMinor: 1234, payableMinor: 1000, paidMinor: 600, arrearsMinor: 500, returnsMinor: 100, returnsQty: 1 }
  ]);
  assert.deepEqual(read('2019-03-02'), [
    { currency: 'NGN', orderCount: 1, quantity: 12, orderMinor: 35900000, payableMinor: 35900000, paidMinor: 0, arrearsMinor: 0, returnsMinor: 0, returnsQty: 0 }
  ], 'Later deletion does not erase the original dated order');
  assert.deepEqual(read('2026-10-15'), [
    { currency: 'USD', orderCount: -1, quantity: -5, orderMinor: 0, payableMinor: 0, paidMinor: 0, arrearsMinor: 0, returnsMinor: 0, returnsQty: 0 }
  ], 'Zero-value lifecycle actions still change counts');
} finally { db.close(); }

(async () => {
  const temporary = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'business-manager-oracle-test-'));
  const file = path.join(temporary, 'source.sqlite');
  const source = new DatabaseSync(file);
  try { source.exec('CREATE TABLE source(value INTEGER); INSERT INTO source VALUES(123),(456)'); } finally { source.close(); }
  const asyncSql = require('./fixtures/scale-oracle-worker.cjs').queryFixtureSql;
  assert.deepEqual(await asyncSql(file, 'SELECT SUM(value) AS amount FROM source'), [{ amount: 579 }]);
  await assert.rejects(asyncSql(file, 'DELETE FROM source'), /readonly|read.only/i);
  assert.deepEqual(await asyncSql(file, 'SELECT COUNT(*) AS count FROM source'), [{ count: 2 }]);
  await assert.rejects(asyncSql(path.join(temporary, 'missing.sqlite'), 'SELECT 1'));
  assert(!fs.existsSync(path.join(temporary, 'missing.sqlite')), 'Read verification cannot create a substitute database');
  const ui = require('./fixtures/scale-electron-ui.cjs'), scenarios = require('./fixtures/scale-ui-scenarios.cjs');
  const originalSnapshot = ui.tableSnapshot;
  try {
    for (const name of ['pending-first-page', 'pending-last-page', 'orders-hot-first-page', 'orders-hot-last-page']) {
      const first = name.endsWith('first-page'), hot = name.startsWith('orders-hot');
      const clicks = [], prepared = { pageNumber: first ? 1 : 8, total: 211, ...(hot ? { hotDay: '2026-10-14' } : {}),
        expected: [{ order_no: 'SO-ORACLE-1', customer: 'Alice', quantity: 2, order_amount: 1234 }] };
      const forbiddenSql = () => { throw new Error('Independent SQL must not run inside the user action timing window'); };
      const page = { locator(selector) { return { async click() { clicks.push(selector); }, async count() { return 0; }, getByRole(_role, options) { return { async click() { clicks.push(options.name); } }; } }; },
        async waitForFunction(_check, expected) { if (expected?.numbers) { assert.deepEqual(expected.numbers, ['SO-ORACLE-1']); assert.equal(expected.pageNumber, prepared.pageNumber); } } };
      ui.tableSnapshot = async () => ({ headers: ['订单编号', '客户名称', '商品数量', '订单金额'], rows: [['SO-ORACLE-1', 'Alice', '2', '₦ 12.34']] });
      const verify = await scenarios.runScenario({ page, pendingRows: forbiddenSql, pendingCount: forbiddenSql, sql: forbiddenSql }, name, prepared);
      assert.deepEqual(verify(), { page: prepared.pageNumber, total: 211, orderNumbers: ['SO-ORACLE-1'], ...(hot ? { hotDay: '2026-10-14' } : {}) });
      assert.deepEqual(clicks, [first ? '#refreshBtn' : '8']);
    }
  } finally { ui.tableSnapshot = originalSnapshot; }
  const currencyReads=[];
  try {
    const amounts={NGN:'₦ 12,345',USD:'$ 3.14'};
    const page={locator(selector){return{async click(){},async count(){return 0;},async innerText(){
      assert.equal(selector,'#stats');return 'NGN 金额汇总 · 1 条\n客户欠款 ₦ 12,345\nUSD 金额汇总 · 1 条\n客户欠款 $ 3.14';
    }};},async waitForFunction(_check,currency){if(currency)assert(Object.hasOwn(amounts,currency));},
      async evaluate(_read,currency){currencyReads.push(currency);return amounts[currency];}};
    ui.tableSnapshot=async()=>({headers:['币种','客户名称','总计欠款金额'],rows:[['NGN','Alice','₦ 12,345']]});
    const totals=[{currency:'NGN',amount:1234500},{currency:'USD',amount:314}];
    const verify=await scenarios.runScenario({page,customer:{name:'Alice'}},'customer-arrears',{expected:[totals[0]],totals});
    assert.deepEqual(verify().totals,totals);assert.deepEqual(currencyReads,['NGN','USD'],'Totals must use each currency amount control, independent of label/value line wrapping');
  } finally {ui.tableSnapshot=originalSnapshot;}
  console.log('SCALE_UI_ORACLES_PASS (dated source events, zero lifecycle counts, pending timing excludes independent SQL)');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
