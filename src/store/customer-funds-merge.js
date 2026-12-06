const {addMinorAmounts,moneyContext}=require('../shared/money');
const SCHEMA_SQL=`CREATE TABLE IF NOT EXISTS customer_fund_merge_transfer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_id INTEGER NOT NULL REFERENCES customer_commission_merge(id) ON DELETE RESTRICT,
  source_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  target_customer_id INTEGER NOT NULL REFERENCES customer(id) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL,return_amount_minor INTEGER NOT NULL CHECK(return_amount_minor>=0),
  prepayment_amount_minor INTEGER NOT NULL CHECK(prepayment_amount_minor>=0),occurred_at TEXT NOT NULL,
  UNIQUE(merge_id,currency_code)
);`;
function fail(code,message){throw Object.assign(new Error(message),{code,status:409});}
function assertMergeReady(db,{rows},sourceId,targetId,actorId) {
  const params={$source:sourceId,$target:targetId};
  if(rows(db,"SELECT id FROM customer_refund WHERE customer_id IN ($source,$target) AND status IN ('draft','reserved') LIMIT 1",params).length
    || rows(db,"SELECT id FROM customer_fund_reservation WHERE customer_id IN ($source,$target) AND status='reserved' LIMIT 1",params).length
    || rows(db,"SELECT id FROM customer_fund_operation WHERE customer_id IN ($source,$target) AND status='pending' LIMIT 1",params).length) {
    fail('CUSTOMER_FUNDS_MERGE_PENDING','请先完成或取消两位客户的待处理退款，再合并账户。');
  }
  const carriesFunds=rows(db,'SELECT id FROM customer_fund_source WHERE customer_id=$source LIMIT 1',params).length
    || rows(db,'SELECT customer_id FROM customer_return_account WHERE customer_id=$source AND available_balance>0 LIMIT 1',params).length;
  if(carriesFunds) {
    const actor=rows(db,`SELECT u.role_id FROM app_user u WHERE u.id=$id`,{$id:actorId || 0})[0];
    const admin=rows(db,"SELECT value FROM app_meta WHERE key='system_admin_role_id'")[0]?.value;
    if(!actor || (Number(actor.role_id)!==Number(admin) && !rows(db,"SELECT 1 FROM role_permission WHERE role_id=$id AND permission_code='customerFundsCorrect'",{$id:actor.role_id}).length)) {
      fail('CUSTOMER_FUNDS_MERGE_FORBIDDEN','合并有客户资金的账户还需要客户收退款更正权限。');
    }
  }
}
function transferCustomerFunds(db,{rows,scalar},{sourceId,targetId,mergeId,occurredAt,actorId}) {
  assertMergeReady(db,{rows},sourceId,targetId,actorId);
  const company=scalar(db,"SELECT value FROM system_config WHERE code='currency_code'",{},'');
  const accounts=require('./return-accounts').createReturnAccountService(rows,scalar,()=>company);
  for(const id of [sourceId,targetId])if(accounts.initialize(db,id)!=='ready')fail('CUSTOMER_FUNDS_MERGE_REVIEW','客户存在待核对的退货余额，请先完成历史核对。');
  const values=rows(db,'SELECT * FROM customer_return_account WHERE customer_id=$id',{$id:sourceId});
  const prepaid=Number(scalar(db,"SELECT COALESCE(SUM(available_minor),0) FROM customer_fund_source WHERE customer_id=$id AND source_kind='prepayment'",{$id:sourceId},0));
  addMinorAmounts([prepaid,Number(scalar(db,"SELECT COALESCE(SUM(available_minor),0) FROM customer_fund_source WHERE customer_id=$id AND source_kind='prepayment'",{$id:targetId},0))]);
  if(!values.some(row=>row.currency_code==='NGN'))values.push({currency_code:'NGN',available_balance:0,amount_format_version:2});
  const transfers=[];
  for(const row of values) {
    const currency=moneyContext(row.currency_code).currencyCode;
    if(row.amount_format_version!==2)fail('CUSTOMER_FUNDS_MERGE_FORMAT','退货余额金额格式不一致，不能合并。');
    const amount=addMinorAmounts([row.available_balance]),prepayment=currency==='NGN'?addMinorAmounts([prepaid]):0;
    const target=Number(scalar(db,'SELECT available_balance FROM customer_return_account WHERE customer_id=$id AND currency_code=$currency',{$id:targetId,$currency:currency},0));
    db.run(`INSERT INTO customer_return_account(customer_id,currency_code,available_balance,amount_format_version,updated_at)
      VALUES($id,$currency,$amount,2,$now) ON CONFLICT(customer_id,currency_code) DO UPDATE SET available_balance=excluded.available_balance,updated_at=excluded.updated_at`,
      {$id:targetId,$currency:currency,$amount:addMinorAmounts([target,amount]),$now:occurredAt});
    db.run('UPDATE customer_return_account SET available_balance=0,updated_at=$now WHERE customer_id=$id AND currency_code=$currency',{$id:sourceId,$currency:currency,$now:occurredAt});
    db.run(`INSERT INTO customer_fund_merge_transfer(merge_id,source_customer_id,target_customer_id,currency_code,return_amount_minor,prepayment_amount_minor,occurred_at)
      VALUES($merge,$source,$target,$currency,$amount,$prepayment,$now)`,{$merge:mergeId,$source:sourceId,$target:targetId,$currency:currency,$amount:amount,$prepayment:prepayment,$now:occurredAt});
    transfers.push({currencyCode:currency,returnBalance:amount,prepayment,amountFormatVersion:2});
  }
  // Only ownership references move. Original identities remain in immutable
  // merge/audit records and source.original_customer_id; bank entries stay put.
  for(const table of ['customer_fund_source','customer_fund_operation','customer_fund_reservation','customer_receipt','customer_refund',
    'customer_fund_order_application','customer_fund_opening','customer_fund_recovery_offset','customer_fund_correction']) {
    db.run(`UPDATE ${table} SET customer_id=$target WHERE customer_id=$source`,{$target:targetId,$source:sourceId});
  }
  for(const id of [sourceId,targetId]) {
    const balance=Number(scalar(db,'SELECT available_balance FROM customer_return_account WHERE customer_id=$id AND currency_code=$currency',{$id:id,$currency:company},0));
    db.run("UPDATE customer SET return_balance=$balance,payload_json=json_set(payload_json,'$.returnBalance',$balance,'$.returnBalanceCurrencyCode',$currency) WHERE id=$id",{$id:id,$balance:balance,$currency:company});
  }
  return transfers;
}
function ownerId(db,id){return require('./customer-commission').canonicalCommissionCustomerId(db,id);}
module.exports={SCHEMA_SQL,assertMergeReady,transferCustomerFunds,ownerId};
