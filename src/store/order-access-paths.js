'use strict';
const VERSION = 3;
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_order_access_v1_pending ON sales_order(order_date,id) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;
CREATE INDEX IF NOT EXISTS idx_order_access_v1_customer ON sales_order(customer_key,order_date,id) WHERE deleted_at IS NULL OR deleted_at='';
CREATE INDEX IF NOT EXISTS idx_order_access_v1_rep ON sales_order(sales_rep_key,order_date,id) WHERE deleted_at IS NULL OR deleted_at='';
CREATE INDEX IF NOT EXISTS idx_order_access_v1_customer_financial ON sales_order(customer_key,financial_effective,accounting_date,id) WHERE deleted_at IS NULL OR deleted_at='';
CREATE INDEX IF NOT EXISTS idx_order_access_v1_rep_financial ON sales_order(sales_rep_key,financial_effective,accounting_date,id) WHERE deleted_at IS NULL OR deleted_at='';
CREATE INDEX IF NOT EXISTS idx_order_access_v1_arrears ON sales_order(accounting_date,id) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=1 AND arrears_amount>0;
CREATE INDEX IF NOT EXISTS idx_order_access_v1_trash ON sales_order(deleted_at,id) WHERE deleted_at IS NOT NULL AND deleted_at<>'';
CREATE INDEX IF NOT EXISTS idx_order_access_v2_allocation_parent ON order_payment_item_allocation(order_id);
CREATE INDEX IF NOT EXISTS idx_order_access_v2_payment_parent ON order_payment(order_id);
CREATE INDEX IF NOT EXISTS idx_order_access_v2_item_search ON sales_order_item(order_no,item_name,size,color,quantity,unit_price,amount);
CREATE INDEX IF NOT EXISTS idx_order_access_v3_pending_search ON sales_order(order_date,id,accounting_date,customer,sales_rep,order_no,status,quantity,order_amount,payable_amount,paid_amount,arrears_amount,customer_key,sales_rep_key,collection_processed,financial_effective,deleted_at) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;
`;
const names = [...INDEX_SQL.matchAll(/EXISTS (\w+)/g)].map(match => match[1]);
const PAGE_INDEXES = Object.freeze({ orderMoney: 'idx_order_access_v3_pending_search', arrearsOrder: 'idx_order_summary_v1_active',
  orderTrash: 'idx_order_summary_v1_trash', orderManage: 'idx_order_summary_v1_active' });
function pageIndexFor(module) { return PAGE_INDEXES[module] || ''; }
function ensure(db) {
  const result = db.exec(`SELECT (SELECT value FROM app_meta WHERE key='order_access_path_version') AS version,
    (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN (${names.map(name => "'" + name + "'").join(',')})) AS count`)[0];
  const value = result?.values[0];
  if (value && Number(value[0]) === VERSION && Number(value[1]) === names.length) return;
  db.run('SAVEPOINT order_access_paths');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('order_access_path_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE order_access_paths');
  } catch (error) { try { db.run('ROLLBACK TO order_access_paths'); db.run('RELEASE order_access_paths'); } catch {} throw error; }
}
module.exports = { VERSION, INDEX_SQL, PAGE_INDEXES, pageIndexFor, ensure };
