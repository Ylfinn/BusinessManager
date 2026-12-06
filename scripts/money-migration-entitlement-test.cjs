'use strict';
const assert=require('node:assert/strict'),{checksum}=require('../src/store/business-backup');
const {planMoneyMigration}=require('../src/store/money-migration');
function fixture({status='reviewed',hash=true}={}){
  const policy={version:1,currencyCode:'NGN',storageFormatVersion:1,moneyStep:'100',rawDeferred:'12050',postedDeferred:'12100',
    rawEntitlement:'12050',postedEntitlement:'12100',roundingDifference:'50',buckets:[{customerId:1,rawDeferred:'12050',postedDeferred:'12100'}]};
  const payload={source:'commission-period-generate',period:'2020-01',deferredAmount:12100,rawEntitlement:'12050',
    entitlementStorageFormatVersion:1,legacyMonthlyPolicy:policy,...(hash?{basisFingerprint:'a'.repeat(64)}:{})};
  const row={id:1,period:'2020-01',currency_code:'NGN',status,net_payable:12100,reviewed_at:'2020-02-01',reviewed_by:'old-admin',payload_json:JSON.stringify(payload)};
  return {schemaVersion:7,snapshot:{version:1,data:{configs:[{code:'currency_code',value:'NGN'}]},meta:{},modules:{commission:{version:1,tables:{customer_commission_payable:[row]}}}}};
}
function sign(source){
  for(const module of Object.values(source.snapshot.modules)){module.counts=Object.fromEntries(Object.entries(module.tables).map(([key,rows])=>[key,rows.length]));module.checksum=checksum(module.tables);}
  const {checksum:_old,...body}=source.snapshot;source.snapshot.checksum=checksum(body);return source;
}
function mutate(source,change){const row=source.snapshot.modules.commission.tables.customer_commission_payable[0],payload=JSON.parse(row.payload_json);change(payload,row);row.payload_json=JSON.stringify(payload);return source;}
let checks=0;
for(const status of ['draft','reviewed','paid','credited'])for(const hash of [false,true]){
  const source=sign(fixture({status,hash})),before=JSON.stringify(source),plan=planMoneyMigration(source);
  assert(plan.canConvert,JSON.stringify(plan.issues));assert.equal(JSON.stringify(source),before);
  const row=plan.proposedBackup.snapshot.modules.commission.tables.customer_commission_payable[0],payload=JSON.parse(row.payload_json),policy=payload.legacyMonthlyPolicy;
  assert.equal(row.net_payable,1210000);assert.equal(payload.rawEntitlement,'1205000');assert.equal(payload.entitlementStorageFormatVersion,2);
  assert.equal(policy.storageFormatVersion,2);assert.equal(policy.moneyStep,'10000');assert.equal(policy.rawDeferred,'1205000');
  assert.equal(policy.postedDeferred,'1210000');assert.equal(policy.roundingDifference,'5000');
  assert.deepEqual(policy.buckets,[{customerId:1,rawDeferred:'1205000',postedDeferred:'1210000'}]);
  if(hash){assert.equal(payload.sourceBasisFingerprint,'a'.repeat(64));assert.equal(payload.basisFingerprint,'');}
  if(['draft','reviewed'].includes(status)){
    assert.equal(payload.basisReviewRequired,true);assert.equal(row.status,'draft');
    if(status==='reviewed'){assert.equal(row.reviewed_at,null);assert.equal(row.reviewed_by,null);}
  }else{assert.equal(row.status,status);assert.notEqual(payload.basisReviewRequired,true);}
  checks++;
}
for(const change of [
  payload=>{payload.entitlementStorageFormatVersion=2;},
  payload=>{delete payload.entitlementStorageFormatVersion;},
  payload=>{payload.legacyMonthlyPolicy.storageFormatVersion=2;},
  payload=>{delete payload.legacyMonthlyPolicy.storageFormatVersion;},
  payload=>{payload.legacyMonthlyPolicy.version=99;},
  payload=>{payload.legacyMonthlyPolicy.currencyCode='USD';},
  payload=>{payload.legacyMonthlyPolicy.unregisteredBonusAmount=99;},
  payload=>{payload.sourceBasisFingerprint='b'.repeat(64);},
  payload=>{payload.source='unknown-business-source';},
  payload=>{payload.period='2020-02';},
  payload=>{payload.details={basisFingerprint:'c'.repeat(64)};}
]){
  const source=sign(mutate(fixture(),change)),before=JSON.stringify(source),plan=planMoneyMigration(source);
  assert.equal(plan.canConvert,false,JSON.stringify(plan));assert.equal(plan.proposedBackup,null);assert.equal(JSON.stringify(source),before);checks++;
}
const ordered=sign(mutate(fixture(),payload=>{payload.basisReviewRequired=false;}));
assert.equal(JSON.parse(planMoneyMigration(ordered).proposedBackup.snapshot.modules.commission.tables.customer_commission_payable[0].payload_json).basisReviewRequired,true);
checks++;
function settlementFixture(change=()=>{}){
  const detail={customerId:1,period:'2020-01',currencyCode:'NGN',amount:12100,amountFormatVersion:1};change(detail);
  const source=fixture();source.snapshot.modules.commission.tables={
    customer_commission_settlement:[{id:1,customer_id:1,amount:12100,payload_json:JSON.stringify(detail)}],
    customer_commission_ledger:[{id:2,currency_code:'NGN',offline_amount:12100,source_type:'customer_commission_settlement',source_id:'1',payload_json:JSON.stringify({legacySettlement:detail})}]
  };return sign(source);
}
for(const change of [()=>{},detail=>{delete detail.amountFormatVersion;},detail=>{
  const p=JSON.parse(fixture().snapshot.modules.commission.tables.customer_commission_payable[0].payload_json);
  detail.rawEntitlement=p.rawEntitlement;detail.entitlementStorageFormatVersion=1;detail.legacyMonthlyPolicy=p.legacyMonthlyPolicy;
}]){
  const source=settlementFixture(change),before=JSON.stringify(source),plan=planMoneyMigration(source);assert(plan.canConvert,JSON.stringify(plan.issues));
  const tables=plan.proposedBackup.snapshot.modules.commission.tables;
  const original=JSON.parse(tables.customer_commission_settlement[0].payload_json),copy=JSON.parse(tables.customer_commission_ledger[0].payload_json).legacySettlement;
  assert.deepEqual(copy,original);assert.equal(original.amount,1210000);assert.equal(original.amountFormatVersion,2);
  if(original.legacyMonthlyPolicy){assert.equal(original.rawEntitlement,'1205000');assert.equal(original.entitlementStorageFormatVersion,2);assert.equal(original.legacyMonthlyPolicy.storageFormatVersion,2);assert.equal(original.legacyMonthlyPolicy.moneyStep,'10000');}
  assert.equal(JSON.stringify(source),before);checks++;
}
for(const change of [detail=>{detail.currencyCode='USD';}]){
  const plan=planMoneyMigration(settlementFixture(change));assert.equal(plan.canConvert,false);assert.equal(plan.proposedBackup,null);checks++;
}
assert.throws(()=>planMoneyMigration(settlementFixture(detail=>{detail.amountFormatVersion=2;})),{code:'MONEY_MIGRATION_SOURCE_VERSION'});checks++;
{
  const metadata={version:1,source:'frozen-payment-allocation-rate',rate:'0.05',preservedEarnedAmount:495,paymentEventKey:'original-event'};
  const source=sign(mutate(fixture(),payload=>{
    payload.legacyAllocationReconstruction=metadata;
    payload.allocations=[{orderLineId:'original-line',commissionCalculation:metadata}];
  })),before=JSON.stringify(source),plan=planMoneyMigration(source);
  assert(plan.canConvert,JSON.stringify(plan.issues));
  const saved=JSON.parse(plan.proposedBackup.snapshot.modules.commission.tables.customer_commission_payable[0].payload_json);
  for(const converted of [saved.legacyAllocationReconstruction,saved.allocations[0].commissionCalculation]){
    assert.equal(converted.preservedEarnedAmount,49500);
    assert.equal(converted.rate,'0.05');assert.equal(converted.paymentEventKey,'original-event');
  }
  assert.equal(saved.allocations[0].orderLineId,'original-line');assert.equal(JSON.stringify(source),before);checks++;
}
console.log('MONEY_MIGRATION_ENTITLEMENT_PASS',checks,'units, missing/old basis, immutable source and strict policy evidence');
