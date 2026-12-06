'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
 const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});
 const store=f.store,actor={actor:'admin',actorId:1},act=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
 const category=await act('desktop-goods-category-save',{name:'Count category'});
 for(const suffix of ['A','B']){await act('desktop-sales-rep-save',{name:'Count Rep '+suffix,baseSalary:'0',commissionRate:0});await act('desktop-customer-save',{name:'Count Buyer '+suffix,salesRep:'Count Rep '+suffix});}
 const goods=await act('desktop-goods-save',{categoryId:category.id,name:'Count NGN',size:'8',color:'NATURE',originalPrice:'10000',stock:100});
 const create=(goodsId,buyer)=>store.mutateDesktopOrderCreateInDatabase({customer:'Count Buyer '+buyer,items:[{goodsId,quantity:1}],...actor});
 const pendingA=await create(goods.id,'A'),pendingB=await create(goods.id,'B'),zero=await create(goods.id,'A'),partial=await create(goods.id,'B');
 await store.mutateOrderPaymentInDatabase({orderNo:zero.orderNo,cashAmount:'0',collection:true,...actor});
 await store.mutateOrderPaymentInDatabase({orderNo:partial.orderNo,cashAmount:'3000',collection:true,...actor});
 const config=(await store.loadState()).configs.find(row=>row.code==='currency_code');
 await assert.rejects(act('desktop-system-record-save',{entity:'configs',...config,value:'USD'}),{code:'BUSINESS_CURRENCY_LOCKED'});
 require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,'USD');
 const disabled=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',...actor});
 await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:disabled.versionId,confirmed:true,...actor});
 const usdGoods=await act('desktop-goods-save',{categoryId:category.id,name:'Count USD',size:'10',color:'NATURE',originalPrice:'20',stock:100});
 const pendingUsd=await create(usdGoods.id,'B'),paidUsd=await create(usdGoods.id,'A');
 await store.mutateOrderPaymentInDatabase({orderNo:paidUsd.orderNo,cashAmount:'5',collection:true,...actor});
 const fixtures=f.readTable('sales_order');
 const no=result=>result.orderNo;
 const pending=[no(pendingA),no(pendingB),no(pendingUsd)],effective=[no(zero),no(partial),no(paidUsd)];
 const cases=[
  ['pending-all','orderMoney',{},pending,1],['pending-last-clamped','orderMoney',{},pending,999],
  ['pending-NGN','orderMoney',{currencyCode:'NGN'},[no(pendingA),no(pendingB)],1],
  ['pending-USD','orderMoney',{currencyCode:'USD'},[no(pendingUsd)],1],
  ['pending-scope-A','orderMoney',{__scopeSalesReps:['count rep a']},[no(pendingA)],1],
  ['pending-empty-scope','orderMoney',{__scopeSalesReps:[]},[],1],
  ['pending-customer-B','orderMoney',{exactCustomer:'Count Buyer B'},[no(pendingB),no(pendingUsd)],1],
  ['pending-no-match','orderMoney',{search:'missing-order-count-term'},[],1],
  ['pending-specific-order','orderMoney',{search:no(pendingUsd)},[no(pendingUsd)],1],
  ['financial-all','orderManage',{},effective,1],['financial-NGN','orderManage',{currencyCode:'NGN'},[no(zero),no(partial)],1],
  ['financial-scope-A','orderManage',{__scopeSalesReps:['count rep a']},[no(zero),no(paidUsd)],1],
  ['arrears-all','arrearsOrder',{},effective,1],['empty-trash','orderTrash',{},[],1]
 ];
 const report={kind:'real-store-multicurrency-order-count-regression',engine:native?'native':'sqljs',root:f.root,cases:[]};
 for(const [name,module,filters,expected,page]of cases){
  const result=await store.queryDatabaseList({module,filters,page,pageSize:2,summaryOnly:true});
  assert.equal(result.total,expected.length,name);assert.equal(result.summary.total,expected.length,name);
  assert.equal(result.pageCount,Math.max(1,Math.ceil(expected.length/2)),name);
  assert.equal(result.page,Math.min(page,result.pageCount),name);
  assert(result.rows.every(row=>expected.includes(row.orderNo)),name+' page rows remain scoped');
  const groups=new Map();for(const row of fixtures.filter(row=>expected.includes(row.order_no))){const group=groups.get(row.money_currency_code)||{count:0,arrears:0};group.count++;group.arrears+=row.arrears_amount;groups.set(row.money_currency_code,group);}
  assert.equal(result.summary.byCurrency.length,groups.size,name);
  for(const group of result.summary.byCurrency){assert.equal(group.total,groups.get(group.currencyCode).count,name);assert.equal(group.arrearsAmount,groups.get(group.currencyCode).arrears,name);}
  report.cases.push({name,passed:true,total:result.total,page:result.page,currencies:result.summary.byCurrency.map(group=>group.currencyCode)});
 }
 assert.equal(fixtures.find(row=>row.order_no===no(zero)).financial_effective,1);assert.equal(fixtures.find(row=>row.order_no===no(zero)).paid_amount,0);
 report.passed=true;fs.writeFileSync(path.join(f.root,'aggregate-count-result.json'),JSON.stringify(report,null,2));
 console.log('ORDER_LIST_AGGREGATE_COUNT_PASS',JSON.stringify({root:f.root,engine:report.engine,cases:report.cases.length}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
