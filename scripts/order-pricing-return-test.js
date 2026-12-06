const assert = require('node:assert/strict');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const run = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
(async () => {
  const f = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});
  const {store} = f, actor = {actor:'admin',actorUsername:'admin',actorId:1};
  const action = (name,payload) => store.mutateActionInDatabase(name,{...payload,...actor});
  if (process.argv.includes('--commission')) {
    const draft = await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Original product rates',
      currencyCode:'NGN',type:'product_rate',fulfillmentType:'monthly',basis:'actual_payment'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
  }
  const category = await action('desktop-goods-category-save',{name:'Pricing returns'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods = await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'200',stock:100,customerCommissionRate:0});
  await store.mutateFinanceInDatabase('desktop-finance-account-save',{...actor,name:'Cash',accountType:'cash',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
  const accountId = f.readTable('finance_account')[0].id;
  await store.mutateFinanceInDatabase('desktop-finance-link-toggle',{...actor,enabled:1});
  let op = 0;
  const create = async () => {
    const payload = {...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:3}],pricing:{order:{kind:'amount',value:'100'}}};
    const preview = (await store.queryDatabaseDetail({module:'orderPricingPreview',...payload})).row;
    return (await store.mutateDesktopOrderCreateInDatabase({...payload,operationId:`pricing-return-create-${++op}`,reason:'Bulk purchase',
      previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  };
  const pay = (order,amount) => store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:amount,collection:true,
    paymentTenders:[{method:'现金',amount,financeAccountId:accountId}]});
  const payload = (order,quantity=1) => ({customer:'Buyer',sourceOrderNo:order.orderNo,items:[{
    goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity,unitPrice:'200',size:'8',color:'NATURE'}]});
  const tables = ['sales_order','sales_order_item','order_payment','order_payment_item_allocation','goods','customer','customer_return_account',
    'customer_fund_source','customer_fund_movement','finance_transaction','return_order','return_order_item','business_no_counter','audit_log','dashboard_revision'];
  const read = () => Object.fromEntries(tables.map(table => [table,f.readTable(table)]));
  const full = await create();
  assert.equal(full.orderAmount,50000);
  await pay(full,'500');
  const returns = [];
  for (const expected of [16700,16600,16700]) {
    const preview = await store.queryDatabaseList({module:'commissionReturnPreview',businessNo:full.orderNo,items:payload(full).items});
    assert.equal(preview.grossReturnAmount,expected,'independent cumulative half-up targets are 167,333,500 naira');
    const result = await action('desktop-return-save',payload(full));
    assert.equal(result.row.items[0].amount,expected);
    assert.equal(result.row.grossReturnAmount,expected);
    assert.equal(result.row.deductionAmount,expected);
    assert.equal(result.row.sourcePricingVersion,2);
    returns.push(result.row);
  }
  assert.equal(f.readTable('customer_return_account')[0].available_balance,50000);
  const before = read();
  await assert.rejects(action('desktop-return-delete',{id:returns[0].id,returnNo:returns[0].returnNo}),{code:'ORDER_PRICING_DEPENDENT_RETURN'});
  assert.deepEqual(read(),before,'refusing an earlier return must leave every financial table unchanged');
  const partial = await create();
  await pay(partial,'300');
  const returned = await action('desktop-return-save',payload(partial));
  assert.equal(returned.row.receivableReduction,16700);
  assert.equal(returned.row.deductionAmount,0,'never-collected money cannot become cash refund rights');
  assert.equal(f.readTable('sales_order').find(row=>row.id===partial.id).arrears_amount,3300);
  const beforeInvalid = read();
  await assert.rejects(pay(partial,'32'),/步长/);
  assert.deepEqual(read(),beforeInvalid);
  await pay(partial,'33');
  assert.equal(f.readTable('sales_order').find(row=>row.id===partial.id).arrears_amount,0);
  assert.equal(f.readTable('order_payment').filter(row=>row.order_id===partial.id).reduce((sum,row)=>sum+row.cash_amount,0),33300);
  assert.equal(f.readTable('finance_transaction').reduce((sum,row)=>sum+row.amount,0),83300,'only real collections enter the bank');
  const duplicate = await create();
  const wrong = payload(duplicate); wrong.items.push({...wrong.items[0]});
  const beforeDuplicate = read();
  await assert.rejects(action('desktop-return-save',wrong),/重复/);
  assert.deepEqual(read(),beforeDuplicate);
  const secondGoods = await action('desktop-goods-save',{categoryId:category.id,size:'10',color:'NATURE',originalPrice:'200',stock:100,customerCommissionRate:0});
  const multiInput = {...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:3},{goodsId:secondGoods.id,quantity:3}],pricing:{order:{kind:'amount',value:'200'}}};
  const multiPreview = (await store.queryDatabaseDetail({module:'orderPricingPreview',...multiInput})).row;
  const multi = (await store.mutateDesktopOrderCreateInDatabase({...multiInput,operationId:'pricing-return-edit-lines',reason:'Two independent return lines',
    previewFingerprint:multiPreview.previewFingerprint,expectedDatabaseRevision:multiPreview.databaseRevision})).order;
  assert.deepEqual(multi.items.map(item=>item.amount),[50000,50000]);
  await pay(multi,'1000');
  const returnLine = item => ({customer:'Buyer',sourceOrderNo:multi.orderNo,items:[{goodsId:item.goodsId,sourceOrderLineId:item.lineId,quantity:1,unitPrice:'200',size:item.size,color:item.color}]});
  const firstLineReturn = (await action('desktop-return-save',returnLine(multi.items[0]))).row;
  const secondLineReturn = (await action('desktop-return-save',returnLine(multi.items[1]))).row;
  const moveEarlierReturn = {...returnLine(multi.items[1]),id:firstLineReturn.id,returnNo:firstLineReturn.returnNo};
  const beforeMove = read();
  await assert.rejects(store.queryDatabaseList({module:'commissionReturnPreview',businessNo:multi.orderNo,rowId:firstLineReturn.id,items:moveEarlierReturn.items}),{code:'ORDER_PRICING_DEPENDENT_RETURN'});
  await assert.rejects(action('desktop-return-save',moveEarlierReturn),{code:'ORDER_PRICING_DEPENDENT_RETURN'});
  const inferredLine = structuredClone(moveEarlierReturn);delete inferredLine.items[0].sourceOrderLineId;
  await assert.rejects(action('desktop-return-save',inferredLine),{code:'ORDER_PRICING_DEPENDENT_RETURN'});
  assert.deepEqual(read(),beforeMove,'an earlier return cannot move into a line with later cumulative allocations, even when its line id is inferred');
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  await action('desktop-return-delete',{id:secondLineReturn.id,returnNo:secondLineReturn.returnNo});
  const moved = (await action('desktop-return-save',moveEarlierReturn)).row;
  assert.equal(moved.grossReturnAmount,16700);
  const remainder = [];
  for (const amount of [16600,16700]) {
    const next = (await action('desktop-return-save',returnLine(multi.items[1]))).row;
    assert.equal(next.grossReturnAmount,amount);remainder.push(next.grossReturnAmount);
  }
  assert.equal(moved.grossReturnAmount+remainder.reduce((sum,value)=>sum+value,0),50000,'moving a return after reversing dependencies must retain the exact 500 NGN line total');
  const backup = await store.queryBusinessBackupSnapshot();
  await store.queryBusinessBackupInfo(backup.snapshot);
  await store.importStateAndAiSnapshot(null,null,null,backup.snapshot);
  const restored = await store.queryBusinessBackupSnapshot();
  assert.deepEqual(restored.snapshot.modules.business.tables.sales_order,backup.snapshot.modules.business.tables.sales_order);
  assert.deepEqual(restored.snapshot.modules.business.tables.return_order_item,backup.snapshot.modules.business.tables.return_order_item);
  console.log('ORDER_PRICING_RETURN_PASS',native?'native':'sqljs',process.argv.includes('--commission')?'commission':'disabled',f.root);
})().catch(error => {console.error(error.stack || error);process.exitCode=1;});
