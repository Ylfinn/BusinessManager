'use strict';
const INDEX_NAME = 'idx_mobile_customer_recent_v1';
const INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${INDEX_NAME} ON sales_order(
  customer_id,money_currency_code,accounting_date DESC,id DESC,order_no,order_date,
  customer,sales_rep,customer_key,sales_rep_key,quantity,order_amount,payable_amount,paid_amount,arrears_amount,status
) WHERE financial_effective=1 AND (deleted_at IS NULL OR deleted_at='');`;
const HISTORY_INDEX_NAME = 'idx_mobile_customer_history_v1';
const HISTORY_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${HISTORY_INDEX_NAME} ON sales_order(
  customer_id,money_currency_code,order_date DESC,id DESC,financial_effective,arrears_amount,
  customer_key,sales_rep_key
) WHERE deleted_at IS NULL OR deleted_at='';`;
function ensure(db) {
  const result = db.exec(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('${INDEX_NAME}','${HISTORY_INDEX_NAME}')`)[0];
  if (Number(result?.values?.[0]?.[0]) === 2) return;
  db.run(INDEX_SQL + HISTORY_INDEX_SQL);
}
module.exports = { INDEX_NAME, INDEX_SQL, HISTORY_INDEX_NAME, HISTORY_INDEX_SQL, ensure };
