const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});const {store}=f;
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',{actor:'admin'});
  const monthly=process.argv.includes('--monthly');
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{versionId:draft.versionId,name:'Receipt basis',currencyCode:'NGN',type:monthly?'monthly_tier':'product_rate',basis:'actual_payment',fulfillmentType:'monthly',tierAlgorithm:'volume',tiers:monthly?[{minAmount:'0',maxAmount:null,ratePercent:10}]:[],actor:'admin'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
  const category=await action('desktop-goods-category-save',{name:'Retained goods'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0.1});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'1000',stock:20,customerCommissionRate:0.1});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:10}],actor:'admin'})).order;
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Bank',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01',actorId:1});
  const accountId=f.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{enabled:1,actorId:1});
  const pay=amount=>store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:amount,paymentTenders:[{method:'现金',amount,financeAccountId:accountId}],collection:true,actor:'admin',actorId:1});
  const returned=quantity=>action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Buyer',items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity,unitPrice:'1000',size:'8',color:'NATURE'}]});
  const check=async amount=>{
    const customer=f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0);
    assert.equal(customer,amount,'customer commission must follow actual retained paid basis');
    const sales=await store.queryDatabaseStats({module:'salesRepStats',filters:{currencyCode:'NGN'},pageSize:20});
    assert.equal(sales.rows[0].commissionAmount,amount,'sales commission must not recover commission on never-collected receivables');
  };
  await pay('2000');await check(20000);
  const first=await returned(3);assert.equal(first.row.receivableReduction,300000);assert.equal(first.row.deductionAmount,0);await check(20000);
  await pay('5000');await check(70000);
  await returned(7);await check(0);
  // Original failure: a return of one complete goods line consumed unpaid
  // receivables only, yet the old per-line cap reversed its earned commission.
  const second=await action('desktop-goods-save',{categoryId:category.id,name:'Different rate',size:'10',color:'NATURE',originalPrice:'1000',stock:40,customerCommissionRate:0.2});
  const multi=(await store.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:5},{goodsId:second.id,quantity:5}],actor:'admin'})).order;
  const multiPay=amount=>store.mutateOrderPaymentInDatabase({orderNo:multi.orderNo,cashAmount:amount,paymentTenders:[{method:'现金',amount,financeAccountId:accountId}],collection:true,actor:'admin',actorId:1});
  const multiReturn=(id,quantity)=>{const line=multi.items.find(row=>row.goodsId===id);return action('desktop-return-save',{sourceOrderNo:multi.orderNo,customer:'Buyer',items:[{goodsId:id,sourceOrderLineId:line.lineId,quantity,unitPrice:'1000',size:line.size,color:line.color}]});};
  const earned=()=>f.readTable('customer_commission_ledger').filter(row=>row.order_id===multi.id).reduce((sum,row)=>sum+row.earned_amount,0);
  await multiPay('2000');assert.equal(earned(),monthly?20000:30000);
  const firstMulti=await multiReturn(goods.id,5);
  assert.equal(firstMulti.row.receivableReduction,500000);assert.equal(firstMulti.row.deductionAmount,0);
  assert.equal(earned(),monthly?20000:30000,'returning uncollected goods must keep original payment commission');
  const preview=await store.queryDatabaseList({module:'commissionCollectionPreview',businessNo:multi.orderNo,cashAmount:'3000',settleOutstanding:false});
  assert.equal(preview.earnedAmount,monthly?30000:60000,'collection preview uses retained goods');
  await multiPay('3000');assert.equal(earned(),monthly?50000:90000,'later collection earns only the retained line rate without rerating old payments');
  const lastPayment=f.readTable('order_payment').filter(row=>row.order_id===multi.id).at(-1);
  const allocations=f.readTable('order_payment_item_allocation').filter(row=>row.payment_id===lastPayment.id);
  assert.equal(allocations.find(row=>row.goods_id===goods.id).commission_base,0);
  assert.equal(allocations.find(row=>row.goods_id===second.id).commission_base,300000);
  await multiReturn(second.id,5);assert.equal(earned(),0,'complete cumulative return reverses the original earned total exactly once');
  const backup=await store.queryBusinessBackupSnapshot();
  const backupTables=Object.assign({},...Object.values(backup.snapshot.modules).map(module=>module.tables));
  for(const row of backupTables.commission_return_state)assert.equal(row.money_currency_code,'NGN','new cumulative rows inherit the original order currency');
  require('../src/store/money-v2-integrity').validateV2FundsTables(backupTables);
  const olderV2=structuredClone(backupTables);
  for(const row of olderV2.commission_return_state)row.money_currency_code=null;
  require('../src/store/money-v2-integrity').validateV2FundsTables(olderV2);
  if(!monthly){
    const zeroLegacyEvidence=structuredClone(backupTables);
    assert(zeroLegacyEvidence.commission_return_state.every(row=>row.deferred_recovery_amount===0));
    for(const row of zeroLegacyEvidence.customer_commission_ledger.filter(row=>row.source_type==='return_order')){
      const payload=JSON.parse(row.payload_json);delete payload.lineTargets;row.payload_json=JSON.stringify(payload);
    }
    require('../src/store/money-v2-integrity').validateV2FundsTables(zeroLegacyEvidence);
  }
  const conflictingQuantity=structuredClone(backupTables),targetState=conflictingQuantity.commission_return_state[0];
  const periods=JSON.parse(targetState.period_targets_json),period=Object.keys(periods)[0];assert(period);
  periods[period].quantity=targetState.quantity+1;targetState.period_targets_json=JSON.stringify(periods);
  assert.throws(()=>require('../src/store/money-v2-integrity').validateV2FundsTables(conflictingQuantity),/数量或币种/);
  console.log('MONEY_V2_RETURN_COMMISSION_PASS '+(monthly?'monthly':'product')+' '+(native?'native':'sqljs'));console.log('Evidence: '+f.root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
