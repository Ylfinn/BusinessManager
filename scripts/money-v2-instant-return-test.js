const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});const {store}=f;
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',{actor:'admin'});
  const monthly=process.argv.includes('--monthly');
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{versionId:draft.versionId,name:'Receipt basis',currencyCode:'NGN',type:monthly?'monthly_tier':'product_rate',basis:'actual_payment',fulfillmentType:'instant_deduction',tierAlgorithm:'volume',tiers:monthly?[{minAmount:'0',maxAmount:null,ratePercent:10}]:[],actor:'admin'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
  const category=await action('desktop-goods-category-save',{name:'Retained goods'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0.1});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'300',stock:20,customerCommissionRate:0.1});
  const goods2=await action('desktop-goods-save',{categoryId:category.id,name:'Item B',size:'10',color:'NATURE',originalPrice:'300',stock:20,customerCommissionRate:0.1});
  const goods3=await action('desktop-goods-save',{categoryId:category.id,name:'Item C',size:'12',color:'NATURE',originalPrice:'300',stock:20,customerCommissionRate:0.1});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:1},{goodsId:goods2.id,quantity:1},{goodsId:goods3.id,quantity:1}],actor:'admin'})).order;
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Bank',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01',actorId:1});
  const accountId=f.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{enabled:1,actorId:1});
  const pay=amount=>store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:amount,paymentTenders:[{method:'现金',amount,financeAccountId:accountId}],collection:true,actor:'admin',actorId:1});
  const returned=quantity=>action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Buyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity,unitPrice:'300',size:'8',color:'NATURE'}]});
  const check=async amount=>{
    const customer=f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0);
    assert.equal(customer,amount,'customer commission must follow actual retained paid basis');
    const sales=await store.queryDatabaseStats({module:'salesRepStats',filters:{currencyCode:'NGN'},pageSize:20});
    assert.equal(sales.rows[0].commissionAmount,amount,'sales commission must not recover commission on never-collected receivables');
  };
  await pay('800');
  await check(10000);
  console.log('INSTANT_THIRD_BEFORE',f.root,JSON.stringify(f.readTable('order_payment_item_allocation').map(r=>({line:r.order_line_id,payment:r.payment_amount,earned:r.commission_earned,instant:r.commission_deduction}))));
  const results=[];
  for(const id of [goods.id,goods2.id,goods3.id]){
    const line=order.items.find(r=>r.goodsId===id);
    const r=await action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Buyer',items:[{goodsId:id,sourceOrderLineId:line.lineId,quantity:1,unitPrice:'300',size:line.size,color:'NATURE'}]});
    results.push({credit:r.row.deductionAmount,auto:r.row.commissionInstantDeductionReversal,commission:f.readTable('customer_commission_ledger').reduce((v,r)=>v+r.earned_amount,0)});
    await check(id===goods.id?10000:0);
  }
  assert.deepEqual(results,[{credit:30000,auto:0,commission:10000},{credit:20000,auto:10000,commission:0},{credit:30000,auto:0,commission:0}]);
  assert.equal(f.readTable('customer_return_account')[0].available_balance,80000);
  assert.equal(f.readTable('customer_fund_source').filter(r=>r.source_kind==='return_credit').reduce((v,r)=>v+r.available_minor,0),80000);
  const backup=await store.queryBusinessBackupSnapshot();
  await require('./fixtures/backup-integrity.cjs').rejectsResignedBackup(store,backup.snapshot,snapshot=>{
    const row=snapshot.modules.commission.tables.commission_return_state[0];
    const targets=JSON.parse(row.payment_targets_json);const id=Object.keys(targets)[0];
    targets['999999']=targets[id];delete targets[id];row.payment_targets_json=JSON.stringify(targets);
  },/原付款或账期不一致/);
  await store.importStateAndAiSnapshot(null,null,null,backup.snapshot);
  assert.equal(f.readTable('customer_return_account')[0].available_balance,80000,'restore preserves cumulative sources and balances');
  console.log('INSTANT_THIRDS_SEQUENCE_PASS',native?'native':'sqljs',JSON.stringify(results),f.root);
})().catch(e=>{console.error(e.code,e.stack);process.exitCode=1;});
