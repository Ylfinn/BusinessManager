// A narrow, rebuildable return-account ledger. Ordering uses exactly the
// historical source tuple, while balances still belong to the account table.
const RETURN_EVENT_SCHEMA_SQL=`
CREATE TABLE IF NOT EXISTS money_return_event(event_key TEXT PRIMARY KEY,customer_id INTEGER,currency_code TEXT,
  entry_id INTEGER NOT NULL,ledger_time TEXT,ledger_no TEXT,ledger_type TEXT NOT NULL,
  amount INTEGER NOT NULL,balance_delta INTEGER NOT NULL,sort_order INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_money_return_event_page ON money_return_event(customer_id,currency_code,ledger_time DESC,ledger_no DESC,sort_order DESC,entry_id DESC);
`;
function insertMoneyReturnSources(db,filter=()=> '') {
  const columns='event_key,customer_id,currency_code,entry_id,ledger_time,ledger_no,ledger_type,amount,balance_delta,sort_order';
  const credit = require('./financial-events').returnAccountCreditSql('r');
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'return:'||r.id,r.customer_id,
      COALESCE(NULLIF(json_extract(r.payload_json,'$.currencyCode'),''),NULLIF(json_extract(r.payload_json,'$.commissionCurrencyCode'),''),
        NULLIF(json_extract(s.payload_json,'$.currencyCode'),''),s.commission_currency_code),
      r.id,COALESCE(NULLIF(r.created_at,''),r.return_date),r.return_no,'退货',${credit},${credit},0
    FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no
    WHERE COALESCE(r.deleted_at,'')='' AND (${credit})<>0${filter('return','r.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'payment:'||p.id,s.customer_id,COALESCE(NULLIF(json_extract(s.payload_json,'$.currencyCode'),''),s.commission_currency_code),
      p.id,p.pay_time,p.order_no,CASE WHEN p.return_deduction<0 THEN '订单删除冲销' WHEN json_extract(p.payload_json,'$.restoration')=1 THEN '订单恢复抵扣' ELSE '订单还款' END,
      p.return_deduction,-p.return_deduction,1
    FROM order_payment p JOIN sales_order s ON s.id=p.order_id
    WHERE COALESCE(p.deleted_at,'')='' AND p.return_deduction<>0${filter('payment','p.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'commission-return:'||l.id,l.customer_id,l.currency_code,l.id,l.occurred_at,COALESCE(NULLIF(l.return_no,''),l.order_no),'退货佣金累计调整',
      CAST(json_extract(l.payload_json,'$.returnCreditAdjustment') AS INTEGER),CAST(json_extract(l.payload_json,'$.returnCreditAdjustment') AS INTEGER),2
    FROM customer_commission_ledger l WHERE l.status IN ('posted','settled') AND COALESCE(json_extract(l.payload_json,'$.returnCreditAdjustment'),0)<>0${filter('commission-return','l.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'refund:'||r.id,r.original_customer_id,r.currency_code,r.rowid,r.paid_at,r.refund_no,'退货余额退款',r.amount_minor,-r.amount_minor,3
    FROM customer_refund r WHERE r.source_kind='return_credit' AND r.status='paid'${filter('refund','r.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'fund-offset:'||r.id,r.original_customer_id,'NGN',r.rowid,r.created_at,r.id,'退货余额抵消追偿',r.amount_minor,-r.amount_minor,4
    FROM customer_fund_recovery_offset r WHERE r.source_kind='return_credit'${filter('fund-offset','r.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'fund-correction:'||c.id,c.original_customer_id,'NGN',c.rowid,c.occurred_at,c.id,'退款登记更正',
      c.amount_minor+c.recovery_offset_minor,c.amount_minor+c.recovery_offset_minor,5
    FROM customer_fund_correction c JOIN customer_refund r ON r.id=c.refund_id WHERE r.source_kind='return_credit'${filter('fund-correction','c.id')}`);
  db.run(`INSERT INTO money_return_event(${columns})
    SELECT 'fund-merge:'||m.id,m.target_customer_id,m.currency_code,m.id,m.occurred_at,CAST(m.merge_id AS TEXT),'客户账户合并',m.return_amount_minor,0,6
    FROM customer_fund_merge_transfer m WHERE 1=1${filter('fund-merge','m.id')}`);
}
function queryProjectedReturnLedger(db,{rows,scalar},{customerId,currencyCode,account,options={}}) {
  const {minorIntegerFromSql,addSafeIntegers,strictSafeInteger}=require('../shared/money');
  const amount=value=>strictSafeInteger(value ?? 0,{label:'退货账户金额'});
  const prefix=`WITH RECURSIVE ${require('./customer-commission').commissionCustomerCanonicalCteDefinitions()},
    ledger_customers AS (SELECT $id AS customerId UNION SELECT sourceCustomerId FROM commission_customer_canonical WHERE canonicalCustomerId=$id)`;
  const params={$id:customerId,$currency:currencyCode};
  const stats=rows(db,`${prefix} SELECT money_sum(event_count) AS total,money_raw_sum(balance_delta) AS net
    FROM money_return_rollup WHERE customer_id IN (SELECT customerId FROM ledger_customers) AND currency_code=$currency`,params)[0];
  const opening=account.status==='ready'?addSafeIntegers(account.availableBalance,-minorIntegerFromSql(stats.net),'退货流水期初核对'):0;
  const reviewRequired=account.status!=='ready'||!require('./return-accounts').hasReturnOpeningEvidence(db,rows,customerId,currencyCode,opening);
  const verifiedOpening=reviewRequired?0:opening;
  const total=Number(stats.total || 0)+(verifiedOpening?1:0),pageSize=Math.min(500,Math.max(1,Number(options.pageSize)||20));
  const pageCount=Math.max(1,Math.ceil(total/pageSize)),page=Math.min(pageCount,Math.max(1,Number(options.page)||1));
  const entries=`${prefix},entries AS (
    SELECT entry_id AS entryId,ledger_time AS ledgerTime,ledger_no AS ledgerNo,amount,ledger_type AS ledgerType,balance_delta AS balanceDelta,sort_order AS sortOrder
    FROM money_return_event WHERE customer_id IN (SELECT customerId FROM ledger_customers) AND currency_code=$currency
    UNION ALL SELECT 0,'','OPENING',ABS($opening),'历史期初退货余额',$opening,-1 WHERE $opening<>0)`;
  const values={...params,$opening:verifiedOpening};
  const pageRows=rows(db,`${entries} SELECT * FROM entries ORDER BY ledgerTime DESC,ledgerNo DESC,sortOrder DESC,entryId DESC LIMIT $limit OFFSET $offset`,
    {...values,$limit:pageSize,$offset:(page-1)*pageSize});
  let current=null;
  if(pageRows.length && !reviewRequired) {
    const first=pageRows[0],position={$time:first.ledgerTime,$no:first.ledgerNo,$sort:first.sortOrder,$entry:first.entryId};
    // First-page lookups seek directly past the newest row. Subsequent pages
    // sum only the newer prefix; the full history is never window-sorted.
    const tuple=first.ledgerTime!==null && first.ledgerNo!==null
      ? '(ledgerTime,ledgerNo,sortOrder,entryId)>($time,$no,$sort,$entry)'
      : "(ledgerTime IS NOT NULL,COALESCE(ledgerTime,''),ledgerNo IS NOT NULL,COALESCE(ledgerNo,''),sortOrder,entryId)>($time IS NOT NULL,COALESCE($time,''),$no IS NOT NULL,COALESCE($no,''),$sort,$entry)";
    const newer=rows(db,`${entries} SELECT money_raw_sum(balanceDelta) AS amount FROM entries WHERE ${tuple}`,{...values,...position})[0];
    current=addSafeIntegers(account.availableBalance,-minorIntegerFromSql(newer.amount),'退货流水页起始余额');
  }
  const customer=rows(db,'SELECT name FROM customer WHERE id=$id',params)[0];
  const result=pageRows.map((row,index)=>{
    const previous=current===null?null:addSafeIntegers(current,-amount(row.balanceDelta),'退货流水余额');
    const record={id:(page-1)*pageSize+index+1,sourceEntryId:row.entryId,sortOrder:row.sortOrder,customerId,customer:customer.name,currencyCode,time:row.ledgerTime,no:row.ledgerNo,
      amount:Math.abs(amount(row.amount)),type:row.ledgerType,period:String(row.ledgerTime || '').slice(0,7),balanceDelta:amount(row.balanceDelta),previous,current};
    current=previous;return record;
  });
  return {customerId,customerName:customer.name,rows:result,total,page,pageSize,pageCount,source:'sqlite',
    summary:{total,currencyCode,availableBalance:account.availableBalance,reviewRequired}};
}
module.exports={RETURN_EVENT_SCHEMA_SQL,insertMoneyReturnSources,queryProjectedReturnLedger};
