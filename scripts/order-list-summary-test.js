'use strict';
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { readOrderListSummaries, REASON_PREVIEW_LENGTH } = require('../src/store/order-list-summary');
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE sales_order(id INTEGER PRIMARY KEY,order_no TEXT,order_date TEXT,accounting_date TEXT,customer TEXT,customer_id INTEGER,
  sales_rep TEXT,quantity INTEGER,order_amount INTEGER,payable_amount INTEGER,paid_amount INTEGER,arrears_amount INTEGER,status TEXT,
  financial_effective INTEGER,collection_processed INTEGER,return_receivable_reduction INTEGER,money_currency_code TEXT,commission_currency_code TEXT,
  pricing_version INTEGER,pricing_revision INTEGER,created_at TEXT,updated_at TEXT,deleted_at TEXT,deleted_by TEXT,delete_reason TEXT,
  voided_at TEXT,voided_by TEXT,restored_at TEXT,restored_by TEXT,payload_json TEXT);
  CREATE TABLE order_payment(id INTEGER PRIMARY KEY,order_id INTEGER,method TEXT,recorded_action INTEGER,amount INTEGER);
  CREATE TABLE sales_order_item(id INTEGER PRIMARY KEY,order_id INTEGER,line_index INTEGER,item_name TEXT,size TEXT,color TEXT);
  CREATE TABLE return_order(source_order_no TEXT);`);
const payload = JSON.stringify({ currencyCode: 'USD', items: [{ private: true }], paymentRecords: [{ private: true }], remark: 'x'.repeat(1024 * 1024) });
const insert = db.prepare(`INSERT INTO sales_order VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
for (const [id, currency, json, commission, paid, effective, reason] of [
  [1,'USD',JSON.stringify({ currencyCode: 'NGN' }),'XOF',200,1,''],
  [2,'',payload,'NGN',0,0,'历史原因'.repeat(1000)],
  [3,null,'{}','XOF',0,0,'']
]) insert.run(id,'SO-'+id,'2026-10-15 10:00:00',effective?'2026-10-15 10:05:00':'','Customer',1,'Rep',1,1234,1234,paid,1234-paid,'待付款',effective,effective,0,
  currency,commission,2,7,'2026-10-15','2026-10-15',id===2?'2026-10-15':'','admin',reason,'','','','',json);
db.prepare('INSERT INTO order_payment VALUES(?,?,?,?,?)').run(1,1,'现金',1,100);
db.prepare('INSERT INTO order_payment VALUES(?,?,?,?,?)').run(2,1,'',1,0);
db.prepare('INSERT INTO order_payment VALUES(?,?,?,?,?)').run(3,2,'支付方式'.repeat(1000),1,0);
const insertItem = db.prepare('INSERT INTO sales_order_item VALUES(?,?,?,?,?,?)');
[
  [1, 3, 0, '超长商品'.repeat(20), '30', 'NATURE'], [2, 3, 1, '紫色假发', '8', '613'], [3, 3, 2, '配件A', 'M', '黑色'],
  [4, 3, 3, '护理用品', '', ''], [5, 3, 4, '第五码', 'S', '白色'], [6, 3, 5, '不应读取', 'L', '红色']
].forEach(row => insertItem.run(...row));
const rows = (_db, sql, values = {}) => db.prepare(sql).all(Object.fromEntries(Object.entries(values).map(([key,value]) => [key.replace(/^[$:@]/,''),value]))).map(row => ({ ...row }));
const h = { rows, tableColumnNames: () => new Set(db.prepare('PRAGMA table_info(sales_order)').all().map(row => row.name)),
  hydrateOrderReturnAccount(_db, row, cache) { cache.set(row.id,true); Object.assign(row, { customerReturnBalance: 77, customerCommissionBalance: 88 }); } };
const checksum = () => crypto.createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM sales_order ORDER BY id').all())).digest('hex');
try {
  const before = checksum();
  for (const module of ['orderManage','orderMoney','arrearsOrder','orderTrash']) {
    const result = readOrderListSummaries(db, [{ id: 2 }, { id: 1 }, { id: 3 }], { module }, h);
    assert.deepEqual(result.map(row => row.id), [2,1,3], 'Persist the selected page order');
    assert.deepEqual(result.map(row => row.currencyCode), ['USD','USD','XOF'], 'Preserve the existing SQL-column/JSON/commission-currency fallback order');
    for (const row of result) {
      for (const key of ['items','paymentRecords','remark','payload_json']) assert(!Object.hasOwn(row,key));
      assert(row.detailsDeferred); assert.equal(row.customerReturnBalance,77); assert.equal(row.customerCommissionBalance,88);
      assert.equal(row.pricingVersion,2); assert.equal(row.pricingRevision,7); assert.equal(row.orderPricingRevision,7);
    }
    assert.equal(result[1].paymentMethod,'现金、本地记录');
    assert(result[0].deleteReasonTruncated); assert(result[0].paymentMethodTruncated);
    assert(result[0].deleteReason.length <= REASON_PREVIEW_LENGTH + 1); assert(result[0].paymentMethod.length <= REASON_PREVIEW_LENGTH + 1);
    assert.equal(result[1].financialActive,true); assert.equal(result[1].financialEffective,true); assert.equal(result[2].financialActive,false);
  }
  const mobile = readOrderListSummaries(db,[{id:3}],{module:'mobileOrders'},h)[0];
  assert.equal(mobile.canDelete,false); assert.equal(mobile.deletePermissionDeferred,true); assert.equal(mobile.detailsDeferred,true);
  const expectedLongName = '超长商品'.repeat(20);
  assert.equal(mobile.itemPreviews[0].itemName, expectedLongName, 'Mobile previews retain the full historical product name.');
  assert.equal(mobile.itemPreviews[0].size, '30');
  assert.equal(mobile.itemPreviews[0].color, 'NATURE');
  assert.equal(mobile.itemPreviews[1].size, '8');
  assert.equal(mobile.itemPreviews[1].color, '613');
  assert(mobile.itemPreviewMore, 'Mobile previews indicate additional products outside the visible preview rows.');
  assert(mobile.itemNamesPreview.includes('护理用品 …'), 'Mobile previews include up to four product names and indicate omitted items.');
  assert(!mobile.itemNamesPreview.includes('不应读取'), 'Mobile preview queries are bounded to five item rows per order.');
  assert.equal(checksum(),before,'List previews cannot truncate or rewrite a saved snapshot');
  console.log('ORDER_LIST_SUMMARY_PASS');
} finally { db.close(); }
