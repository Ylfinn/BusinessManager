const assert = require('node:assert/strict');
const fs = require('node:fs');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'}); process.exit(result.status??1);
}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native});
  const {store}=f;
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin',actorId:1});
  const category=await action('desktop-goods-category-save',{name:'Reporting'});
  await action('desktop-sales-rep-save',{name:'Report rep',baseSalary:'0',commissionRate:0.1});
  await action('desktop-customer-save',{name:'Report buyer',salesRep:'Report rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Decimal',size:'8',color:'NATURE',originalPrice:'12.34',stock:100});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Report buyer',items:[{goodsId:goods.id,quantity:3}],actor:'admin'})).order;
  await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:'37.02',collection:true,actor:'admin'});
  for(const module of ['dailySales','customerAccounts','salesRepStats','salesRanking','merchandisingStats','yearPurchaseRanking']) {
    const result=await store.queryDatabaseStats({module,filters:{currencyCode:'USD'},page:1,pageSize:20});
    assert.equal(result.amountFormatVersion,2,module); assert.equal(result.rows.length,1,module);
    assert.equal(result.currencyCode,'USD');
    assert.equal(result.rows[0].orderAmount??result.rows[0].salesAmount,3702,module);
    if(module==='salesRepStats') assert.equal(result.rows[0].commissionAmount,370);
  }
  const denied=await store.queryDatabaseStats({module:'salesRanking',filters:{__scopeSalesReps:[]},page:1,pageSize:20});
  assert.equal(denied.rows.length,0,'an empty trusted sales scope must remain empty');
  const config=JSON.parse(f.readTable('system_config').find(row=>row.code==='currency_code').payload_json);
  await assert.rejects(action('desktop-system-record-save',{...config,entity:'configs',value:'NGN'}),{code:'BUSINESS_CURRENCY_LOCKED'});
  require('./fixtures/scale-native-ledger.cjs').setHistoricalFixtureCurrency(f.file,'NGN');
  const ngnSetup=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',actor:'admin'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:ngnSetup.versionId,confirmed:true,actor:'admin'});
  const nairaGoods=await action('desktop-goods-save',{categoryId:category.id,name:'Naira',size:'10',color:'NATURE',originalPrice:'1000',stock:100});
  const nairaOrder=(await store.mutateDesktopOrderCreateInDatabase({customer:'Report buyer',items:[{goodsId:nairaGoods.id,quantity:1}],actor:'admin'})).order;
  await store.mutateOrderPaymentInDatabase({orderNo:nairaOrder.orderNo,cashAmount:'1000',collection:true,actor:'admin'});
  const mixed=await store.queryDatabaseStats({module:'customerAccounts',page:1,pageSize:20});
  assert.equal(mixed.summary.multipleCurrencies,true);
  assert.equal(mixed.summary.orderAmount,null,'there is no valid total across USD and NGN');
  assert.deepEqual(mixed.summary.byCurrency.map(row=>[row.currencyCode,row.orderAmount]),[['NGN',100000],['USD',3702]]);
  // A bounded projection fixture exercises both sides of the 500-group path.
  // Business writes and currency/commission semantics are verified above;
  // these 501 daily groups have explicit independent totals and page positions.
  const db = new f.SQL.Database(fs.readFileSync(f.file));
  const template = f.rows(db,"SELECT * FROM money_financial_event WHERE currency_code='USD' AND event_type='order' LIMIT 1")[0];
  assert(template);
  const days = Array.from({length:501},(_,index)=>new Date(Date.UTC(2024,0,1+index)).toISOString().slice(0,10));
  db.run('BEGIN');db.run('DELETE FROM money_financial_event');
  const keys = Object.keys(template), insert = db.prepare(`INSERT INTO money_financial_event (${keys.map(key=>'"'+key+'"').join(',')}) VALUES (${keys.map(()=>'?').join(',')})`);
  try {
    for (let index=0;index<days.length;index++) {
      const row = {...template,event_key:'report-group-'+index,event_date:days[index],order_count:1,quantity:3,order_amount:3702,payable_amount:3702,cash_amount:0,customer_commission:0,sales_commission:0};
      insert.run(keys.map(key=>row[key]??null));
    }
  } finally {insert.free();}
  db.run('COMMIT');fs.writeFileSync(f.file,Buffer.from(db.export()));db.close();
  for (const count of [499,500,501]) {
    const filters = {currencyCode:'USD',startDate:days[0],endDate:days[count-1]};
    const result = await store.queryDatabaseStats({module:'dailySales',filters,page:2,pageSize:100});
    assert.equal(result.total,count);assert.equal(result.pageCount,Math.ceil(count/100));
    assert.equal(result.rows.length,100);assert.equal(result.rows[0].date,days[100]);assert.equal(result.rows[0].id,101);
    assert.equal(result.rows[99].date,days[199]);
    assert(result.rows.every(row=>row.currencyCode==='USD'&&row.orderAmount===3702&&row.quantity===3));
    assert.equal(result.summary.orderAmount,3702*count);assert.equal(result.summary.quantity,3*count);
    const first = await store.queryDatabaseStats({module:'dailySales',filters,page:1,pageSize:30});
    assert.deepEqual(first.summary,result.summary,'pagination cannot change any overall currency total');
  }
  const hidden = await store.queryDatabaseStats({module:'dailySales',filters:{__scopeSalesReps:[]},page:1,pageSize:30});
  assert.equal(hidden.total,0);assert.deepEqual(hidden.rows,[],'the aggregated-group shortcut cannot widen trusted scope');
  console.log('MONEY_V2_REPORTING_PASS '+(native?'native':'sqljs'));
  console.log('Evidence: '+f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
