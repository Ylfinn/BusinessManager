const assert=require('node:assert/strict');
const native=process.argv.includes('--native'),mode=process.argv.find(arg=>arg.startsWith('--mode='))?.slice(7)||'product';
if(native&&!process.versions.electron){const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(run.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});
  const {store}=f,actor={actor:'admin',actorId:1};
  const excludeCustomerCommission=mode==='no-customer-commission';
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
  const rule={...actor,versionId:draft.versionId,name:'Negotiated net basis',currencyCode:'NGN',type:'product_rate',
    basis:mode==='full'?'full_order_first_positive_payment':'actual_payment',fulfillmentType:mode==='instant'?'instant_deduction':'monthly'};
  if(mode==='monthly')Object.assign(rule,{type:'monthly_tier',tierAlgorithm:'volume',tiers:[{minAmount:'0',maxAmount:'90000',ratePercent:10},{minAmount:'90000',maxAmount:null,ratePercent:20}]});
  if(mode==='per-unit')Object.assign(rule,{type:'custom',components:[{type:'per_unit',amount:'500'}]});
  if(mode==='mixed-components')Object.assign(rule,{type:'custom',components:[{type:'percentage',rate:0.1},{type:'per_unit',amount:'500'},
    {type:'per_order',amount:'500'},{type:'bonus',threshold:'90000',amount:'1000'},{type:'cap',amount:'12000'}]});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',rule);
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
  const category=await action('desktop-goods-category-save',{name:'Discount rates'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0.02});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const a=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'30000',stock:100,customerCommissionRate:0.1});
  const b=await action('desktop-goods-save',{categoryId:category.id,size:'10',color:'NATURE',originalPrice:'20000',stock:100,customerCommissionRate:0.05});
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{...actor,name:'Cash',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
  const accountId=f.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{...actor,enabled:1});
  const payload={...actor,customer:'Buyer',customerCommissionExcluded:excludeCustomerCommission,items:[{goodsId:a.id,quantity:2},{goodsId:b.id,quantity:2}],pricing:{lines:[{goodsId:a.id,kind:'unit-price',value:'25000'}],order:{kind:'amount',value:'9000'}}};
  const preview=(await store.queryDatabaseDetail({module:'orderPricingPreview',...payload})).row;
  // Independent business ledger: 45,000 * 10% + 36,000 * 5% = 6,300.
  // Four per-unit rewards remain 4 * 500. A net 81,000 is below the 90,000 tier.
  const expected=excludeCustomerCommission?0:mode==='monthly'?810000:mode==='per-unit'?200000:mode==='mixed-components'?1060000:630000;
  assert.equal(preview.commissionEstimate.earnedAmount,expected);
  if(excludeCustomerCommission) assert(preview.salesCommission>0,'excluding customer commission must preserve salesperson commission estimates');
  else assert.equal(preview.salesCommission,160000);
  const order=(await store.mutateDesktopOrderCreateInDatabase({...payload,reason:'Customer bulk price',operationId:'commission-discount-create-0001',
    previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  assert.equal(order.customerCommissionExcluded,excludeCustomerCommission);
  assert(order.items.every(item=>item.commissionEligible===!excludeCustomerCommission),'order lines must preserve the customer commission eligibility snapshot');
  const cash=mode==='full'?'100':mode==='instant'?'74700':'81000';
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:cash,collection:true,paymentTenders:[{method:'现金',amount:cash,financeAccountId:accountId}]});
  assert.equal(f.readTable('order_payment')[0].commission_earned,expected);
  assert.equal(f.readTable('order_payment')[0].sales_commission_rate,0.02,'customer commission exclusion must not remove the salesperson rate');
  assert.equal(f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),expected);
  assert.equal(f.readTable('sales_order')[0].paid_amount,mode==='full'?10000:8100000);
  const originalPayment=structuredClone(f.readTable('order_payment'));
  async function verifyCustomerCommission(customer, events, expectedNet) {
    const actual=f.readTable('money_financial_event').filter(row=>row.customer===customer && row.event_type==='return');
    assert.equal(new Set(events.map(([id])=>id)).size,events.length,'returns must have distinct document identities');
    assert.equal(actual.length,events.length,`${customer}: one financial event per saved return`);
    const reversals=f.readTable('customer_commission_ledger').filter(row=>row.customer_name_snapshot===customer && row.return_id!=null);
    assert.deepEqual(reversals.map(row=>[row.return_id,row.currency_code,row.earned_amount]),
      events.filter(([, , commission])=>commission!==0).map(([id, , commission])=>[id,'NGN',commission]));
    for(const [id,gross,commission] of events) {
      const matches=actual.filter(row=>row.event_key===`return:${id}`);
      assert.deepEqual(matches.map(row=>[row.currency_code,row.returns_amount,row.customer_commission]),[['NGN',gross,String(commission)]],
        `${customer}: signed customer commission for return ${id}`);
    }
    const accounts=await store.queryDatabaseStats({module:'customerAccounts',filters:{currencyCode:'NGN',exactCustomer:customer},pageSize:20});
    assert.deepEqual(accounts.rows.map(row=>[row.name,row.currencyCode,row.returnCount,row.customerCommission]),
      [[customer,'NGN',events.length,expectedNet]],'actual V2 customer-account fields must be present');
    assert.deepEqual(accounts.summary.byCurrency.map(row=>[row.currencyCode,row.customerCommission]),[['NGN',expectedNet]]);
  }
  const excludedEvents=[];
  if(excludeCustomerCommission) {
    await verifyCustomerCommission('Buyer',excludedEvents,0);
    const firstLine=order.items[0];
    const returnPreview=await store.queryDatabaseList({module:'commissionReturnPreview',businessNo:order.orderNo,
      items:[{goodsId:firstLine.goodsId,sourceOrderLineId:firstLine.lineId,quantity:1}]});
    assert.equal(returnPreview.enabled,false,'an excluded order remains eligible for a normal return-funds preview');
    assert.equal(returnPreview.commissionAmount,0);
    assert.equal(returnPreview.returnAccountCreditAmount>0,true);
  }
  for(const [goodsId,quantity,gross] of [[a.id,1,2250000],[a.id,1,2250000],[b.id,2,3600000]]) {
    const item=order.items.find(row=>row.goodsId===goodsId);
    const returned=await action('desktop-return-save',{customer:'Buyer',sourceOrderNo:order.orderNo,items:[{goodsId,sourceOrderLineId:item.lineId,quantity,size:item.size,color:item.color,unitPrice:String(item.unitPrice/100)}]});
    assert.equal(returned.row.grossReturnAmount,gross);
    if(excludeCustomerCommission) {
      excludedEvents.push([returned.row.id,gross,0]);
      await verifyCustomerCommission('Buyer',excludedEvents,0);
    }
  }
  assert.equal(f.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),0,'full return reverses only originally earned commission');
  assert.deepEqual(f.readTable('order_payment'),originalPayment,'returns append effects without rewriting original payment/rate evidence');
  assert.equal(f.readTable('customer_return_account')[0].available_balance,Number(cash)*100,'only actual payment sources can become return credit');
  if(excludeCustomerCommission) {
    assert.equal(f.readTable('commission_return_state').length,0,'returns from excluded orders must not create customer commission recovery state');
  }
  assert.equal(f.readTable('finance_transaction').length,1,'discounts and credit refunds do not fabricate bank payments');
  assert.equal(f.readTable('finance_transaction')[0].amount,Number(cash)*100);
  assert(f.readTable('goods').every(row=>row.stock===100),'price changes preserve quantities; returns restore the actual goods');
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  if(excludeCustomerCommission) {
    const customer='Commission control';
    await action('desktop-customer-save',{name:customer,salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
    const request={...payload,customer,customerCommissionExcluded:false};
    const quote=(await store.queryDatabaseDetail({module:'orderPricingPreview',...request})).row;
    const control=(await store.mutateDesktopOrderCreateInDatabase({...request,reason:'Commission control',operationId:'commission-included-control-0001',
      previewFingerprint:quote.previewFingerprint,expectedDatabaseRevision:quote.databaseRevision})).order;
    await store.mutateOrderPaymentInDatabase({...actor,orderNo:control.orderNo,cashAmount:'81000',collection:true,
      paymentTenders:[{method:'现金',amount:'81000',financeAccountId:accountId}]});
    await verifyCustomerCommission(customer,[],630000);
    const line=control.items.find(item=>item.goodsId===b.id);
    const returned=await action('desktop-return-save',{customer,sourceOrderNo:control.orderNo,items:[{goodsId:b.id,sourceOrderLineId:line.lineId,quantity:2}]});
    await verifyCustomerCommission(customer,[[returned.row.id,3600000,-180000]],450000);
    await verifyCustomerCommission('Buyer',excludedEvents,0);
    await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  }
  console.log('ORDER_PRICING_COMMISSION_PASS',mode,native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
