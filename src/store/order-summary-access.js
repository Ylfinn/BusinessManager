'use strict';

// Additive V2 access paths: the page header must never visit a full order or
// its payment history while summing the matching relational amounts. Keep the
// existing currency fallback exactly, including older imported snapshots.
const VERSION = 3;
const CURRENCY_SQL = "COALESCE(NULLIF(money_currency_code,''),json_extract(payload_json,'$.currencyCode'),commission_currency_code)";
const AMOUNTS_SQL = `COUNT(*) AS total,money_sum(quantity) AS quantity,
  money_sum(order_amount) AS orderAmount,money_sum(payable_amount) AS payableAmount,
  money_sum(paid_amount) AS paidAmount,money_sum(arrears_amount) AS arrearsAmount,
  money_sum(return_receivable_reduction) AS receivableReduction`;
const COVER_COLUMNS = `${CURRENCY_SQL},quantity,order_amount,payable_amount,paid_amount,
  arrears_amount,return_receivable_reduction,order_date,collection_processed,
  customer_key,sales_rep_key,customer,sales_rep,order_no,status`;
const INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_order_summary_v1_active ON sales_order(financial_effective,accounting_date,id,${COVER_COLUMNS}) WHERE deleted_at IS NULL OR deleted_at='';
CREATE INDEX IF NOT EXISTS idx_order_summary_v1_trash ON sales_order(deleted_at,id,financial_effective,accounting_date,${COVER_COLUMNS}) WHERE deleted_at IS NOT NULL AND deleted_at<>'';
CREATE INDEX IF NOT EXISTS idx_order_summary_v3_pending ON sales_order(order_date,id,accounting_date,${COVER_COLUMNS}) WHERE (deleted_at IS NULL OR deleted_at='') AND financial_effective=0 AND collection_processed=0;
`;
const names = [...INDEX_SQL.matchAll(/EXISTS (\w+)/g)].map(match => match[1]);
function indexFor(module) {
  if (module === 'orderMoney') return 'idx_order_summary_v3_pending';
  return module === 'orderTrash' ? 'idx_order_summary_v1_trash' : 'idx_order_summary_v1_active';
}
function summarySql(module, whereSql) {
  // SQLite otherwise reloads the inputs to a COALESCE expression for the
  // grouped output, despite using its index for the group key. Materialize
  // only these narrow fields so the index expression supplies both uses.
  return `WITH matched_orders AS MATERIALIZED (
    SELECT ${CURRENCY_SQL} AS currencyCode,quantity,order_amount,payable_amount,
      paid_amount,arrears_amount,return_receivable_reduction
    FROM sales_order AS sales_order INDEXED BY ${indexFor(module)} ${whereSql}
  ) SELECT currencyCode,${AMOUNTS_SQL} FROM matched_orders
    GROUP BY currencyCode ORDER BY currencyCode`;
}
function ensure(db) {
  const result = db.exec(`SELECT (SELECT value FROM app_meta WHERE key='order_summary_access_version') AS version,
    (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN (${names.map(name => "'" + name + "'").join(',')})) AS count`)[0];
  const value = result?.values[0];
  if (value && Number(value[0]) === VERSION && Number(value[1]) === names.length) return;
  db.run('SAVEPOINT order_summary_access');
  try {
    db.run(INDEX_SQL);
    db.run("INSERT INTO app_meta(key,value,updated_at) VALUES('order_summary_access_version',$version,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", { $version: String(VERSION) });
    db.run('RELEASE order_summary_access');
  } catch (error) { try { db.run('ROLLBACK TO order_summary_access'); db.run('RELEASE order_summary_access'); } catch {} throw error; }
}
module.exports = { VERSION, CURRENCY_SQL, AMOUNTS_SQL, INDEX_SQL, indexFor, summarySql, ensure };
