'use strict';
const {checksum}=require('./business-backup');
const {moneyFormatVersion}=require('./money-format');
const {decimalRatio}=require('../shared/exact-ratio');

// Discovery is relational and can be paged by the history-repair service.
// Selected-document diagnosis owns JSON evidence and all repair decisions.
const candidateSql=`SELECT 'legacy-commission-backfill:' || l.id AS issueKey,
  'legacy-commission-backfill' AS kind,l.order_no AS businessNo,'旧版佣金记录与付款关联核对' AS title
 FROM customer_commission_ledger l
 WHERE l.event_type='legacy_payment_earned' AND l.source_type='order_payment'
 AND (NOT EXISTS(SELECT 1 FROM order_payment p WHERE p.id=l.payment_id AND p.commission_event_key=l.event_key)
   OR EXISTS(SELECT 1 FROM order_payment p WHERE p.commission_event_key=l.event_key
     AND (p.commission_earned<>l.earned_amount OR p.commission_deferred<>l.deferred_amount
       OR (EXISTS(SELECT 1 FROM order_payment_item_allocation a WHERE a.payment_id=p.id)
         AND ((SELECT SUM(a.commission_earned) FROM order_payment_item_allocation a WHERE a.payment_id=p.id)<>l.earned_amount
           OR (SELECT SUM(a.commission_deferred) FROM order_payment_item_allocation a WHERE a.payment_id=p.id)<>l.deferred_amount)))))`;
const KIND='legacy-commission-backfill';
const FIELDS=['commission_earned','commission_deferred'];
const ALLOCATION_FIELDS=[...FIELDS,'commission_amount','commission_calculation_json'];
const PROPS=['commissionEarned','commissionDeferred'];
const parse=value=>{try{const result=JSON.parse(value);return result&&typeof result==='object'&&!Array.isArray(result)?result:null;}catch{return null;}};
const int=value=>typeof value==='number'&&Number.isSafeInteger(value);
const id=value=>int(value)&&value>0;
const empty=value=>value==null||value==='';
const without=(row,keys)=>Object.fromEntries(Object.entries(row).filter(([key])=>!keys.includes(key)));
const error=message=>Object.assign(new Error(message),{code:'HISTORICAL_REPAIR_CONFLICT',status:409});
const oldRound=value=>Number((BigInt(value)+50n)/100n*100n);
const changed=(row,target)=>Object.fromEntries(FIELDS.filter(field=>row[field]!==target).map(field=>[field,target]));
const moneyView=row=>({earnedAmount:row.commission_earned,deferredAmount:row.commission_deferred});

function diagnoseLegacyCommissionBackfill(db,ledgerId,rows,scalar){
  if(!id(ledgerId))throw error('历史佣金核对编号无效。');
  const key=KIND+':'+ledgerId;
  const one=(table,value)=>rows(db,`SELECT * FROM ${table} WHERE id=$id`,{$id:value})[0]||null;
  const ledger=one('customer_commission_ledger',ledgerId);
  if(!ledger)throw error('原佣金台账已变化，请重新检查。');
  const evidence={ledger,payment:null,order:null,customer:null,rule:null,allocations:[],audit:null,dependencies:[],amountBlockedReason:''};
  const reply=(proposal,reason)=>({key,kind:KIND,evidence,proposal,reason});
  const matches=rows(db,'SELECT * FROM order_payment WHERE commission_event_key=$event ORDER BY id LIMIT 2',{$event:ledger.event_key});
  const sameEvents=rows(db,'SELECT id FROM customer_commission_ledger WHERE event_key=$event ORDER BY id LIMIT 2',{$event:ledger.event_key});
  if(ledger.event_type!=='legacy_payment_earned'||ledger.source_type!=='order_payment'||empty(ledger.event_key)
      ||matches.length!==1||sameEvents.length!==1)return reply(null,'历史事件不能唯一对应原付款，请保留台账并核对原始凭证；不能按名称或相同金额猜配。');
  const payment=matches[0],order=one('sales_order',payment.order_id),customer=one('customer',payment.customer_id),rule=one('commission_rule_version',payment.commission_rule_version_id);
  Object.assign(evidence,{payment,order,customer,rule});
  const orderPayload=parse(order?.payload_json),paymentPayload=parse(payment.payload_json),ledgerPayload=parse(ledger.payload_json);
  const currency=order?.money_currency_code||order?.commission_currency_code;
  if(!order||!customer||!rule||!orderPayload||!paymentPayload||!ledgerPayload||!currency
      ||ledger.order_id!==payment.order_id||order.id!==payment.order_id||ledger.order_no!==payment.order_no||order.order_no!==payment.order_no
      ||ledger.customer_id!==payment.customer_id||order.customer_id!==payment.customer_id
      ||ledger.rule_version_id!==payment.commission_rule_version_id||order.commission_rule_version_id!==payment.commission_rule_version_id
      ||ledger.period!==payment.commission_period||!/^\d{4}-\d{2}$/.test(ledger.period||'')
      ||ledger.currency_code!==currency||rule.currency_code!==currency
      ||(orderPayload.commissionCurrencyCode&&orderPayload.commissionCurrencyCode!==currency)
      ||(paymentPayload.currencyCode&&paymentPayload.currencyCode!==currency)
      ||(paymentPayload.commissionCurrencyCode&&paymentPayload.commissionCurrencyCode!==currency)
      ||(paymentPayload.commissionRuleVersionId!==undefined&&paymentPayload.commissionRuleVersionId!==rule.id)
      ||(paymentPayload.commissionPeriod!==undefined&&paymentPayload.commissionPeriod!==ledger.period)
      ||(paymentPayload.customerCommissionRate!==undefined&&paymentPayload.customerCommissionRate!==payment.customer_commission_rate)
      ||(paymentPayload.customerCommissionRateLockedAt!==undefined&&paymentPayload.customerCommissionRateLockedAt!==payment.customer_commission_rate_locked_at)
      ||paymentPayload.commissionEventKey!==ledger.event_key)
    return reply(null,'原付款与台账的订单、客户、币种、规则版本或历史账期存在冲突，不能自动修复。');
  if(ledger.payment_id!==payment.id&&one('order_payment',ledger.payment_id))return reply(null,'旧付款编号仍指向另一条现存付款，关联证据冲突，不能自动改绑。');
  const linkChanges=ledger.payment_id===payment.id?[]:[{id:ledger.id,paymentIdBefore:ledger.payment_id,paymentIdAfter:payment.id}];
  const copies=(orderPayload.paymentRecords||[]).filter(record=>record?.commissionEventKey===ledger.event_key);
  const baseProposal=()=>({type:KIND,money:false,ledgerId:ledger.id,paymentId:payment.id,customerId:customer.id,
    customerName:customer.name,customer:customer.name,orderNo:order.order_no,currencyCode:currency,currency,
    sourcePeriod:ledger.period,period:ledger.period,before:moneyView(payment),after:moneyView(payment),
    paymentChanges:[],allocationChanges:[],ledgerLinkChanges:linkChanges,orderPayloadChange:null});
  const selectedAllocations=rows(db,'SELECT * FROM order_payment_item_allocation WHERE payment_id=$payment ORDER BY id',{$payment:payment.id});
  evidence.allocations=selectedAllocations;
  const allocationMismatch=selectedAllocations.length>0&&FIELDS.some(field=>selectedAllocations.every(row=>int(row[field]))
    &&selectedAllocations.reduce((sum,row)=>sum+BigInt(row[field]),0n)!==BigInt(field==='commission_earned'?ledger.earned_amount:ledger.deferred_amount));
  const amountMismatch=payment.commission_earned!==ledger.earned_amount||payment.commission_deferred!==ledger.deferred_amount||allocationMismatch;
  const tables=new Map();
  const exists=table=>{if(!tables.has(table))tables.set(table,Boolean(scalar(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=$table",{$table:table},0)));return tables.get(table);};
  const dependency=(label,table,sql,params)=>{if(exists(table)&&scalar(db,sql,params,0))evidence.dependencies.push(label);};
  const params={$customer:customer.id,$currency:currency,$period:ledger.period,$order:order.id,$no:order.order_no,$payment:payment.id};
  function moneyProblem(){
    if(moneyFormatVersion(db,scalar)!==1)return '当前金额格式不属于已证明的旧主单位舍入路径，不能按当前单位解释原审计金额。';
    if(currency!=='NGN'||rule.money_step!==100||rule.rule_type!=='product_rate'||rule.basis_type!=='actual_payment'||rule.fulfillment_type!=='monthly')return '原规则不是已证明的奈拉百元舍入历史商品比例月结，不能套用修复。';
    const snapshot=parse(rule.snapshot_json);
    if(!snapshot||snapshot.payloadVersion!==1||snapshot.currencyCode!==currency||snapshot.moneyStep!==100
        ||snapshot.type!=='product_rate'||snapshot.basis!=='actual_payment'||snapshot.fulfillmentType!=='monthly')return '原规则版本快照缺少一致的旧舍入依据。';
    if(ledger.actor!=='system-migration'||ledgerPayload.migrated!==true||!int(ledgerPayload.preservedEarnedAmount)
        ||ledgerPayload.preservedEarnedAmount!==ledger.earned_amount||ledger.earned_amount!==ledger.deferred_amount
        ||!int(ledger.earned_amount)||ledger.earned_amount<0||ledger.status!=='posted')return '台账不是可验证的系统迁移保留权益，不能覆盖历史佣金。';
    if(!empty(payment.deleted_at)||!empty(order.deleted_at)||!empty(order.voided_at)||paymentPayload.reversal||paymentPayload.restoration)return '付款或原订单存在作废、删除、恢复等生命周期，不能按普通收款修复。';
    if(paymentPayload.legacyAllocationsSynthesized&&paymentPayload.legacyAllocationsSynthesized!==true)return '合成分配来源标记不明确，不能自动重建。';
    if(copies.length!==1)return '原订单中没有唯一同事件付款快照，不能安全同步。';
    if((copies[0].commissionRuleVersionId!==undefined&&copies[0].commissionRuleVersionId!==rule.id)
        ||(copies[0].commissionPeriod!==undefined&&copies[0].commissionPeriod!==ledger.period)
        ||(copies[0].customerCommissionRate!==undefined&&copies[0].customerCommissionRate!==payment.customer_commission_rate)
        ||(copies[0].customerCommissionRateLockedAt!==undefined&&copies[0].customerCommissionRateLockedAt!==payment.customer_commission_rate_locked_at))return '原订单付款副本的历史规则、账期或费率快照冲突。';
    if(['commission_deduction','commission_balance_deduction','commission_auto_deduction','commission_wallet_credit','commission_recovery_applied'].some(field=>Number(payment[field]||0)!==0)
        ||['deduction_amount','wallet_amount','offline_amount','recovery_amount','balance_delta','recovery_delta'].some(field=>Number(ledger[field]||0)!==0)
        ||['prepaymentDeduction','commissionDeduction','commissionBalanceDeduction','commissionAutoDeduction','commissionRecoveryApplied'].some(field=>Number(paymentPayload[field]||0)!==0))return '原付款涉及佣金支付、钱包、抵扣、预收或追偿资金，不能仅修复计佣表示。';
    if(!FIELDS.every(field=>int(payment[field])&&(payment[field]===ledger.earned_amount||payment[field]===oldRound(ledger.earned_amount))))return '当前付款差异不严格符合原百元舍入，不能假定它属于同一兼容问题。';
    dependency('原账期已复核或关闭','customer_commission_period','SELECT 1 FROM customer_commission_period WHERE period=$period AND status<>\'open\' LIMIT 1',params);
    dependency('已有佣金应付单','customer_commission_payable','SELECT 1 FROM customer_commission_payable WHERE customer_id=$customer AND currency_code=$currency AND period=$period LIMIT 1',params);
    dependency('已有佣金结算记录','customer_commission_settlement','SELECT 1 FROM customer_commission_settlement WHERE customer_id=$customer AND period=$period LIMIT 1',params);
    dependency('已有客户佣金调整','customer_commission_adjustment','SELECT 1 FROM customer_commission_adjustment WHERE customer_id=$customer AND currency_code=$currency AND period=$period LIMIT 1',params);
    dependency('原订单已有财务补正','financial_adjustment','SELECT 1 FROM financial_adjustment WHERE order_no=$no LIMIT 1',params);
    dependency('原订单已有退货','return_order','SELECT 1 FROM return_order WHERE source_order_no=$no LIMIT 1',params);
    dependency('已有退货累计依据','commission_return_state','SELECT 1 FROM commission_return_state WHERE order_id=$order LIMIT 1',params);
    dependency('已有计佣分摊补正','commission_allocation_correction','SELECT 1 FROM commission_allocation_correction WHERE order_id=$order LIMIT 1',params);
    dependency('已有客户合并关系','customer_commission_merge','SELECT 1 FROM customer_commission_merge WHERE source_customer_id=$customer OR target_customer_id=$customer LIMIT 1',params);
    dependency('已有不同佣金生命周期或资金事件','customer_commission_ledger',`SELECT 1 FROM customer_commission_ledger WHERE order_id=$order AND id<>$ledger
      AND (event_type<>'legacy_payment_earned' OR deduction_amount<>0 OR wallet_amount<>0 OR offline_amount<>0 OR recovery_amount<>0 OR recovery_delta<>0 OR balance_delta<>0) LIMIT 1`,{...params,$ledger:ledger.id});
    dependency('已有预收或余额核销资金','customer_fund_movement',"SELECT 1 FROM customer_fund_movement WHERE target_type='order_payment' AND target_id=$payment LIMIT 1",params);
    dependency('已有订单预收核销','customer_fund_order_application','SELECT 1 FROM customer_fund_order_application WHERE order_id=$order LIMIT 1',params);
    dependency('已有佣金相关资金付款','finance_transaction',"SELECT 1 FROM finance_transaction WHERE source_type IN ('customer_commission','commission_payment','commission_settlement','customer_commission_payment','customer_commission_payable') AND (source_id=CAST($payment AS TEXT) OR source_id=CAST($customer AS TEXT) OR source_id=$no) LIMIT 1",params);
    if(evidence.dependencies.length)return evidence.dependencies.join('、')+'，金额修复需要另行核对受影响凭证。';
    return '';
  }
  let proposal=baseProposal(),blocked=amountMismatch?moneyProblem():'';
  if(amountMismatch&&!blocked){
    const auditRows=rows(db,"SELECT * FROM audit_log WHERE entity_no=$no AND created_at=$time AND action IN ('订单收款','订单还款') ORDER BY id LIMIT 2",{$no:order.order_no,$time:payment.pay_time});
    if(auditRows.length!==1)blocked='找不到唯一的原始收款审计，不能替用户选择历史佣金金额。';
    else{
      evidence.audit=auditRows[0];
      const auditPayload=parse(evidence.audit.payload_json),record=auditPayload?.detail?.paymentRecord;
      const after=auditPayload?.after&&typeof auditPayload.after==='object'?auditPayload.after:parse(auditPayload?.afterJson);
      const auditCopy=(after?.paymentRecords||[]).filter(value=>value?.time===payment.pay_time);
      const samePayment=value=>value&&value.time===payment.pay_time&&value.amount===payment.amount&&value.cashAmount===payment.cash_amount
        &&Number(value.returnDeduction||0)===Number(payment.return_deduction||0)&&Number(value.commissionDeduction||0)===0;
      const originalFacts=value=>value&&PROPS.every(prop=>value[prop]===undefined||value[prop]===ledger.earned_amount)
        &&(value.customerCommissionRate===undefined||value.customerCommissionRate===payment.customer_commission_rate)
        &&(value.customerCommissionRateLockedAt===undefined||value.customerCommissionRateLockedAt===payment.customer_commission_rate_locked_at)
        &&(value.commissionEventKey===undefined||value.commissionEventKey===ledger.event_key)
        &&(value.commissionRuleVersionId===undefined||value.commissionRuleVersionId===rule.id)
        &&(value.commissionPeriod===undefined||value.commissionPeriod===ledger.period)
        &&(value.currencyCode===undefined||value.currencyCode===currency)
        &&(value.commissionCurrencyCode===undefined||value.commissionCurrencyCode===currency)
        &&(value.allocations===undefined||Array.isArray(value.allocations)&&value.allocations.every(allocation=>
          allocation&&PROPS.every(prop=>allocation[prop]===undefined||allocation[prop]===allocation.commissionAmount)
          &&(allocation.commissionRuleVersionId===undefined||allocation.commissionRuleVersionId===rule.id)
          &&(allocation.commissionEventKey===undefined||allocation.commissionEventKey===ledger.event_key)));
      const synthetic=paymentPayload.legacyAllocationsSynthesized===true;
      if(!samePayment(record)||!after||after.id!==order.id||after.orderNo!==order.order_no||auditCopy.length!==1
          ||!samePayment(auditCopy[0])||(!synthetic&&(record.customerCommissionRate!==payment.customer_commission_rate
          ||record.customerCommissionRateLockedAt!==payment.customer_commission_rate_locked_at)))
        blocked='原始收款审计的现金、时间、原订单或费率快照不一致，不能自动修复。';
      else if(!originalFacts(record)||!originalFacts(auditCopy[0])
          ||(auditPayload.afterJson!==undefined&&checksum(parse(auditPayload.afterJson))!==checksum(after)))
        blocked='原始收款审计两份付款副本的已计佣金、原分配、费率或事件事实存在保存副本冲突，不能覆盖原业务提交。';
      else{
        const allocations=selectedAllocations;
        evidence.allocations=allocations;
        let original=record.allocations,reconstruction=null;
        if(synthetic){
          if((record.allocations?.length||0)||(auditCopy[0].allocations?.length||0))blocked='原始收款审计已有商品分配，不能把不同原记录当作合成分配重建。';
          const orderItems=rows(db,'SELECT * FROM sales_order_item WHERE order_id=$order ORDER BY id',{$order:order.id});
          evidence.orderItems=orderItems;
          let baseTotal=0n,earnedTotal=0n;original=[];
          if(!allocations.length||!int(payment.amount)||payment.amount!==payment.cash_amount||Number(payment.return_deduction||0)!==0
              ||ledger.base_amount!==payment.cash_amount||paymentPayload.customerCommissionRate!==payment.customer_commission_rate
              ||paymentPayload.customerCommissionRateLockedAt!==payment.customer_commission_rate_locked_at)blocked='原保存的收款基数和整单费率快照不完整，不能重建合成分配。';
          for(const allocation of allocations){
            if(blocked)break;
            const payload=parse(allocation.payload_json),items=orderItems.filter(item=>item.line_id===allocation.order_line_id),copies=(orderPayload.items||[]).filter(item=>item.lineId===allocation.order_line_id);
            let rate;try{rate=decimalRatio(allocation.customer_commission_rate,{legacyNumber:true,exponent:true});}catch{blocked='冻结分配费率无效。';break;}
            if(!payload||items.length!==1||copies.length!==1||items[0].goods_id!==allocation.goods_id||copies[0].goodsId!==allocation.goods_id
                ||payload.customerCommissionRate!==allocation.customer_commission_rate
                ||(copies[0].customerCommissionRate!==undefined?copies[0].customerCommissionRate!==allocation.customer_commission_rate
                  :items[0].customer_commission_rate!==0&&items[0].customer_commission_rate!==allocation.customer_commission_rate)
                ||payment.customer_commission_rate!==allocation.customer_commission_rate
                ||rate.numerator!==1n||rate.denominator!==20n||!int(allocation.payment_amount)||allocation.payment_amount<=0
                ||allocation.commission_base!==allocation.payment_amount||payload.paymentAmount!==allocation.payment_amount||payload.commissionBase!==allocation.commission_base){blocked='合成分配的商品行、基数或统一原5%费率不能相互印证。';break;}
            const numerator=BigInt(allocation.commission_base)*rate.numerator;
            if(numerator%rate.denominator!==0n){blocked='原冻结费率计算存在尾差，不能猜测商品分配。';break;}
            const earned=Number(numerator/rate.denominator);
            if(!int(earned)||allocation.commission_amount!==oldRound(earned)||payload.commissionAmount!==oldRound(earned)){
              blocked='现有合成计佣值不是原冻结公式的百元舍入，不能自动重建。';break;}
            baseTotal+=BigInt(allocation.payment_amount);earnedTotal+=BigInt(earned);
            original.push({orderLineId:allocation.order_line_id,goodsId:allocation.goods_id,paymentAmount:allocation.payment_amount,
              commissionBase:allocation.commission_base,customerCommissionRate:allocation.customer_commission_rate,commissionAmount:earned});
          }
          if(!blocked&&(baseTotal!==BigInt(payment.cash_amount)||earnedTotal!==BigInt(ledger.earned_amount)))blocked='原收款分摊基数或重建计佣总额不能守恒，保留原权益并继续核对。';
          reconstruction={version:1,source:'frozen-payment-allocation-rate',rate:'0.05',preservedEarnedAmount:ledger.earned_amount,paymentEventKey:ledger.event_key};
        }else if(!Array.isArray(original)||!original.length||checksum(original)!==checksum(auditCopy[0].allocations)){
          blocked='原始收款审计缺少互相一致的商品计佣分配。';original=[];
        }
        const byLine=new Map();
        for(const value of original){if(typeof value.orderLineId!=='string'||byLine.has(value.orderLineId)||!int(value.commissionAmount)||value.commissionAmount<0){blocked='原始分配的行身份或计佣金额不完整、重复或非整数。';break;}byLine.set(value.orderLineId,value);}
        const total=original.every(value=>int(value.commissionAmount))?original.reduce((sum,value)=>sum+BigInt(value.commissionAmount),0n):-1n;
        if(!blocked&&total!==BigInt(ledger.earned_amount))blocked='原始商品计佣合计与台账保留权益不一致，不能重算或覆盖。';
        if(!blocked&&allocations.length!==byLine.size)blocked='原始商品计佣与当前分配行数量不一致。';
        const currentLines=new Set(allocations.map(allocation=>allocation.order_line_id));
        if(!blocked&&(currentLines.size!==allocations.length||currentLines.size!==byLine.size
            ||[...currentLines].some(line=>!byLine.has(line))))blocked='当前付款分配的商品行重复或缺失，不能以相同数量代替唯一完整的原始分配。';
        const makeCopies=(value,known)=>{
          const copyAllocations=Array.isArray(value?.allocations)&&value.allocations.length?value.allocations
            :synthetic&&(value?.allocations===undefined||Array.isArray(value?.allocations))?paymentPayload.allocations:null;
          if(!Array.isArray(copyAllocations)||copyAllocations.length!==byLine.size)return null;
          const seen=new Set();
          for(const allocation of copyAllocations){const saved=byLine.get(allocation?.orderLineId);if(!saved||seen.has(saved.orderLineId)||allocation.goodsId!==saved.goodsId||allocation.commissionAmount!==(synthetic?oldRound(saved.commissionAmount):saved.commissionAmount)
              ||(allocation.customerCommissionRate!==undefined&&allocation.customerCommissionRate!==saved.customerCommissionRate)
              ||(allocation.commissionRuleVersionId!==undefined&&allocation.commissionRuleVersionId!==rule.id)
              ||!PROPS.every(prop=>allocation[prop]===undefined||allocation[prop]===saved.commissionAmount||allocation[prop]===oldRound(saved.commissionAmount)))return null;seen.add(saved.orderLineId);}
          if(!PROPS.every(prop=>value[prop]===undefined||value[prop]===ledger.earned_amount||value[prop]===oldRound(ledger.earned_amount)))return null;
          return {...value,...known,...(synthetic?{legacyAllocationReconstruction:reconstruction}:{}),allocations:copyAllocations.map(allocation=>({...allocation,
            ...(synthetic?{commissionAmount:byLine.get(allocation.orderLineId).commissionAmount,commissionCalculation:reconstruction}:{}),
            commissionEarned:byLine.get(allocation.orderLineId).commissionAmount,commissionDeferred:byLine.get(allocation.orderLineId).commissionAmount}))};
        };
        for(const allocation of allocations){
          if(blocked)break;
          const saved=byLine.get(allocation.order_line_id),payload=parse(allocation.payload_json),calculation=empty(allocation.commission_calculation_json)?null:parse(allocation.commission_calculation_json);
          if(!saved||!payload||allocation.order_id!==order.id||allocation.order_no!==order.order_no||allocation.goods_id!==saved.goodsId
              ||allocation.customer_commission_rate!==saved.customerCommissionRate||allocation.payment_amount!==saved.paymentAmount
              ||allocation.commission_base!==saved.commissionBase||allocation.commission_amount!==(synthetic?oldRound(saved.commissionAmount):saved.commissionAmount)
              ||(allocation.commission_rule_version_id!==rule.id&&!(synthetic&&allocation.commission_rule_version_id==null&&payload.commissionRuleVersionId===undefined))||payload.orderLineId!==saved.orderLineId||payload.goodsId!==saved.goodsId
              ||payload.commissionAmount!==(synthetic?oldRound(saved.commissionAmount):saved.commissionAmount)||!FIELDS.every(field=>int(allocation[field])&&(allocation[field]===saved.commissionAmount||allocation[field]===oldRound(saved.commissionAmount)
                ||(synthetic&&field==='commission_deferred'&&allocation[field]===0&&payload.commissionDeferred===undefined)))
              ||['commission_deduction','commission_wallet_credit','commission_recovery_applied'].some(field=>Number(allocation[field]||0)!==0)
              ||(calculation&&(calculation.migrated!==1||calculation.preserved!==1||Object.keys(calculation).some(key=>!['migrated','preserved'].includes(key)))))
            {blocked='当前分配的原始行、金额、费率或计算证据不严格符合旧持久化舍入路径。';break;}
          const fields=changed(allocation,saved.commissionAmount);
          if(synthetic){fields.commission_amount=saved.commissionAmount;fields.commission_calculation_json=JSON.stringify(reconstruction);}
          const payloadAfter=JSON.stringify({...payload,...(synthetic?{commissionAmount:saved.commissionAmount,commissionCalculation:reconstruction}:{}),commissionEarned:saved.commissionAmount,commissionDeferred:saved.commissionAmount});
          if(Object.keys(fields).length||payloadAfter!==allocation.payload_json)proposal.allocationChanges.push({id:allocation.id,orderLineId:allocation.order_line_id,
            fields,expected:Object.fromEntries(Object.keys(fields).map(field=>[field,allocation[field]])),payloadBefore:allocation.payload_json,payloadAfter});
        }
        const known={commissionEarned:ledger.earned_amount,commissionDeferred:ledger.deferred_amount};
        const updatedPayment=makeCopies(paymentPayload,known),updatedCopy=makeCopies(copies[0],known);
        if(!blocked&&(!updatedPayment||!updatedCopy||!samePayment(copies[0])))blocked='付款和原订单中的唯一同事件快照不完整，不能安全同步。';
        if(!blocked){
          const fields=changed(payment,ledger.earned_amount);
          proposal.paymentChanges=[{id:payment.id,fields,expected:Object.fromEntries(Object.keys(fields).map(field=>[field,payment[field]])),
            payloadBefore:payment.payload_json,payloadAfter:JSON.stringify(updatedPayment)}];
          proposal.orderPayloadChange={id:order.id,before:order.payload_json,
            after:JSON.stringify({...orderPayload,paymentRecords:orderPayload.paymentRecords.map(value=>value===copies[0]?updatedCopy:value)})};
          proposal.money=true;proposal.after={earnedAmount:ledger.earned_amount,deferredAmount:ledger.deferred_amount};
          if(synthetic)proposal.reconstructedAllocations=true;
        }
      }
    }
  }
  evidence.amountBlockedReason=blocked;
  if(blocked)proposal=baseProposal();
  if(!proposal.money&&!proposal.ledgerLinkChanges.length)return reply(null,blocked||'这条旧版付款、计佣表示和台账关联已经一致。');
  proposal.guard={ledgerHash:checksum(without(ledger,['payment_id'])),paymentHash:checksum(without(payment,[...FIELDS,'payload_json'])),
    orderHash:checksum(without(order,['payload_json'])),allocationHashes:Object.fromEntries(evidence.allocations.map(row=>[row.id,checksum(without(row,[...ALLOCATION_FIELDS,'payload_json']))]))};
  proposal.evidenceHash=checksum(evidence);
  return reply(proposal,proposal.money?(proposal.reconstructedAllocations?'原记录未分商品计佣；按已保存的收款分摊和原5%费率重建商品计佣，总佣金'+ledger.earned_amount+' '+currency+'不变。请管理员明确核对重建方案，原现金、费率和台账保持。':'按原始收款审计恢复旧版字段的计佣表示，保留原台账权益、费率、现金和月结规则；付款关联按唯一历史事件恢复。')
    :'按唯一历史事件恢复付款关联，所有金额保持不变。'+(blocked?'金额仍需核对：'+blocked:''));
}

function applyLegacyCommissionBackfill(db,proposal,repairId,actor,rows,scalar){
  if(proposal?.type!==KIND||!id(proposal.ledgerId)||!id(proposal.paymentId)||!((typeof repairId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(repairId))||id(repairId))||typeof actor!=='string'||!actor.trim())throw error('旧版佣金修复参数无效。');
  const one=(table,value)=>rows(db,`SELECT * FROM ${table} WHERE id=$id`,{$id:value})[0];
  const ledger=one('customer_commission_ledger',proposal.ledgerId),payment=one('order_payment',proposal.paymentId),order=one('sales_order',proposal.orderPayloadChange?.id||ledger?.order_id);
  const allocations=(proposal.allocationChanges||[]).map(change=>one('order_payment_item_allocation',change.id));
  const guards=ledger&&payment&&order&&proposal.guard
    &&checksum(without(ledger,['payment_id']))===proposal.guard.ledgerHash
    &&checksum(without(payment,[...FIELDS,'payload_json']))===proposal.guard.paymentHash
    &&checksum(without(order,['payload_json']))===proposal.guard.orderHash
    &&allocations.every(row=>row&&checksum(without(row,[...ALLOCATION_FIELDS,'payload_json']))===proposal.guard.allocationHashes[row.id]);
  const matchesAfter=(row,change)=>row&&Object.entries(change.fields).every(([field,value])=>row[field]===value)&&row.payload_json===change.payloadAfter;
  const after=guards&&(proposal.paymentChanges||[]).every(change=>matchesAfter(payment,change))
    &&(proposal.allocationChanges||[]).every((change,index)=>matchesAfter(allocations[index],change))
    &&(proposal.ledgerLinkChanges||[]).every(change=>ledger.payment_id===change.paymentIdAfter)
    &&(!proposal.orderPayloadChange||order.payload_json===proposal.orderPayloadChange.after);
  const result=alreadyApplied=>({repaired:true,alreadyApplied,kind:KIND,customerId:proposal.customerId,customerName:proposal.customerName,orderNo:proposal.orderNo,
    currencyCode:proposal.currencyCode,paymentId:proposal.paymentId,ledgerId:proposal.ledgerId,before:proposal.before,after:proposal.after,
    paymentChangeCount:proposal.paymentChanges.length,allocationChangeCount:proposal.allocationChanges.length,ledgerLinkChangeCount:proposal.ledgerLinkChanges.length,
    reconstructedAllocations:proposal.reconstructedAllocations===true,earnedDelta:0});
  const assertConservation=expectedLines=>{
    if(!proposal.money)return;
    const saved=one('order_payment',proposal.paymentId),items=rows(db,'SELECT * FROM order_payment_item_allocation WHERE payment_id=$id ORDER BY id',{$id:proposal.paymentId});
    const lines=new Set(items.map(item=>item.order_line_id));
    const shapeChanged=expectedLines&&(lines.size!==expectedLines.size||[...lines].some(line=>!expectedLines.has(line)));
    if(!saved||saved.commission_earned!==ledger.earned_amount||saved.commission_deferred!==ledger.deferred_amount
        ||!items.length||lines.size!==items.length||shapeChanged)
      throw error('修复后付款分配身份或计佣合计不守恒，整个修复必须回滚。');
    for(const[field,target]of [['commission_earned',ledger.earned_amount],['commission_deferred',ledger.deferred_amount],['commission_amount',ledger.earned_amount]])
      if(!int(target)||!items.every(item=>int(item[field]))||items.reduce((sum,item)=>sum+BigInt(item[field]),0n)!==BigInt(target))
        throw error('修复后商品计佣与原台账权益不守恒，整个修复必须回滚。');
  };
  if(after){assertConservation();return result(true);}
  const current=diagnoseLegacyCommissionBackfill(db,proposal.ledgerId,rows,scalar);
  if(!current.proposal||checksum(current.proposal)!==checksum(proposal))throw error('原始证据、资金依赖或待修字段已变化，请重新检查旧版佣金记录。');
  const update=(table,change)=>{
    if(Object.keys(change.fields).some(field=>!(table==='order_payment'?FIELDS:ALLOCATION_FIELDS).includes(field)))throw error('旧版佣金修复包含未经允许的字段。');
    const values={$id:change.id,$payload:change.payloadAfter,$beforePayload:change.payloadBefore,$event:ledger.event_key,$payment:payment.id};
    const set=['payload_json=$payload'],where=['id=$id','payload_json IS $beforePayload'];
    for(const[field,value]of Object.entries(change.fields)){values['$new_'+field]=value;values['$old_'+field]=change.expected[field];set.push(field+'=$new_'+field);where.push(field+' IS $old_'+field);}
    where.push(table==='order_payment'?'commission_event_key=$event':'payment_id=$payment');
    db.run(`UPDATE ${table} SET ${set.join(',')} WHERE ${where.join(' AND ')}`,values);
    if(Number(scalar(db,'SELECT changes()',{},0))!==1)throw error('旧版佣金待修字段已改变，整个修复必须回滚。');
  };
  for(const change of proposal.paymentChanges)update('order_payment',change);
  for(const change of proposal.allocationChanges)update('order_payment_item_allocation',change);
  if(proposal.orderPayloadChange){const change=proposal.orderPayloadChange;
    db.run('UPDATE sales_order SET payload_json=$after WHERE id=$id AND order_no=$no AND payload_json IS $before',{$after:change.after,$id:change.id,$no:proposal.orderNo,$before:change.before});
    if(Number(scalar(db,'SELECT changes()',{},0))!==1)throw error('原订单付款快照已变化，整个修复必须回滚。');}
  for(const change of proposal.ledgerLinkChanges){
    db.run('UPDATE customer_commission_ledger SET payment_id=$after WHERE id=$id AND payment_id IS $before AND event_key=$event AND source_id IS $source AND payload_json IS $payload',
      {$after:change.paymentIdAfter,$id:change.id,$before:change.paymentIdBefore,$event:ledger.event_key,$source:ledger.source_id,$payload:ledger.payload_json});
    if(Number(scalar(db,'SELECT changes()',{},0))!==1)throw error('旧台账付款关联已变化，整个修复必须回滚。');}
  if(checksum(without(one('customer_commission_ledger',proposal.ledgerId),['payment_id']))!==proposal.guard.ledgerHash)throw error('历史台账权益或原始事件不得改变。');
  assertConservation(new Set(current.evidence.allocations.map(item=>item.order_line_id)));
  return result(false);
}
module.exports={candidateSql,diagnoseLegacyCommissionBackfill,applyLegacyCommissionBackfill};
