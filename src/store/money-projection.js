const { financialAdjustmentDirection, returnRecognitionDateSql, returnEarnedSalesBaseSql, returnExactSalesCommissionSql } = require("./financial-events");
// Projection refreshes start with matching parent orders. Without
// an order_id-leading index SQLite scans every item for every matching order.
// This index changes access paths only; it never rewrites business records.
const MONEY_ORDER_ITEM_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_order_item_order_id ON sales_order_item(order_id, line_index, id)';
const MONEY_PROJECTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS money_financial_event (
  event_key TEXT PRIMARY KEY, event_type TEXT NOT NULL, event_date TEXT NOT NULL,
  currency_code TEXT NOT NULL, customer_id INTEGER, customer_key TEXT NOT NULL, customer TEXT NOT NULL,
  sales_rep_key TEXT NOT NULL, sales_rep TEXT NOT NULL,
  order_count INTEGER NOT NULL DEFAULT 0, quantity INTEGER NOT NULL DEFAULT 0,
  order_amount INTEGER NOT NULL DEFAULT 0, payable_amount INTEGER NOT NULL DEFAULT 0, arrears INTEGER NOT NULL DEFAULT 0,
  cash_amount INTEGER NOT NULL DEFAULT 0, prepayment_deduction INTEGER NOT NULL DEFAULT 0,
  return_deduction INTEGER NOT NULL DEFAULT 0, commission_deduction INTEGER NOT NULL DEFAULT 0,
  settlement_amount INTEGER NOT NULL DEFAULT 0, past_payment INTEGER NOT NULL DEFAULT 0,
  returns_amount INTEGER NOT NULL DEFAULT 0, returns_quantity INTEGER NOT NULL DEFAULT 0, return_count INTEGER NOT NULL DEFAULT 0,
  receivable_reduction INTEGER NOT NULL DEFAULT 0, arrival_amount INTEGER NOT NULL DEFAULT 0, refund_amount INTEGER NOT NULL DEFAULT 0,
  customer_commission TEXT NOT NULL DEFAULT '0', sales_commission TEXT NOT NULL DEFAULT '0', sales_performance INTEGER NOT NULL DEFAULT 0,
  sales_policy TEXT NOT NULL DEFAULT 'currency-minor', sales_rate TEXT NOT NULL DEFAULT '',
  active_order_amount INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_money_event_currency_date ON money_financial_event(currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_event_customer_date ON money_financial_event(customer_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_event_rep_date ON money_financial_event(sales_rep_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_event_date ON money_financial_event(event_date);
CREATE TABLE IF NOT EXISTS money_goods_event (
  event_key TEXT PRIMARY KEY, event_date TEXT NOT NULL, currency_code TEXT NOT NULL, customer_id INTEGER,
  customer_key TEXT NOT NULL, sales_rep_key TEXT NOT NULL, goods_id INTEGER NOT NULL,
  item_name TEXT NOT NULL, size TEXT NOT NULL, color TEXT NOT NULL, quantity INTEGER NOT NULL, amount INTEGER NOT NULL,
  source_order_id INTEGER, source_adjustment_id INTEGER, active_quantity INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_money_goods_currency_date ON money_goods_event(currency_code,event_date,goods_id);
CREATE INDEX IF NOT EXISTS idx_money_goods_scope_date ON money_goods_event(sales_rep_key,currency_code,event_date);
CREATE INDEX IF NOT EXISTS idx_money_goods_date ON money_goods_event(event_date);
`;

function insertMoneyProjectionSources(db, sourceFilter = () => '') {
  const params = {};
  const currency = alias => `COALESCE(NULLIF(${alias}.money_currency_code,''),NULLIF(json_extract(${alias}.payload_json,'$.currencyCode'),''),json_extract(${alias}.payload_json,'$.commissionCurrencyCode'))`;
  // goods_id is a historical report dimension, not a catalog foreign key. A
  // deleted catalog row legitimately leaves the source FK null (ON DELETE SET
  // NULL); retain its saved positive ID without rebuilding that relationship.
  // If no valid historical ID exists, the negative source-item ID is stable
  // across rebuilds and lifecycle adjustments, separate from catalog IDs.
  const goodsIdentity = alias => {
    const saved = `json_extract(${alias}.payload_json,'$.goodsId')`;
    return `COALESCE(${alias}.goods_id,CASE WHEN json_type(${alias}.payload_json,'$.goodsId') IN ('integer','text')
      AND CAST(${saved} AS INTEGER) BETWEEN 1 AND 9007199254740991
      AND CAST(CAST(${saved} AS INTEGER) AS TEXT)=CAST(${saved} AS TEXT)
      THEN CAST(${saved} AS INTEGER) ELSE -${alias}.id END)`;
  };
  const paymentBase = '(p.cash_amount+p.prepayment_deduction+p.commission_deduction)';
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,
    order_count,quantity,order_amount,payable_amount,arrears,active_order_amount)
    SELECT 'order:'||s.id,'order',substr(s.accounting_date,1,10),${currency('s')},s.customer_id,s.customer_key,s.customer,s.sales_rep_key,s.sales_rep,
      1,s.quantity,s.order_amount,s.payable_amount,CASE WHEN COALESCE(s.deleted_at,'')='' THEN s.arrears_amount ELSE 0 END,
      CASE WHEN COALESCE(s.deleted_at,'')='' THEN s.order_amount ELSE 0 END
    FROM sales_order s WHERE s.financial_effective=1 AND s.accounting_date<>''${sourceFilter('order','s.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,
    order_count,quantity,order_amount,payable_amount)
    SELECT 'adjustment:'||a.id,'adjustment',substr(a.adjustment_date,1,10),${currency('s')},s.customer_id,lower(trim(a.customer)),a.customer,lower(trim(a.sales_rep)),a.sales_rep,
      ${financialAdjustmentDirection("a")},
      s.quantity*${financialAdjustmentDirection("a")},a.order_amount,a.payable_amount
    FROM financial_adjustment a JOIN sales_order s ON s.id=a.order_id WHERE a.adjustment_date<>''${sourceFilter('adjustment','a.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,
    cash_amount,prepayment_deduction,return_deduction,commission_deduction,settlement_amount,past_payment,customer_commission,sales_commission,sales_performance,arrival_amount,sales_policy,sales_rate)
    SELECT 'payment:'||p.id,'payment',substr(p.pay_time,1,10),${currency('s')},s.customer_id,p.customer_key,p.customer,p.sales_rep_key,p.sales_rep,
      p.cash_amount,p.prepayment_deduction,p.return_deduction,p.commission_deduction,p.amount,
      CASE WHEN substr(p.pay_time,1,7)<>substr(s.accounting_date,1,7) THEN ${paymentBase} ELSE 0 END,
      p.commission_earned,money_rate(${paymentBase},CAST(p.sales_commission_rate AS TEXT)),${paymentBase},
      CASE WHEN NOT EXISTS(SELECT 1 FROM customer_fund_order_application a WHERE a.payment_id=p.id)
        AND COALESCE(json_extract(p.payload_json,'$.reversal'),0)=0 AND COALESCE(json_extract(p.payload_json,'$.restoration'),0)=0 THEN p.cash_amount ELSE 0 END,
      CASE WHEN json_extract(s.payload_json,'$.moneyMigrationSourceVersion')=1 THEN 'legacy-major' ELSE 'currency-minor' END,CAST(p.sales_commission_rate AS TEXT)
    FROM order_payment p JOIN sales_order s ON s.id=p.order_id
    WHERE p.recorded_action=1 AND COALESCE(p.deleted_at,'')=''${sourceFilter('payment','p.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,
    returns_amount,returns_quantity,return_count,receivable_reduction,customer_commission,sales_commission,sales_performance,sales_policy,sales_rate)
    SELECT 'return:'||r.id,'return',${returnRecognitionDateSql},${currency('r')},r.customer_id,r.customer_key,r.customer,r.sales_rep_key,r.sales_rep,
      COALESCE(json_extract(r.payload_json,'$.grossReturnAmount'),
        (SELECT SUM(COALESCE(json_extract(value,'$.amount'),json_extract(value,'$.unitPrice')*json_extract(value,'$.quantity'))) FROM json_each(r.payload_json,'$.items')),
        r.deduction_amount,0),r.quantity,1,r.receivable_reduction,CASE WHEN json_extract(s.payload_json,'$.customerCommissionExcluded')=1 THEN 0 ELSE -r.commission_reversal END,
      money_difference(0,${returnExactSalesCommissionSql('r')}),
      -(${returnEarnedSalesBaseSql('r')}),
      CASE WHEN json_extract(s.payload_json,'$.moneyMigrationSourceVersion')=1 THEN 'legacy-major' ELSE 'currency-minor' END,CAST(r.sales_commission_rate AS TEXT)
    FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no WHERE COALESCE(r.deleted_at,'')='' AND (${returnRecognitionDateSql}) IS NOT NULL${sourceFilter('return','r.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,arrival_amount)
    SELECT 'receipt:'||r.id,'receipt',t.occurred_date,r.currency_code,r.original_customer_id,c.name_key,c.name,lower(trim(c.sales_rep)),c.sales_rep,r.amount_minor
    FROM customer_receipt r JOIN finance_transaction t ON t.id=r.finance_transaction_id JOIN customer c ON c.id=r.original_customer_id
    WHERE 1=1${sourceFilter('receipt','r.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,refund_amount)
    SELECT 'refund:'||r.id,'refund',t.occurred_date,r.currency_code,r.original_customer_id,c.name_key,c.name,lower(trim(c.sales_rep)),c.sales_rep,r.amount_minor
    FROM customer_refund r JOIN finance_transaction t ON t.id=r.finance_transaction_id JOIN customer c ON c.id=r.original_customer_id
    WHERE r.status='paid'${sourceFilter('refund','r.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,refund_amount)
    SELECT 'manual-refund:'||r.id,'manual_refund',substr(json_extract(r.payload_json,'$.offlineRefundAt'),1,10),${currency('r')},r.customer_id,r.customer_key,r.customer,r.sales_rep_key,r.sales_rep,
      json_extract(r.payload_json,'$.offlineRefundAmount') FROM return_order r
    WHERE COALESCE(r.deleted_at,'')='' AND json_extract(r.payload_json,'$.offlineRefundRecordOnly')=1
      AND json_extract(r.payload_json,'$.offlineRefundAmount')>0${sourceFilter('return','r.id')}`, params);
  db.run(`INSERT INTO money_financial_event(event_key,event_type,event_date,currency_code,customer_id,customer_key,customer,sales_rep_key,sales_rep,arrival_amount,refund_amount)
    SELECT 'fund-correction:'||r.id,'fund_correction',t.occurred_date,'NGN',r.original_customer_id,c.name_key,c.name,lower(trim(c.sales_rep)),c.sales_rep,
      CASE WHEN r.kind='receipt' THEN -r.amount_minor ELSE 0 END,CASE WHEN r.kind='refund' THEN -r.amount_minor ELSE 0 END
    FROM customer_fund_correction r JOIN finance_transaction t ON t.id=r.finance_transaction_id JOIN customer c ON c.id=r.original_customer_id
    WHERE 1=1${sourceFilter('fund-correction','r.id')}`,params);
  db.run(`INSERT INTO money_goods_event(event_key,event_date,currency_code,customer_id,customer_key,sales_rep_key,goods_id,item_name,size,color,quantity,amount,source_order_id,active_quantity)
    SELECT 'order-item:'||i.id,substr(s.accounting_date,1,10),${currency('s')},s.customer_id,s.customer_key,s.sales_rep_key,${goodsIdentity('i')},i.item_name,COALESCE(i.size,''),COALESCE(i.color,''),i.quantity,i.amount,s.id,CASE WHEN COALESCE(s.deleted_at,'')='' THEN i.quantity ELSE 0 END
    FROM sales_order_item i JOIN sales_order s ON s.id=i.order_id WHERE s.financial_effective=1${sourceFilter('order_goods','s.id')}`, params);
  db.run(`INSERT INTO money_goods_event(event_key,event_date,currency_code,customer_id,customer_key,sales_rep_key,goods_id,item_name,size,color,quantity,amount,source_order_id,source_adjustment_id)
    SELECT 'adjustment-item:'||a.id||':'||i.id,substr(a.adjustment_date,1,10),${currency('s')},s.customer_id,s.customer_key,s.sales_rep_key,${goodsIdentity('i')},i.item_name,COALESCE(i.size,''),COALESCE(i.color,''),
      i.quantity*${financialAdjustmentDirection("a")},i.amount*${financialAdjustmentDirection("a")},s.id,a.id
    FROM financial_adjustment a JOIN sales_order s ON s.id=a.order_id JOIN sales_order_item i ON i.order_id=s.id
    WHERE ${financialAdjustmentDirection("a")}<>0${sourceFilter('adjustment-goods','a.id')}`, params);
}
function rebuildMoneyProjection(db, affected = null) {
  // Existing transaction callers may still pass date hints. SQLite source
  // triggers own the impact set; a day hint must never cause a day-wide rewrite.
  if (affected) return flushMoneyProjection(db);
  db.run('SAVEPOINT money_projection_rebuild');
  try {
    require('./money-projection-support').setProjectionRefreshing(db,true);
    db.run('DELETE FROM money_financial_event');db.run('DELETE FROM money_goods_event');
    insertMoneyProjectionSources(db);
    const support=require('./money-projection-support');
    if(support.read(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='money_return_event'").length) {
      db.run('DELETE FROM money_return_event');require('./money-return-projection').insertMoneyReturnSources(db);
    }
    support.rebuildRollups(db);
    require('./money-projection-support').setProjectionRefreshing(db,false);
    db.run('RELEASE money_projection_rebuild');
    return {changed:true,rebuilt:true};
  }catch(error){try{db.run('ROLLBACK TO money_projection_rebuild');db.run('RELEASE money_projection_rebuild');}catch{}throw error;}
}
function flushMoneyProjection(db) {
  const support=require('./money-projection-support');
  if(!support.projectionBuilt(db)) return rebuildMoneyProjection(db);
  return support.incrementalSources(db,filter=>insertMoneyProjectionSources(db,filter));
}
function ensureMoneyProjectionSchema(db,rows) {
  db.run(MONEY_PROJECTION_SCHEMA_SQL);
  // Legacy bootstrap creates projection tables before the business tables.
  // Its later relational migration installs the same index after line_index.
  if (rows(db, 'PRAGMA table_info(sales_order_item)').some(column => column.name === 'line_index')) db.run(MONEY_ORDER_ITEM_INDEX_SQL);
  const columns=new Set(rows(db,'PRAGMA table_info(money_financial_event)').map(row=>row.name));
  if(!columns.has('sales_policy'))db.run("ALTER TABLE money_financial_event ADD COLUMN sales_policy TEXT NOT NULL DEFAULT 'currency-minor'");
  if(!columns.has('sales_rate'))db.run("ALTER TABLE money_financial_event ADD COLUMN sales_rate TEXT NOT NULL DEFAULT ''");
  require('./money-projection-support').ensureProjectionSupport(db,rows);
}
module.exports = { MONEY_PROJECTION_SCHEMA_SQL, MONEY_ORDER_ITEM_INDEX_SQL, rebuildMoneyProjection, flushMoneyProjection, ensureMoneyProjectionSchema };
