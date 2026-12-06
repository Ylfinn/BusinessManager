const assert=require('node:assert/strict'),native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native}),s=f.store;
  const action=(name,payload)=>s.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const category=await action('desktop-goods-category-save',{name:'Detail reports'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  let usd;
  for(const currency of ['USD','NGN']) {
    if(currency==='NGN') {
      const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
      await assert.rejects(action('desktop-system-record-save',{...config,entity:'configs',value:'NGN'}),{code:'BUSINESS_CURRENCY_LOCKED'});
      require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,'NGN');
      const draft=await s.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',actor:'admin'});
      await s.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
    }
    const price=currency==='USD'?'12.34':'1000';
    const goods=await action('desktop-goods-save',{categoryId:category.id,name:currency,size:currency==='USD'?'8':'10',color:'NATURE',originalPrice:price,stock:30});
    const order=(await s.mutateDesktopOrderCreateInDatabase({customer:'Buyer',items:[{goodsId:goods.id,quantity:3}],actor:'admin'})).order;
    if(currency==='USD')usd=order;
    await s.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:price,collection:true,actor:'admin',actorId:1});
    await action('desktop-sample-save',{customer:'Buyer',salesRep:'Rep',owner:'admin',items:[{goodsId:goods.id,quantity:1,unitPrice:price}]});
  }
  const wire=require('../src/shared/money-wire');
  for(const module of ['orderItemDetails','paymentFlowDetails','sampleItemDetails']) {
    const result=await s.queryDatabaseList({module,page:1,pageSize:20});
    assert.equal(result.amountFormatVersion,2,module+' declares its verified format');
    assert.equal(result.total,2);assert.deepEqual(new Set(result.rows.map(row=>row.currencyCode)),new Set(['USD','NGN']));
    const encoded=wire.envelope(result,'NGN'),dollars=encoded.rows.find(row=>row.currencyCode==='USD');
    assert.equal(module==='paymentFlowDetails'?dollars.cashAmount:dollars.unitPrice,'12.34');
    if(module==='orderItemDetails')assert.equal(dollars.amount,'37.02');
    const filtered=await s.queryDatabaseList({module,filters:{currencyCode:'USD',exactSalesRep:'Rep'},page:9,pageSize:1});
    assert.equal(filtered.total,1);assert.equal(filtered.page,1);assert.equal(filtered.rows[0].currencyCode,'USD');
    await assert.rejects(s.queryDatabaseList({module,filters:{currencyCode:'USD'},page:9,pageSize:1,pagePolicy:'strict'}),{code:'REPORT_DATA_CHANGED'});
    assert.equal((await s.queryDatabaseList({module,filters:{__scopeSalesReps:['Someone else']},pageSize:20})).total,0);
  }
  const detail=await s.queryDatabaseDetail({module:'orderManage',businessNo:usd.orderNo});
  const encoded=wire.envelope(detail,'NGN');
  assert.equal(encoded.row.currencyCode,'USD');assert.equal(encoded.row.items[0].unitPrice,'12.34');
  const items=await s.queryDatabaseStats({module:'dailySalesItemSummary',page:1,pageSize:1});
  assert.equal(items.total,2);assert.equal(items.rows.length,1);assert.equal(items.summary.amount,null);
  const summary=wire.envelope(items,null).summary.byCurrency;
  assert.equal(summary.find(row=>row.currencyCode==='USD').amount,'37.02');
  assert.equal(summary.find(row=>row.currencyCode==='NGN').amount,'3000.00');
  const single=await s.queryDatabaseStats({module:'dailySalesItemSummary',filters:{currencyCode:'USD'},page:1,pageSize:20});
  assert.equal(single.total,1);assert.equal(single.rows[0].quantity,3);assert.equal(single.rows[0].amount,3702);
  assert.equal((await s.queryDatabaseStats({module:'dailySalesItemSummary',filters:{__scopeSalesReps:['Someone else']},page:1,pageSize:20})).total,0);
  console.log('MONEY_V2_DETAILS_PASS',native?'native':'sqljs',f.root);
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
