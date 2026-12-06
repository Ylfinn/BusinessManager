const { calculateMonthlyDelta, businessPeriod, nextNaturalMonth } = require("../shared/customer-commission");
const { applyReturnWalletDelta } = require("../shared/commission-return");
const { splitMoneyAmount, cumulativeProration } = require("../shared/commission-allocation");
const parse = value => { try { return JSON.parse(value || "{}"); } catch { return {}; } };
const n = value => Number(value || 0);

// Candidate discovery stays in SQLite. Diagnosis only loads the selected
// customer/rule/period or source document and its evidence.
const candidateSql = `
 SELECT 'monthly-lifecycle:' || MIN(l.id) AS issueKey,'monthly-lifecycle' AS kind,
   MAX(l.customer_name_snapshot) || ' ' || l.period AS businessNo,'月阶梯生命周期权益核对' AS title
 FROM customer_commission_ledger l
 JOIN commission_rule_version v ON v.id=l.rule_version_id
 WHERE l.event_type IN ('earn','monthly_delta') AND v.rule_type='monthly_tier'
   AND EXISTS (SELECT 1 FROM customer_commission_ledger x WHERE x.customer_id=l.customer_id
     AND x.rule_version_id=l.rule_version_id AND x.currency_code=l.currency_code
     AND x.event_type IN ('deletion','restoration') AND x.source_type='sales_order'
     AND COALESCE(json_extract(x.payload_json,'$.monthlyLifecycle'),0)=0)
 GROUP BY l.customer_id,l.rule_version_id,l.currency_code,l.period
 UNION ALL
 SELECT 'payable-recovery:' || p.id,'payable-recovery',p.payable_no,'已结算佣金抵偿追偿核对'
 FROM customer_commission_payable p JOIN customer_commission_ledger l
   ON l.event_key='customer-commission:settlement:' || p.id
 WHERE p.status IN ('paid','credited') AND p.recovery_amount>0
   AND json_type(l.payload_json,'$.recoveryOffset') IS NULL
 UNION ALL
 SELECT 'settled-deferred:' || p.id,'settled-deferred',p.payable_no,'结算后新增待付权益需核对'
 FROM customer_commission_payable p JOIN customer_commission_ledger settled
   ON settled.event_key='customer-commission:settlement:' || p.id
 WHERE p.status IN ('paid','credited') AND 0 <> (
   SELECT COALESCE(SUM(added.deferred_amount),0) FROM customer_commission_ledger added WHERE added.customer_id=p.customer_id
     AND added.currency_code=p.currency_code AND added.period=p.period AND added.id>settled.id
     AND added.status IN ('posted','settled') AND added.event_type<>'settlement' AND added.deferred_amount<>0)
 UNION ALL
 SELECT 'inactive-return:' || r.id,'inactive-return',r.return_no,'无效原单的历史退货核对'
 FROM return_order r LEFT JOIN sales_order s ON s.order_no=r.source_order_no
 WHERE COALESCE(r.deleted_at,'')='' AND COALESCE(r.source_order_no,'')<>''
   AND (s.id IS NULL OR COALESCE(s.deleted_at,'')<>'' OR s.status='已作废')
 UNION ALL
 SELECT 'sales-return-base:' || r.id,'sales-return-base',r.return_no,'退货销售提成基数核对'
 FROM return_order r WHERE COALESCE(r.deleted_at,'')='' AND r.sales_commission_rate>0
   AND json_type(r.payload_json,'$.grossReturnAmount') IN ('integer','real')
   AND json_extract(r.payload_json,'$.grossReturnAmount')<>r.deduction_amount
   AND COALESCE(json_extract(r.payload_json,'$.salesCommissionAlgorithmVersion'),1)<2
 UNION ALL
 SELECT 'mobile-intent:' || o.id,'mobile-intent',o.order_no,'旧版移动订单意图证据不足（争议时核对）'
 FROM sales_order o WHERE COALESCE(o.deleted_at,'')='' AND EXISTS (
   SELECT 1 FROM mobile_order_submission s WHERE s.order_id=o.id AND s.protocol_version<4)
`;

function diagnoseFix23(db, key, rows, scalar, hooks) {
  const [kind, rawId] = key.split(":"), id = Number(rawId);
  if (!["monthly-lifecycle","payable-recovery","settled-deferred","inactive-return","sales-return-base","mobile-intent"].includes(kind)) return null;
  const one = (table, id) => rows(db, `SELECT * FROM ${table} WHERE id=$id`, {$id:id})[0];
  let evidence = {}, proposal = null, reason;
  const periodState = period => String(scalar(db,"SELECT status FROM customer_commission_period WHERE period=$p",{$p:period},"open"));
  const paid = (customerId,currency,period) => Boolean(scalar(db,`SELECT 1 FROM customer_commission_payable WHERE customer_id=$id AND currency_code=$c AND period=$p AND status IN ('paid','credited')`,{$id:customerId,$c:currency,$p:period},0));
  function openPeriod(timeZone) {
    let period = businessPeriod(new Date().toISOString(),timeZone);
    while (["closed","reviewed"].includes(periodState(period))) period=nextNaturalMonth(period);
    return period;
  }
  function accountEvidence(customerId,currency) {
    const customer=one("customer",customerId);
    const ledger=rows(db,"SELECT * FROM customer_commission_ledger WHERE customer_id=$id AND currency_code=$c AND status IN ('posted','settled') ORDER BY id",{$id:customerId,$c:currency});
    const account=rows(db,"SELECT * FROM customer_commission_account WHERE customer_id=$id AND currency_code=$c",{$id:customerId,$c:currency})[0];
    Object.assign(evidence,{customer,account,ledger});
    if (!customer || !account || ledger.reduce((s,l)=>s+n(l.recovery_delta),0)!==n(account.recovery_balance)
        || ledger.reduce((s,l)=>s+n(l.balance_delta),0)!==n(account.available_balance)) throw Error("请先核对分币种账户与完整佣金账本。");
    return {customer,ledger,account};
  }
  const baseProposal=(customer,account,currency,rule)=>({type:"commission-correction",money:true,customerId:customer.id,customerName:customer.name,currencyCode:currency,
    ruleVersionId:rule?.id,businessTimeZone:rule?.businessTimeZone || "Africa/Lagos",
    before:{availableBalance:n(account.available_balance),recoveryBalance:n(account.recovery_balance)},
    after:{availableBalance:n(account.available_balance),recoveryBalance:n(account.recovery_balance)}});
  try {
    if (!Number.isSafeInteger(id) || id<=0) throw Error("历史检查标识无效。");
    if(kind==='mobile-intent') {
      evidence={order:one('sales_order',id),receipts:rows(db,'SELECT actor_type,actor_id,submission_id,protocol_version,order_no,created_at FROM mobile_order_submission WHERE order_id=$id',{$id:id})};
      reason='旧版没有保存稳定客户选择和确认报价的完整证据，这不代表订单必然错误。存在客户或报价争议时请核对原始凭证；不自动修改客户、单价或金额。';
    } else if (kind==='settled-deferred') {
      const payable=one('customer_commission_payable',id);
      const settlement=payable && rows(db,"SELECT * FROM customer_commission_ledger WHERE event_key=$key",{$key:'customer-commission:settlement:'+id})[0];
      if(!payable || !settlement) throw Error('原应付或结算凭证缺失。');
      const entries=rows(db,`SELECT * FROM customer_commission_ledger WHERE customer_id=$customer
        AND currency_code=$currency AND period=$period AND status IN ('posted','settled') ORDER BY id`,
        {$customer:payable.customer_id,$currency:payable.currency_code,$period:payable.period});
      const additions=entries.filter(entry=>entry.id>settlement.id && entry.event_type!=='settlement' && n(entry.deferred_amount)!==0);
      evidence={payable,settlement,entries,additions,unreviewedDeferred:additions.reduce((sum,entry)=>sum+n(entry.deferred_amount),0)};
      reason='需要人工核对：原结算后又向同一账期追加了待付权益。请对照原应付单、追加调整与实际支付凭证确认是否仍需补付；不能仅凭账面差额假定未付款或重复发放。原结算不改写，核对完成前禁止关闭或静默跳过该账期。';
    } else if (kind==="monthly-lifecycle") {
      const anchor=one("customer_commission_ledger",id), source=anchor && one("sales_order",anchor.order_id);
      evidence={anchor,source};
      const rule=source && hooks.commissionRuleForOrder(db,parse(source.payload_json));
      if (!rule || rule.type!=="monthly_tier") throw Error("原规则版本快照缺失。");
      const {customer,account,ledger}=accountEvidence(anchor.customer_id,anchor.currency_code);
      const relevant=ledger.filter(l=>n(l.rule_version_id)===n(rule.id) && !["settlement","balance_payment"].includes(l.event_type));
      const period=anchor.period;
      const originals=relevant.filter(l=>["earn","monthly_delta"].includes(l.event_type));
      const periodsFor=l=>[...new Set(originals.filter(o=>o.order_id===l.order_id).map(o=>o.period))];
      let actual=0;
      const byOrder=new Map(),lastDeletion=new Map(),outsideDeferred=new Map();
      for (const line of relevant) {
        const payload=parse(line.payload_json),orderKey=n(line.order_id);
        if(!byOrder.has(orderKey))byOrder.set(orderKey,new Map());
        const balances=byOrder.get(orderKey);let effects=[];
        if (Array.isArray(payload.sourcePeriodDeltas)) {
          effects=payload.sourcePeriodDeltas.map(d=>({period:d.period,earned:-n(d.earnedDelta),deferred:payload.sourcePeriodDeltas.length===1?n(line.deferred_amount):0}));
        } else if (line.source_type==='sales_order' && ['deletion','restoration'].includes(line.event_type)) {
          const source=line.event_type==='deletion'?balances:lastDeletion.get(orderKey);
          if(!source)throw Error('原恢复单缺少可对应的删除分录。');
          effects=[...source].map(([period,value])=>({period,earned:-value.earned,deferred:-value.deferred}));
          if(effects.reduce((sum,e)=>sum+e.earned,0)!==n(line.earned_amount) || effects.reduce((sum,e)=>sum+e.deferred,0)!==n(line.deferred_amount)) throw Error('原生命周期分录与付款、退货分摊不闭合。');
          if(line.event_type==='deletion')lastDeletion.set(orderKey,new Map(effects.map(e=>[e.period,{earned:e.earned,deferred:e.deferred}])));
          const effect=effects.find(e=>e.period===period);
          if(effect && line.period!==period) outsideDeferred.set(line.period,n(outsideDeferred.get(line.period))+effect.deferred);
        } else if (line.source_type==='return_order') {
          const sourcePeriod=payload.sourcePeriod || (periodsFor(line).length===1?periodsFor(line)[0]:null);
          if(!sourcePeriod)throw Error('跨期退货缺少原付款月份的冲销证据。');
          effects=[{period:sourcePeriod,earned:n(line.earned_amount),deferred:n(line.deferred_amount)}];
        } else effects=[{period:payload.sourcePeriod || line.period,earned:n(line.earned_amount),deferred:n(line.deferred_amount)}];
        for(const effect of effects){
          if(effect.period===period)actual+=effect.earned;
          const previous=balances.get(effect.period)||{earned:0,deferred:0};
          balances.set(effect.period,{earned:previous.earned+effect.earned,deferred:previous.deferred+effect.deferred});
        }
      }
      let componentAmount=0;
      if(rule.components?.length) {
        const components=rows(db,`WITH returned AS (SELECT i.source_order_line_id AS lineId,SUM(i.quantity) AS quantity
          FROM return_order_item i JOIN return_order r ON r.id=i.return_id WHERE COALESCE(r.deleted_at,'')='' GROUP BY i.source_order_line_id)
          SELECT p.order_id,a.order_line_id,o.deleted_at,o.voided_at,s.quantity AS sourceQuantity,
            COALESCE(r.quantity,0) AS returnedQuantity,SUM(COALESCE(json_extract(a.commission_calculation_json,'$.componentEarned'),0)) AS componentAmount,
            MIN(json_type(a.commission_calculation_json,'$.componentEarned') IS NOT NULL) AS hasEvidence
          FROM order_payment_item_allocation a JOIN order_payment p ON p.id=a.payment_id
          JOIN sales_order o ON o.id=p.order_id JOIN sales_order_item s ON s.line_id=a.order_line_id
          LEFT JOIN returned r ON r.lineId=a.order_line_id
          WHERE p.commission_period=$p AND p.commission_rule_version_id=$v
            AND p.order_id IN (SELECT order_id FROM customer_commission_ledger WHERE customer_id=$c AND rule_version_id=$v)
            AND COALESCE(json_extract(p.payload_json,'$.reversal'),0)=0 AND COALESCE(json_extract(p.payload_json,'$.restoration'),0)=0
          GROUP BY p.order_id,a.order_line_id`,{$p:period,$v:rule.id,$c:customer.id});
        evidence.components=components;
        if(!components.length || components.some(c=>!c.hasEvidence || c.returnedQuantity>c.sourceQuantity))throw Error('附加奖励缺少完整的原付款或累计退货证据。');
        componentAmount=components.filter(c=>!c.deleted_at && !c.voided_at).reduce((sum,c)=>sum+n(c.componentAmount)-cumulativeProration(n(c.componentAmount),n(c.returnedQuantity),n(c.sourceQuantity),rule.currencyCode),0);
      }
      const base=hooks.commissionEffectivePeriodBase(db,customer.id,rule,period);
      const expected=n(calculateMonthlyDelta({...rule,components:[]},{previousBase:0,nextBase:base}).amount)+componentAmount,delta=expected-actual;
      Object.assign(evidence,{rule,period,base,actual,expected,periodState:periodState(period),settled:paid(customer.id,anchor.currency_code,period)});
      const recordedBase=relevant.filter(l=>l.period===period).reduce((sum,l)=>sum+n(l.base_amount),0);
      proposal=baseProposal(customer,account,anchor.currency_code,rule);
      Object.assign(proposal,{money:delta!==0,sourcePeriod:period,earnedDelta:delta,before:{...proposal.before,earnedAmount:actual,baseAmount:recordedBase},after:{...proposal.after,earnedAmount:expected,baseAmount:base}});
      const locked=evidence.settled || evidence.periodState==="closed";
      if(!locked && base!==recordedBase){proposal.baseAmount=base-recordedBase;proposal.baseReclassification=true;proposal.money=true;}
      const reclassifications=[];
      if (rule.fulfillmentType==="monthly") {
        if(locked && !evidence.settled)throw Error('原账期已关闭但缺少可对应的实际结算凭证。');
        proposal.period=locked?openPeriod(rule.businessTimeZone):period;
        let reclassified=0;
        if(locked) for(const [postingPeriod,value] of outsideDeferred) {
          if(value>=0 || paid(customer.id,anchor.currency_code,postingPeriod))continue;
          if(periodState(postingPeriod)==='closed')throw Error('旧跨期冲销所在账期已关闭但缺少结算去向。');
          reclassified-=value;
          reclassifications.push({...baseProposal(customer,account,anchor.currency_code,rule),period:postingPeriod,sourcePeriod:period,earnedDelta:0,deferredDelta:-value});
        }
        if (locked && delta<0) proposal.recoveryDelta=-delta;
        else proposal.deferredDelta=delta;
        proposal.recoveryDelta=n(proposal.recoveryDelta)+reclassified;
        proposal.after.recoveryBalance+=n(proposal.recoveryDelta);
        if(reclassified)proposal.money=true;
      } else {
        const wallet=applyReturnWalletDelta(proposal.before,-delta);
        Object.assign(proposal,{period:openPeriod(rule.businessTimeZone),balanceDelta:wallet.balanceDelta,recoveryDelta:wallet.recoveryDelta,walletLedgerDelta:wallet.balanceDelta});
        Object.assign(proposal.after,{availableBalance:wallet.availableBalance,recoveryBalance:wallet.recoveryBalance});
      }
      reason=proposal.money ? "按原客户、规则版本、币种及账期的净基数追加权益差额；未兑现的跨期负数转入追偿，保留付款分摊和历史分录。" : "原账期累计权益已一致，仅登记核对结果。";
      if(reclassifications.length) {
        for(const entry of reclassifications){entry.before=proposal.after;entry.after=proposal.after;}
        proposal={type:'commission-batch',money:true,customerId:customer.id,currencyCode:anchor.currency_code,before:proposal.before,after:proposal.after,entries:[proposal,...reclassifications]};
      } else if (!proposal.money) proposal={type:"derived-review",money:false,before:{earnedAmount:actual},after:{earnedAmount:expected}};
    } else if (kind==="payable-recovery") {
      const payable=one("customer_commission_payable",id);
      evidence={payable}; if (!payable || !["paid","credited"].includes(payable.status)) throw Error("应付单尚未完成结算。");
      const {customer,account,ledger}=accountEvidence(payable.customer_id,payable.currency_code);
      const settlement=ledger.find(l=>l.event_key===`customer-commission:settlement:${id}`);
      const items=rows(db,`SELECT l.* FROM customer_commission_payable_item i JOIN customer_commission_ledger l ON l.id=i.ledger_id WHERE i.payable_id=$id ORDER BY i.line_index`,{$id:id});
      Object.assign(evidence,{settlement,items});
      if (!settlement || parse(settlement.payload_json).recoveryOffset!==undefined) throw Error("结算已采用新版抵偿记账，或缺少原结算分录。");
      const deferred=items.filter(l=>l.period===payable.period && l.event_type!=="settlement").reduce((s,l)=>s+n(l.deferred_amount),0);
      const offset=Math.min(Math.max(0,deferred),Math.max(0,n(payable.recovery_amount)));
      if (!offset || Math.max(0,deferred-n(payable.recovery_amount))!==n(payable.net_payable)) throw Error("原应付分摊与实际支付快照无法相互印证。");
      let corrected=ledger.filter(l=>l.id<settlement.id).reduce((s,l)=>s+n(l.recovery_delta),0)-offset;
      if (corrected<0) throw Error("原结算时追偿不足，须先核对更早的抵偿单据。");
      const entries=[],payments=[],additionalOffsets=[],relatedIssueKeys=[];
      let balance=n(account.available_balance);
      for (const line of ledger.filter(l=>l.id>settlement.id)) {
        let excess=0;
        const laterPayable=line.event_type==='settlement' && line.source_type==='commission_payable' ? one('customer_commission_payable',Number(line.source_id)) : null;
        if(laterPayable && n(laterPayable.recovery_amount)>0 && parse(line.payload_json).recoveryOffset===undefined) {
          const basis=rows(db,`SELECT l.* FROM customer_commission_payable_item i JOIN customer_commission_ledger l ON l.id=i.ledger_id WHERE i.payable_id=$id ORDER BY i.line_index`,{$id:laterPayable.id});
          const deferred=basis.filter(l=>l.period===laterPayable.period && l.event_type!=='settlement').reduce((sum,l)=>sum+n(l.deferred_amount),0);
          const recorded=Math.min(Math.max(0,deferred),n(laterPayable.recovery_amount)),required=Math.min(Math.max(0,corrected),Math.max(0,deferred));
          payments.push({payable:laterPayable,basis});
          if(Math.max(0,deferred-recorded)!==n(laterPayable.net_payable) || required>recorded)throw Error('后续应付抵偿与账本证据不一致。');
          corrected-=required;excess=recorded-required;
          additionalOffsets.push({period:laterPayable.period,amount:recorded});relatedIssueKeys.push('payable-recovery:'+laterPayable.id);
        } else {corrected+=n(line.recovery_delta);excess=Math.max(0,-corrected);corrected=Math.max(0,corrected);}
        if(!excess)continue;
        if(laterPayable) {
          payments.push({payable:laterPayable,ledger:line,excess});
          const entry=baseProposal(customer,{...account,available_balance:balance},payable.currency_code,null);
          entry.period=openPeriod(entry.businessTimeZone);entry.sourcePeriod=laterPayable.period;entry.earnedDelta=0;
          if(laterPayable.status==='credited'){entry.balanceDelta=excess;entry.walletLedgerDelta=excess;balance+=excess;entry.after.availableBalance=balance;}
          else if(laterPayable.status==='paid')entry.deferredDelta=excess;
          else throw Error('后续抵偿尚未完成结算，请先重新生成该应付单。');
          entries.push(entry);continue;
        }
        const payment=rows(db,"SELECT * FROM order_payment WHERE commission_event_key=$key",{$key:line.event_key})[0];
        const source=payment && one("sales_order",payment.order_id),rule=source && hooks.commissionRuleForOrder(db,parse(source.payload_json));
        const allocations=payment?rows(db,`SELECT a.order_line_id,c.repair_id,
          COALESCE(c.earned_amount,a.commission_earned) AS commission_earned,
          COALESCE(c.instant_amount,a.commission_deduction) AS commission_deduction,
          COALESCE(c.wallet_amount,a.commission_wallet_credit) AS commission_wallet_credit,
          COALESCE(c.deferred_amount,a.commission_deferred) AS commission_deferred,
          COALESCE(c.recovery_amount,a.commission_recovery_applied) AS commission_recovery_applied
          FROM order_payment_item_allocation a LEFT JOIN commission_allocation_correction c
          ON c.payment_event_key=$event AND c.order_line_id=a.order_line_id WHERE a.payment_id=$id ORDER BY a.id`,{$id:payment.id,$event:payment.commission_event_key}):[];
        payments.push({payment,source,rule,allocations});
        if (!rule || source.deleted_at || !allocations.length || allocations.reduce((s,a)=>s+n(a.commission_recovery_applied),0)<excess
            || scalar(db,"SELECT 1 FROM return_order WHERE source_order_no=$no AND COALESCE(deleted_at,'')=''",{$no:source.order_no},0)) throw Error("重复抵偿后的兑现或退货去向需要人工核对。");
        const entry=baseProposal(customer,{...account,available_balance:balance},payable.currency_code,rule);
        entry.period=(!paid(customer.id,payable.currency_code,payment.commission_period) && periodState(payment.commission_period)!=="closed")?payment.commission_period:openPeriod(rule.businessTimeZone);
        entry.sourcePeriod=payment.commission_period;entry.earnedDelta=0;
        const monthly=rule.fulfillmentType==="monthly";
        if(monthly) entry.deferredDelta=excess;
        else {entry.balanceDelta=excess;entry.walletLedgerDelta=excess;balance+=excess;entry.after.availableBalance=balance;}
        const shares=splitMoneyAmount(excess,allocations.map(a=>n(a.commission_recovery_applied)),payable.currency_code);
        entry.corrections=allocations.map((a,index)=>({paymentEventKey:payment.commission_event_key,orderId:payment.order_id,lineId:a.order_line_id,earned:n(a.commission_earned),instantDeduction:n(a.commission_deduction),walletCredit:n(a.commission_wallet_credit)+(monthly?0:shares[index]),deferred:n(a.commission_deferred)+(monthly?shares[index]:0),recoveryApplied:n(a.commission_recovery_applied)-shares[index]}));
        entries.push(entry);
      }
      evidence.payments=payments;evidence.offset=offset;evidence.correctedRecovery=corrected;
      const correction=baseProposal(customer,account,payable.currency_code,null);
      correction.period=openPeriod(correction.businessTimeZone);correction.sourcePeriod=payable.period;
      correction.eventType="settlement";correction.deferredDelta=-offset;correction.recoveryDelta=corrected-n(account.recovery_balance);
      correction.after.recoveryBalance=corrected;
      for(const entry of entries){entry.before.recoveryBalance=corrected;entry.after.recoveryBalance=corrected;}
      reason="补记已实际抵偿的追偿与待结算权益；重复扣去的后续佣金按原兑现规则补记，原现金支付保持不变。";
      const offsets=additionalOffsets.map(item=>({...correction,sourcePeriod:item.period,deferredDelta:-item.amount,recoveryDelta:0,before:correction.after,after:correction.after}));
      proposal={type:"commission-batch",money:true,customerId:customer.id,currencyCode:payable.currency_code,before:correction.before,after:{availableBalance:balance,recoveryBalance:corrected},entries:[correction,...offsets,...entries],recoveryOffset:offset+additionalOffsets.reduce((sum,item)=>sum+item.amount,0),relatedIssueKeys};
    } else {
      const returned=one("return_order",id),snapshot=parse(returned?.payload_json);
      evidence={returned,snapshot};if(!returned)throw Error("原退货记录已不存在。");
      if(kind==="sales-return-base") {
        const gross=Number(snapshot.grossReturnAmount),rate=Number(returned.sales_commission_rate);
        if(!Number.isSafeInteger(gross) || gross<0 || !Number.isFinite(rate))throw Error("原成交总额或提成费率快照缺失。");
        reason="读取算法已按原成交总额与费率冲销销售提成；重建派生统计，不改写原单、退款或实际工资支付。已线下支付的工资差额须核对支付凭证。";
        proposal={type:"derived-review",money:false,before:{salesCommissionBase:n(returned.deduction_amount),reversal:n(returned.deduction_amount)*rate},after:{salesCommissionBase:gross,reversal:gross*rate}};
      } else {
        const source=rows(db,"SELECT * FROM sales_order WHERE order_no=$no",{$no:returned.source_order_no})[0];
        const block=hooks.returnDeleteBlockReasonFromDb(db,{id});
        evidence.source=source;evidence.block=block;
        evidence.returnStates=source?rows(db,"SELECT * FROM commission_return_state WHERE order_id=$id ORDER BY order_line_id",{$id:source.id}):[];
        evidence.goods=rows(db,"SELECT id,stock,payload_json FROM goods WHERE id IN (SELECT goods_id FROM return_order_item WHERE return_id=$id)",{$id:id});
        evidence.customer=one("customer",returned.customer_id);
        if (!source || !source.deleted_at || !(new Date(returned.created_at || returned.return_date)>=new Date(source.deleted_at))) throw Error("不能确定是退货无效还是原订单被误删，请核对原始生命周期凭证。");
        if(block.reason)throw Error(block.reason);
        const rule=hooks.commissionRuleForOrder(db,parse(source.payload_json));
        const effects=rows(db,"SELECT * FROM customer_commission_ledger WHERE source_type='return_order' AND source_id=$no AND status IN ('posted','settled') ORDER BY id",{$no:returned.return_no});
        evidence.commissionEffects=effects;
        let commissionCorrection=null;
        if(effects.length) {
          if(!rule || effects.some(l=>l.customer_id!==effects[0].customer_id || l.currency_code!==rule.currencyCode || n(l.rule_version_id)!==n(rule.id)))throw Error('无效退货的客户、规则或币种证据不一致。');
          const accountState=accountEvidence(effects[0].customer_id,rule.currencyCode);
          if(accountState.ledger.some(l=>l.id>effects.at(-1).id && (n(l.balance_delta) || n(l.recovery_delta) || n(l.earned_amount))))throw Error('该异常退货之后又发生兑现、追偿或收款，请先核对其实际去向。');
          const sums=column=>effects.reduce((sum,l)=>sum+n(l[column]),0);
          const correction=baseProposal(accountState.customer,accountState.account,rule.currencyCode,rule);
          correction.earnedDelta=-sums('earned_amount');correction.instantDelta=-sums('deduction_amount');correction.walletLedgerDelta=-sums('wallet_amount');correction.deferredDelta=-sums('deferred_amount');
          correction.balanceDelta=-sums('balance_delta');correction.recoveryDelta=-sums('recovery_delta');
          correction.after.availableBalance+=correction.balanceDelta;correction.after.recoveryBalance+=correction.recoveryDelta;
          if(correction.after.availableBalance<0 || correction.after.recoveryBalance<0)throw Error('原退货的权益已被后续使用，不能直接撤销。');
          const originalPeriods=[...new Set(effects.map(l=>l.period))];
          if(originalPeriods.length!==1)throw Error('异常退货跨多个兑现期，请核对每期实际结算凭证。');
          correction.period=(paid(accountState.customer.id,rule.currencyCode,originalPeriods[0]) || periodState(originalPeriods[0])==='closed')?openPeriod(rule.businessTimeZone):originalPeriods[0];
          const deltas=new Map();
          for(const effect of effects){
            const saved=parse(effect.payload_json);
            let parts=saved.sourcePeriodDeltas;
            if(!Array.isArray(parts)){
              const origins=rows(db,"SELECT DISTINCT period FROM customer_commission_ledger WHERE order_id=$id AND event_type IN ('earn','monthly_delta')",{$id:source.id});
              const sourcePeriod=saved.sourcePeriod || (origins.length===1?origins[0].period:null);
              if(!sourcePeriod && rule.type==='monthly_tier')throw Error('原月阶梯退货缺少原账期证据。');
              parts=[{period:sourcePeriod || effect.period,baseDelta:n(saved.baseDelta)||-n(effect.base_amount),earnedDelta:-n(effect.earned_amount)}];
            }
            for(const part of parts){const value=deltas.get(part.period)||{period:part.period,baseDelta:0,earnedDelta:0};value.baseDelta-=n(part.baseDelta);value.earnedDelta-=n(part.earnedDelta);deltas.set(part.period,value);}
          }
          correction.sourcePeriodDeltas=[...deltas.values()];
          correction.baseAmount=-n(deltas.get(correction.period)?.baseDelta);
          correction.ledgerSourceType='return_order';correction.ledgerSourceId=returned.return_no;correction.eventType='restoration';
          correction.orderId=source.id;correction.orderNo=source.order_no;
          correction.reason='撤销无效退货的可验证佣金影响，保留原分录与实际现金流水。';
          commissionCorrection=correction;
        }
        reason="原订单删除后又登记退货。按现有退货撤销规则扣回多增库存和退款余额、恢复对应佣金，并完整保留原单证据。";
        proposal={type:"invalid-return-reversal",money:true,customerId:returned.customer_id,returnId:id,returnNo:returned.return_no,commissionCorrection,
          before:{returnBalance:n(evidence.customer?.return_balance),inventory:evidence.goods.map(g=>({goodsId:g.id,stock:g.stock}))},
          after:{returnBalance:n(evidence.customer?.return_balance)-n(returned.deduction_amount),inventory:evidence.goods.map(g=>({goodsId:g.id,stock:g.stock-(snapshot.items||[]).filter(i=>n(i.goodsId)===g.id).reduce((s,i)=>s+n(i.quantity),0)}))}};
      }
    }
  } catch(error) {proposal=null;reason=`需要人工核对：${error.message}`;}
  if(proposal){proposal.reason=reason;for(const entry of proposal.entries || [])entry.reason=reason;}
  return {key,kind,evidence,proposal,reason};
}
module.exports={candidateSql,diagnoseFix23};
