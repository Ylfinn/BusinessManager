const assert=require('node:assert/strict');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native}),{store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const category=await action('desktop-goods-category-save',{name:'Price and source ledger'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  const customer=await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'1500',stock:100,customerCommissionRate:0});
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{...actor,name:'Bank',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
  const accountId=f.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{...actor,enabled:1});
  let sequence=0;
  const funds=(kind,payload)=>store.mutateCustomerFundsInDatabase('desktop-customer-funds-'+kind,{...actor,...payload,customerId:customer.id,
    ledgerGeneration:f.readTable('app_meta').find(row=>row.key==='ledger_generation').value,expectedLedgerRevision:f.readTable('dashboard_revision')[0].revision,requestId:'price-funds-'+(++sequence)});
  async function order(quantity,discount) {
    const input={...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity}],pricing:{order:{kind:'amount',value:discount}}};
    const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...input})).row;
    return (await store.mutateDesktopOrderCreateInDatabase({...input,reason:'Negotiated current order',operationId:'fund-price-create-'+(++sequence),
      expectedDatabaseRevision:preview.databaseRevision,previewFingerprint:preview.previewFingerprint})).order;
  }
  const sale=await order(10,'5000');assert.equal(sale.orderAmount,1000000);
  await funds('receive',{accountId,amount:'12050',orderAllocations:[{orderNo:sale.orderNo,amount:'10000'}]});
  const available=()=>f.readTable('customer_fund_source').filter(row=>row.source_kind==='prepayment').reduce((sum,row)=>sum+row.available_minor,0);
  const bank=()=>f.readTable('finance_transaction').reduce((sum,row)=>sum+(row.transaction_type==='income'?row.amount:-row.amount),0);
  assert.equal(available(),205000);assert.equal(bank(),1205000);
  await action('desktop-order-delete',{id:sale.id,orderNo:sale.orderNo,reason:'Duplicate entry'});
  assert.equal(available(),1205000);assert.equal(bank(),1205000,'deletion releases source without an actual bank refund');
  const refund=await funds('refund-draft',{amount:'12050',sourceKind:'prepayment',reason:'Refund test reservation'});
  await funds('refund-reserve',{refundId:refund.refundId});
  await assert.rejects(action('desktop-order-restore',{id:sale.id,orderNo:sale.orderNo,reason:'Restore while reserved'}),/预占|不足|恢复|余额/);
  await funds('refund-cancel',{refundId:refund.refundId});
  await action('desktop-order-restore',{id:sale.id,orderNo:sale.orderNo,reason:'Restore available original source'});
  assert.equal(available(),205000);assert.equal(bank(),1205000);
  const restored=JSON.parse(f.readTable('sales_order')[0].payload_json);
  assert.equal(restored.pricingVersion,2);assert.equal(restored.items[0].amount,1000000);assert.equal(restored.items[0].unitPrice,150000);
  const tail=await funds('refund-draft',{amount:'2050',sourceKind:'prepayment',reason:'Return unused remainder'});
  await funds('refund-reserve',{refundId:tail.refundId});await funds('refund-pay',{refundId:tail.refundId,accountId});
  assert.equal(available(),0);assert.equal(bank(),1000000);
  await funds('receive',{accountId,amount:'50'});await funds('receive',{accountId,amount:'50'});
  const small=await order(1,'1400');assert.equal(small.orderAmount,10000);
  const beforeIncome=f.readTable('finance_transaction').length;
  await funds('allocate',{orderAllocations:[{orderNo:small.orderNo,amount:'100'}]});
  assert.equal(available(),0);assert.equal(bank(),1010000);assert.equal(f.readTable('finance_transaction').length,beforeIncome);
  assert.equal(f.readTable('order_payment').find(row=>row.order_id===small.id).prepayment_deduction,10000);
  const sourceUses=f.readTable('customer_fund_movement').filter(row=>row.target_type==='order_payment'&&row.target_id===String(f.readTable('order_payment').find(row=>row.order_id===small.id).id)&&row.movement_kind==='use');
  assert.deepEqual(sourceUses.map(row=>-row.available_delta).sort((a,b)=>a-b),[5000,5000]);
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  console.log('ORDER_PRICING_FUNDS_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
