const {calculateCommission}=require('../shared/customer-commission');
const {checkedMinor,addMinorAmounts}=require('../shared/money');
const {splitMoneyAmount}=require('../shared/commission-allocation');
const {retainedNetAmount}=require('../shared/order-pricing');
const channels=['instantDeduction','walletCredit','deferred','recoveryApplied'];
const sum=values=>addMinorAmounts(values);
function invalid(message){throw Object.assign(new Error(message),{code:'HISTORICAL_COMMISSION_REVIEW_REQUIRED',status:409});}

function splitCapped(total,capacities,weights,currency,split=splitMoneyAmount) {
  const result=capacities.map(()=>0);let remaining=total;
  if(total<0 || total>sum(capacities))invalid('退货佣金超过原始已赚取来源。');
  while(remaining>0) {
    const available=capacities.map((value,index)=>value-result[index]);
    let use=weights.map((value,index)=>available[index]>0?value:0);
    if(!use.some(Boolean))use=available;
    const proposed=split(remaining,use,currency);
    let allocated=0;
    for(let index=0;index<result.length;index++) {const take=Math.min(available[index],proposed[index]);result[index]+=take;allocated+=take;}
    if(!allocated)invalid('原佣金来源无法承接退货冲回。');
    remaining-=allocated;
  }
  return result;
}

// A per-unit component depends on retained physical quantity. Rounding the
// cumulative goods refund to zero must not preserve a reward for returned units.
// Re-evaluate only this priced order's locked rule with its retained paid
// coverage; monthly tiers still belong to the existing period reconciler.
function reconcilePricedQuantityEntitlement({segments,metadata,quantities,rule,targets}) {
  if(!metadata.every(line=>line.pricingVersion===2) || !(rule.components || []).some(component=>component.type==='per_unit'))return;
  const commissioned=segments.filter(segment=>segment.commissioned),monthly=rule.type==='monthly_tier';
  const selectedRule=monthly?{...rule,type:'custom',tiers:[]}:rule;
  const coverage=new Map();
  for(const segment of commissioned) {
    const prior=coverage.get(segment.source.lineId) || {original:0,retained:0};
    prior.original=sum([prior.original,segment.amount]);prior.retained=sum([prior.retained,segment.amount-segment.released]);coverage.set(segment.source.lineId,prior);
  }
  const lines=retained=>metadata.map(line=>{
    const amount=Math.min(line.lineAmount,coverage.get(line.orderLineId)?.[retained?'retained':'original'] || 0);
    const physicalQuantity=line.orderedQuantity-(retained?(quantities.get(line.orderLineId)||0):0);
    const capacity=retained?retainedNetAmount(line,quantities.get(line.orderLineId)||0,rule.currencyCode):line.lineAmount;
    const originallyFullyPaid=line.lineAmount>0 && coverage.get(line.orderLineId)?.original===line.lineAmount;
    const paidQuantity=capacity>0?checkedMinor(BigInt(physicalQuantity)*BigInt(Math.min(amount,capacity))/BigInt(capacity))
      :retained && originallyFullyPaid?physicalQuantity:0;
    return {...line,amount,quantity:Math.min(paidQuantity,physicalQuantity)};
  });
  const original=calculateCommission(selectedRule,{lines:lines(false)}).amount;
  const retained=calculateCommission(selectedRule,{lines:lines(true)}).amount;
  const capacities=commissioned.map(segment=>segment.source[monthly?'componentEarned':'earned'] || 0);
  if(sum(capacities)!==original)invalid('原按件佣金快照与锁定规则不一致，请先核对；退货不能自动重算历史。');
  const total=Math.max(0,original-Math.min(original,retained));
  const byId=new Map(metadata.map(line=>[line.orderLineId,line]));
  const weights=commissioned.map((segment,index)=>{
    const line=byId.get(segment.source.lineId),quantity=quantities.get(line.orderLineId)||0;
    return sum([targets.get(segment.source.allocationId)?.[monthly?'componentEarned':'earned'] || 0,
      checkedMinor(BigInt(capacities[index])*BigInt(quantity)/BigInt(line.orderedQuantity))]);
  });
  const shares=splitCapped(total,capacities,weights,rule.currencyCode);
  commissioned.forEach((segment,index)=>{
    const source=segment.source,target=targets.get(source.allocationId);
    const earned=monthly?sum([target.earned,-target.componentEarned,shares[index]]):shares[index];
    if(earned<0 || earned>source.earned)invalid('按件退货超过原佣金渠道。');
    const parts=splitMoneyAmount(earned,channels.map(field=>source[field] || 0),rule.currencyCode);
    channels.forEach((field,i)=>{target[field]=parts[i];});
    // An already-used instant benefit beyond the actual returned value becomes
    // recovery; it cannot make a zero-value return a negative cash refund.
    const excess=Math.max(0,target.instantDeduction-segment.released);
    target.instantDeduction-=excess;target.recoveryApplied+=excess;
    target.earned=earned;if(monthly)target.componentEarned=shares[index];
  });
  return true;
}
module.exports={reconcilePricedQuantityEntitlement,splitCapped};
