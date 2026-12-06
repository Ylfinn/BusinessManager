'use strict';
const validation = require('./backup-validation-store');
const { decimalRatio } = require('../shared/exact-ratio');
const { decimalToMinor, minorToDecimal, moneyContext } = require('../shared/money');

const PAYMENT_EVENTS = new Set(['earn','monthly_delta','balance_payment','legacy_payment_earned']);
const CHANNELS = ['commission_earned','commission_auto_deduction','commission_wallet_credit',
  'commission_deferred','commission_recovery_applied','commission_balance_deduction'];
const FIELD_NAMES={commission_earned:'已计佣金',commission_deferred:'递延佣金',commission_auto_deduction:'本次佣金抵扣',
  commission_wallet_credit:'佣金转入余额',commission_recovery_applied:'抵消佣金追偿',commission_balance_deduction:'佣金余额抵扣'};
const CODES = Object.freeze({ reference:'MONEY_PAYMENT_LEDGER_REFERENCE_REVIEW_REQUIRED',
  amount:'MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED', missing:'MONEY_PAYMENT_LEDGER_MISSING_REVIEW_REQUIRED' });
const two = (values,guard) => {
  const result=[];for(const value of values || []){guard();result.push(value);if(result.length===2)break;}return result;
};
const nonzero = value => {
  if(value===null || value===undefined || value==='')return false;
  try{return decimalRatio(value,{legacyNumber:true,exponent:true}).numerator!==0n;}catch{return false;}
};

// Read-only preflight of the same payment/ledger graph checked after candidate
// construction. Event identity can explain a stale reference, never authorize
// replacing an ID, a source string, an earned amount or a historical channel.
function reviewLegacyPaymentLedgers(tables, { currencyFor, issues, assertCurrent=()=>{} } = {}) {
  if(typeof currencyFor!=='function' || typeof issues?.push!=='function')throw new TypeError('付款佣金预检缺少币种解析或问题接收器。');
  if(typeof assertCurrent!=='function')throw new TypeError('付款佣金预检的任务状态检查器无效。');
  const guard=()=>assertCurrent();guard();
  const summary={checkedPaymentCount:0,referenceCount:0,amountCount:0,missingCount:0};
  // Small previews may deliberately supply only one subsystem. An explicitly
  // present empty table is evidence of absence; an omitted table is not.
  if(!Object.hasOwn(tables,'order_payment') || !Object.hasOwn(tables,'customer_commission_ledger'))return summary;
  // Scratch grouping itself can scan a large unindexed legacy table. Guard its
  // source iterator too, rather than waiting for that scan to finish before
  // noticing cancellation or loss of migration authority.
  const source=tables;tables=Object.create(source);
  for(const table of ['order_payment','customer_commission_ledger'])Object.defineProperty(tables,table,{value:new validation.Rows(function*(){
    for(const row of source[table]){guard();yield row;}
  },()=>source[table].length)});
  // Legacy imports can declare numeric IDs as NUMERIC rather than INTEGER.
  // String lookup keys work for both disk affinities while pair() still checks
  // the original saved IDs without coercion or relinking.
  const payments=validation.rowIndex(tables,'order_payment','id',{stringKey:true}),byLedgerEvent=validation.groupRows(tables,'customer_commission_ledger','event_key');
  const byPaymentEvent=validation.groupRows(tables,'order_payment','commission_event_key');
  const seen=validation.accumulatorSet(tables),currencies=validation.accumulatorMap(tables);
  const currency=(table,row)=>{
    const key=table+':'+String(row.id);if(currencies.has(key))return currencies.get(key);
    // An explicit ledger currency is a saved fact. If absent, use only the
    // migration context's independently confirmed currency, just as conversion
    // does; otherwise a confirmed currency would hide an amount disagreement.
    const resolved=table==='customer_commission_ledger' && row.currency_code ? row.currency_code : currencyFor(table,row);let code='';
    guard();
    if(resolved)try{code=moneyContext(resolved).currencyCode;}catch{/* The ordinary typed currency review owns this error. */}
    currencies.set(key,code);return code;
  };
  const label=payment=>'付款 #'+String(payment.id);
  const emit=(kind,payment,entry,field,expectedValue,actualValue,message)=>{
    guard();
    const id=String(payment?.id ?? entry?.payment_id ?? ''),ledgerId=entry?.id ?? null;
    const key=JSON.stringify([kind,id,ledgerId,field,expectedValue,actualValue]);if(seen.has(key))return;
    seen.add(key);summary[kind+'Count']++;
    const currencyCode=kind==='amount'?currencies.get('order_payment:'+id):'';
    issues.push({code:CODES[kind],table:'order_payment',id,orderNo:String(payment?.order_no || entry?.order_no || ''),
      field,expectedValue,actualValue,...(ledgerId==null?{}:{ledgerId}),...(currencyCode?{currencyCode}:{}),message});
  };
  const reference=(payment,entry,field,expected,actual,detail)=>emit('reference',payment,entry,field,expected,actual,
    `${label(payment)}${entry?'与佣金台账 #'+entry.id:''}${detail}。请核对原付款及历史台账关联；不能按金额猜配、忽略校验或新增重复佣金。`);
  const amount=(payment,entry,field,expected,actual,detail)=>emit('amount',payment,entry,field,expected,actual,
    `${label(payment)}与佣金台账 #${entry.id} 的${detail || (FIELD_NAMES[field]||field)+'不一致'}。请核对双方原始凭证；批量确认币种和重建兼容快照都不会更改这笔历史佣金。`);
  const derivedDecimal=(value,code)=>{
    try{return minorToDecimal(value,code);}catch{
      // A derived channel sum may exceed the safe stored-money range. Keep its
      // exact diagnostic value instead of throwing or rounding the conflict.
      const n=BigInt(value),digits=moneyContext(code).minorDigits,absolute=(n<0n?-n:n).toString().padStart(digits+1,'0');
      return (n<0n?'-':'')+(digits?absolute.slice(0,-digits)+'.'+absolute.slice(-digits):absolute);
    }
  };
  function compareAmounts(payment,entry) {
    const code=currency('order_payment',payment);if(!code)return;
    const ledgerCurrency=currency('customer_commission_ledger',entry);
    // Unresolved currency already has its own ordinary review issue. Never
    // compare nominal amounts from different currencies or infer an exchange rate.
    if(!ledgerCurrency)return;
    if(ledgerCurrency!==code){reference(payment,entry,'currencyCode',ledgerCurrency,code,'的历史币种不一致');return;}
    if(entry.order_id!==payment.order_id)return;
    const minor=value=>{try{return decimalToMinor(String(value ?? 0),code,{posting:false});}catch{return null;}};
    const equal=(field,ledgerField)=>{
      const expected=minor(entry[ledgerField]),actual=minor(payment[field]);
      if(expected!==null&&actual!==null&&expected!==actual)amount(payment,entry,field,entry[ledgerField],payment[field]);
    };
    equal('commission_earned','earned_amount');equal('commission_deferred','deferred_amount');
    // The validator intentionally retains the old channel representation for
    // migrated legacy earnings. Its earned/deferred source facts still agree.
    if(entry.event_type==='legacy_payment_earned')return;
    equal('commission_auto_deduction','deduction_amount');equal('commission_wallet_credit','wallet_amount');
    const recovery=minor(entry.recovery_delta),applied=minor(payment.commission_recovery_applied);
    if(recovery!==null&&applied!==null&&recovery!==-applied)amount(payment,entry,'commission_recovery_applied',derivedDecimal(-recovery,code),payment.commission_recovery_applied);
    const balance=minor(entry.balance_delta),wallet=minor(payment.commission_wallet_credit),deduction=minor(payment.commission_balance_deduction);
    if(balance!==null&&wallet!==null&&deduction!==null&&BigInt(balance)!==BigInt(wallet)-BigInt(deduction))
      amount(payment,entry,'commission_balance_deduction',derivedDecimal(BigInt(wallet)-BigInt(balance),code),payment.commission_balance_deduction);
    const own=['deduction_amount','wallet_amount','deferred_amount','recovery_delta','earned_amount'].map(field=>minor(entry[field]));
    if(own.every(value=>value!==null)) {
      const expected=BigInt(own[0])+BigInt(own[1])+BigInt(own[2])-BigInt(own[3]);
      if(expected!==BigInt(own[4]))amount(payment,entry,'ledger.earned_amount',derivedDecimal(expected,code),entry.earned_amount,'入账渠道合计与应赚金额不守恒');
    }
  }
  function pair(payment,entry) {
    if(entry.payment_id!==payment.id)reference(payment,entry,'id',entry.payment_id,payment.id,'保存的付款编号与当前付款编号不一致');
    if(entry.event_key!==payment.commission_event_key)reference(payment,entry,'commission_event_key',entry.event_key,payment.commission_event_key,'的历史事件标识不一致');
    if(entry.order_id!==payment.order_id)reference(payment,entry,'order_id',entry.order_id,payment.order_id,'不属于同一原订单');
    compareAmounts(payment,entry);
  }
  // First pass: original active/nonzero entitlements and current collection
  // events must have a valid posted/settled ledger, including zero collections.
  for(const payment of payments.values()) {
    guard();
    const record=JSON.parse(payment.payload_json || '{}');
    if(record.reversal || record.restoration)continue;
    const current=String(payment.commission_event_key || '').startsWith('customer-commission:payment:');
    if(!current && (!CHANNELS.some(field=>nonzero(payment[field])) || payment.deleted_at))continue;
    summary.checkedPaymentCount++;
    const key=String(payment.commission_event_key || ''),entries=two(byLedgerEvent.get(key),guard);
    if(!entries.length){emit('missing',payment,null,'commission_event_key',key,null,
      `${label(payment)}的已入账佣金找不到同一历史事件的台账。请核对原始付款与佣金权益，不能用兼容快照重建来代替补正或作废债务。`);continue;}
    if(entries.length>1){reference(payment,null,'commission_event_key',1,'至少 2 条','对应多条佣金台账，事件身份不唯一');continue;}
    const entry=entries[0];
    if(entry.source_type!=='order_payment' || !PAYMENT_EVENTS.has(entry.event_type) || !['posted','settled'].includes(entry.status))
      reference(payment,entry,'commission_event_key','有效的原付款佣金台账',key,'对应台账的来源、事件类型或入账状态无效');
    if(entry.source_type==='order_payment' && PAYMENT_EVENTS.has(entry.event_type))pair(payment,entry);
  }
  // Second pass is necessary even for lifecycle/deleted/legacy-zero payments:
  // an existing protected ledger may not retain a dangling or different link.
  for(const entry of tables.customer_commission_ledger || []) {
    guard();
    if(entry.source_type!=='order_payment' || !PAYMENT_EVENTS.has(entry.event_type))continue;
    const sameEvent=two(byLedgerEvent.get(String(entry.event_key || '')),guard);
    const payment=payments.get(String(entry.payment_id));
    if(sameEvent.length>1){
      const matches=two(byPaymentEvent.get(String(entry.event_key || '')),guard),owner=payment || (matches.length===1?matches[0]:null);
      if(owner)reference(owner,null,'commission_event_key',1,'至少 2 条','对应多条佣金台账，事件身份不唯一');
      else emit('reference',null,entry,'commission_event_key',1,'至少 2 条',`佣金台账 #${entry.id} 的事件标识重复，无法证明唯一原付款；请保留全部台账并核对原始凭证。`);
      continue;
    }
    if(payment){pair(payment,entry);continue;}
    const candidates=two(byPaymentEvent.get(String(entry.event_key || '')),guard);
    if(candidates.length===1){pair(candidates[0],entry);continue;}
    emit('missing',null,entry,'id',entry.payment_id,null,
      `佣金台账 #${entry.id} 引用的原付款 #${entry.payment_id} 已不存在，且没有唯一同事件付款。请核对原始业务记录，不能按 source_id、相同金额或顺序猜配。`);
  }
  guard();return summary;
}

module.exports={reviewLegacyPaymentLedgers};
