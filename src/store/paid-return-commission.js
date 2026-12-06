const { checkedMinor, addMinorAmounts, roundMoney } = require('../shared/money');
const { cumulativeProration, splitSettlementAmount } = require('../shared/commission-allocation');
const { RETURN_AMOUNT_FIELDS, cumulativeReturnTarget } = require('../shared/commission-return');
const { retainedNetAmount } = require('../shared/order-pricing');

const fields = [...RETURN_AMOUNT_FIELDS, 'componentEarned'];
const empty = () => Object.fromEntries(fields.map(field => [field, 0]));
const sum = values => addMinorAmounts(values);
const invalid = message => Object.assign(new Error(message), {code:'HISTORICAL_COMMISSION_REVIEW_REQUIRED',status:409});
const dependent = () => Object.assign(new Error('本次更正会改变其他退货的资金来源，请先撤销后续关联退货。'), {code:'RETURN_FUNDS_DEPENDENT_RETURN',status:409});

function remainingPaidReturnFunding(funding, payments, locked, preferred, currencyCode) {
  const budgets = new Map(payments.map(payment => [payment.id, {
    cash: checkedMinor(payment.cash_amount || 0), prepayment: checkedMinor(payment.prepayment_deduction || 0), lines: new Map()
  }]));
  const bucket = kind => ['cash','prepayment'].includes(kind) ? 'collected' : kind;
  for (const entry of funding) {
    const budget = budgets.get(entry.paymentId);
    if (!budget || !entry.sourceOrderLineId || checkedMinor(entry.amountMinor) < 0) throw invalid('原付款缺少可核对的商品行资金分配。');
    const line = budget.lines.get(entry.sourceOrderLineId) || new Map();
    const kind = bucket(entry.kind);
    line.set(kind, sum([line.get(kind) || 0, entry.amountMinor]));
    budget.lines.set(entry.sourceOrderLineId, line);
  }
  const result = new Map();
  function add(paymentId, sourceOrderLineId, kind, amountMinor) {
    if (!amountMinor) return;
    const key = `${paymentId}:${sourceOrderLineId}:${kind}`;
    result.set(key,{paymentId,sourceOrderLineId,kind,amountMinor:sum([result.get(key)?.amountMinor || 0,amountMinor])});
  }
  for (const [entries, mandatory] of [[locked,true],[preferred,false]]) for (const entry of entries) {
    const budget = budgets.get(entry.paymentId), kind = bucket(entry.kind);
    const line = budget?.lines.get(entry.sourceOrderLineId);
    const room = line?.get(kind) || 0, amount = checkedMinor(entry.amountMinor);
    if (!budget || !entry.sourceOrderLineId || amount < 0 || !['cash','prepayment','return_credit','commission','automatic'].includes(entry.kind)) throw invalid('原退货缺少可核对的商品行资金分配。');
    const take = Math.min(amount, room, kind === 'collected' ? budget[entry.kind] : room);
    if (mandatory && take !== amount) throw dependent();
    if (!take) continue;
    line.set(kind, room - take);
    if (kind === 'collected') budget[entry.kind] -= take;
    if (!mandatory) add(entry.paymentId,entry.sourceOrderLineId,entry.kind,take);
  }
  for (const [paymentId,budget] of budgets) {
    const lines = [...budget.lines];
    const weights = lines.map(([,line]) => line.get('collected') || 0);
    const total = sum(weights);
    const cash = Math.min(total,budget.cash);
    if (total - cash > budget.prepayment) throw invalid('原付款现金和预收来源不足。');
    const shares = total ? splitSettlementAmount(cash,weights,currencyCode) : weights;
    lines.forEach(([lineId,line],index) => {
      if (shares[index] > weights[index]) throw invalid('原付款的商品行不能承接现金分配。');
      add(paymentId,lineId,'cash',shares[index]);
      add(paymentId,lineId,'prepayment',weights[index]-shares[index]);
      for (const [kind,amount] of line) if (kind !== 'collected') add(paymentId,lineId,kind,amount);
    });
  }
  return [...result.values()];
}

// Retained goods first keep their original paid coverage. Coverage of returned
// goods can occupy still-unpaid retained goods, without changing the original
// payment, line, rate or period. Only coverage that no longer fits is released.
// Averaging the whole payment's commission would lose product-rate snapshots.
function paidReturnTargets({ payments, allocations, metadata, quantities, rule, priorTargets=new Map() }) {
  const capacity = new Map(metadata.map(line=>{
    const quantity=quantities.get(line.orderLineId) || 0;
    if (!Number.isSafeInteger(quantity) || quantity<0 || quantity>line.orderedQuantity) throw invalid('累计退货数量超过原订单可退数量。');
    return [line.orderLineId,line.pricingVersion === 2 ? retainedNetAmount(line,quantity,rule.currencyCode)
      : checkedMinor(BigInt(line.lineAmount)*BigInt(line.orderedQuantity-quantity)/BigInt(line.orderedQuantity))];
  }));
  const paymentById=new Map(payments.map((row,index)=>[row.id,{...row,index}]));
  const sources=allocations.filter(row=>paymentById.has(row.paymentId)).map(row=>{
    const amount=checkedMinor(row.paymentAmount),base=checkedMinor(row.commissionBase);
    if(base<0 || base>amount || !capacity.has(row.lineId)) throw invalid('原付款的行分配或计佣基数不一致。');
    return {...row,payment:paymentById.get(row.paymentId),amount,base};
  }).sort((a,b)=>b.payment.index-a.payment.index || b.allocationId-a.allocationId);
  const segments=sources.flatMap(source=>[
    {source,commissioned:false,amount:source.amount-source.base},
    {source,commissioned:true,amount:source.base}
  ]);
  for(const segment of segments) {
    const available=capacity.get(segment.source.lineId),keep=Math.min(available,segment.amount);
    capacity.set(segment.source.lineId,available-keep);
    segment.released=segment.amount-keep;
  }
  let spare=sum([...capacity.values()]);
  // Old balances remain covered before returning newly commissioned funds.
  for(const segment of [...segments.filter(row=>!row.commissioned),...segments.filter(row=>row.commissioned)]) {
    const keep=Math.min(spare,segment.released);segment.released-=keep;spare-=keep;
  }
  const targets=new Map();
  targets.funding=[];
  const sourceTargets=new Map();
  for(const segment of segments.filter(row=>row.commissioned && row.released)) {
    const source=segment.source;
    const next=cumulativeReturnTarget({...source,sourceQuantity:source.base},segment.released,rule.currencyCode);
    next.componentEarned=cumulativeProration(source.componentEarned || 0,segment.released,source.base,rule.currencyCode);
    sourceTargets.set(source.allocationId,next);
  }
  for(const segment of segments.filter(row=>row.commissioned))if(!sourceTargets.has(segment.source.allocationId))sourceTargets.set(segment.source.allocationId,{...empty()});
  const {reconcilePricedQuantityEntitlement,splitCapped}=require('./priced-return-entitlement');
  const quantityReconciled=reconcilePricedQuantityEntitlement({segments,metadata,quantities,rule,targets:sourceTargets});
  const postedByPayment=new Map();
  if(quantityReconciled && rule.type!=='monthly_tier') {
    const original=payments.map(payment=>sum(sources.filter(source=>source.paymentId===payment.id).map(source=>source.earned)));
    const weights=payments.map(payment=>sum(sources.filter(source=>source.paymentId===payment.id).map(source=>sourceTargets.get(source.allocationId)?.earned || 0)));
    // The locked rule has already posted the order's retained entitlement.
    // Split that one total over the original receipts; posting each fraction
    // again would turn a 100-naira reversal into two zero-naira reversals.
    const shares=splitCapped(sum(weights),original,weights,rule.currencyCode,splitSettlementAmount);
    payments.forEach((payment,index)=>postedByPayment.set(payment.id,shares[index]));
  }
  for(const payment of payments) {
    const own=segments.filter(segment=>segment.source.paymentId===payment.id);
    const affected=own.filter(segment=>segment.commissioned);
    for(const segment of affected) if(!sourceTargets.has(segment.source.allocationId)) sourceTargets.set(segment.source.allocationId,{...empty()});
    const originalEarned=sum(own.filter(segment=>segment.commissioned).map(segment=>segment.source.earned));
    const rawEarned=sum(affected.map(segment=>sourceTargets.get(segment.source.allocationId).earned));
    // Apply posting once to the cumulative retained entitlement, not once per
    // fractional line share. Three returns of a third still total one reversal.
    const posted=postedByPayment.get(payment.id) ?? Math.max(0,Math.min(originalEarned,originalEarned-roundMoney(originalEarned-rawEarned,0,rule.currencyCode)));
    const channels=['instantDeduction','walletCredit','deferred','recoveryApplied'];
    const raw=affected.map(segment=>({...sourceTargets.get(segment.source.allocationId)}));
    const prior=affected.map(segment=>priorTargets.get(segment.source.lineId)?.[payment.id] || {...empty(),raw:empty()});
    const difference=posted-sum(prior.map(row=>row.earned));
    const channelWeights=channels.map(field=>sum(raw.map((row,index)=>difference<0?prior[index][field] || 0:Math.max(0,row[field]-(prior[index].raw?.[field] || 0)))));
    const channelShares=splitSettlementAmount(Math.abs(difference),channelWeights,rule.currencyCode);
    for(const [index,field] of channels.entries()) {
      const weights=raw.map((row,position)=>difference<0?prior[position][field] || 0:Math.max(0,row[field]-(prior[position].raw?.[field] || 0)));
      const parts=splitSettlementAmount(channelShares[index],weights,rule.currencyCode);
      affected.forEach((segment,position)=>{sourceTargets.get(segment.source.allocationId)[field]=sum([prior[position][field] || 0,Math.sign(difference)*parts[position]]);});
    }
    for(const [index,segment] of affected.entries()) {
      const source=segment.source,next=sourceTargets.get(source.allocationId);
      next.earned=sum(channels.map(field=>next[field]));
      const target=targets.get(source.lineId) || {...empty(),periodTargets:{},paymentTargets:{}};
      const period=target.periodTargets[source.payment.commission_period] || empty();
      for(const field of fields) {target[field]=sum([target[field],next[field]]);period[field]=sum([period[field],next[field]]);}
      target.periodTargets[source.payment.commission_period]=period;
      target.paymentTargets[payment.id]={...next,raw:raw[index],period:source.payment.commission_period};
      targets.set(source.lineId,target);
    }
    for(const commissioned of [true,false]) {
      const group=own.filter(segment=>segment.commissioned===commissioned).sort((a,b)=>a.source.allocationId-b.source.allocationId);
      const released=group.map(segment=>segment.released-(commissioned?sourceTargets.get(segment.source.allocationId)?.instantDeduction || 0:0));
      if(released.some(value=>value<0)) throw invalid('原付款当单佣金超过其商品行支付来源，请先核对。');
      if(commissioned) {
        if(sum(released)>sum([payment.cash_amount || 0,payment.prepayment_deduction || 0])) throw invalid('原付款现金和预收来源不足。');
        group.forEach((segment,index)=>{
          const line={paymentId:payment.id,sourceOrderLineId:segment.source.lineId};
          const instant=sourceTargets.get(segment.source.allocationId)?.instantDeduction || 0;
          if(instant) targets.funding.push({...line,kind:'automatic',amountMinor:instant});
          if(released[index]) targets.funding.push({...line,kind:'collected',amountMinor:released[index]});
        });
        continue;
      }
      const remainingWeights=group.map(segment=>segment.amount);
      for(const [kind,column] of [['return_credit','return_deduction'],['commission','commission_balance_deduction']]) {
        const amount=checkedMinor(payment[column] || 0);
        const shares=splitSettlementAmount(amount,remainingWeights,rule.currencyCode);
        group.forEach((segment,index)=>{
          const returned=Math.min(shares[index],released[index]);
          if(returned) targets.funding.push({paymentId:payment.id,sourceOrderLineId:segment.source.lineId,kind,amountMinor:returned});
          released[index]-=returned;
          remainingWeights[index]-=shares[index];
        });
      }
      if(remainingWeights.some(Boolean) || released.some(Boolean)) throw invalid('原付款的资金组成与商品分配不一致。');
    }
  }
  return targets;
}

module.exports = {paidReturnTargets,remainingPaidReturnFunding};
