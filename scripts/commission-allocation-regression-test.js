const assert=require("assert/strict");
const {normalizeRuleVersion,calculateCommission}=require("../src/shared/customer-commission");
const {allocatePaymentCommission,splitMoneyAmount,cumulativeProration}=require("../src/shared/commission-allocation");
const line=(id,amount,rate,quantity=1)=>({orderLineId:String(id),goodsId:id,categoryId:1,amount,quantity,customerCommissionRate:rate});
function allocation(input,lines,channels=null) {
  const rule=normalizeRuleVersion({name:"分摊回归",currencyCode:"USD",type:"product_rate",basis:"actual_payment",fulfillmentType:"wallet",...input});
  const calculation=calculateCommission(rule,{lines});
  const previous=calculateCommission(rule,{lines:[]});
  return allocatePaymentCommission(rule,{...calculation,previousEntitlement:previous,nextEntitlement:calculation,coverage:{previousLines:[],nextLines:lines}},
    lines.map(row=>({...row,lineAmount:row.amount,orderedQuantity:row.quantity})),lines.map(row=>({orderLineId:row.orderLineId,paymentAmount:row.amount})),channels||{wallet:calculation.amount});
}
assert.deepEqual(allocation({},[line(1,500000,.05),line(2,500000,.03)]).earned,[25000,15000]);
const mixed=allocation({},[line(1,500000,.05),line(2,500000,.03)],{recovery:17000,deduction:8000,wallet:11000,deferred:4000});
assert.deepEqual(mixed.recovery,[10625,6375]);assert.deepEqual(mixed.deduction,[5000,3000]);assert.deepEqual(mixed.wallet,[6875,4125]);assert.deepEqual(mixed.deferred,[2500,1500]);
assert.deepEqual(allocation({type:"custom",goodsScope:{excludeGoodsIds:[2]},components:[{type:"percentage",ratePercent:5},{type:"per_order",amount:1000}]},[line(1,10000,0),line(2,90000,0)]).earned,[1500,0]);
assert.deepEqual(allocation({type:"custom",components:[{type:"per_unit",amount:1000}]},[line(1,100,0,3),line(2,10000,0,1)]).earned,[3000,1000]);
assert.deepEqual(allocation({components:[{type:"minimum",amount:50}]},[line(1,100,.1),line(2,100,.05)]).earned,[33,17]);
assert.deepEqual(allocation({components:[{type:"cap",amount:10}]},[line(1,100,.1),line(2,100,.05)]).earned,[7,3]);
assert.deepEqual(splitMoneyAmount(200,[1,1,1],"NGN"),[100,100,0]);
assert.deepEqual([1,2,3].map(quantity=>cumulativeProration(200,quantity,3,"NGN")),[100,100,200]);
const large=splitMoneyAmount(9007199254740000,[9007199254739999,1],"USD");
assert.deepEqual(large,[9007199254739999,1]);
assert.throws(()=>splitMoneyAmount(100,[1.5,2],"USD"),/整数/);
console.log("COMMISSION_ALLOCATION_REGRESSION_PASS");
