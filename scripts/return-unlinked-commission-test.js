'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,'--native'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(run.status??1);}
let f;
(async()=>{
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});
  const {store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
  await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Unlinked return collection',currencyCode:'NGN',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
  const category=await action('desktop-goods-category-save',{name:'Unlinked return category'});
  await action('desktop-sales-rep-save',{name:'Unlinked return rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Unlinked return buyer',salesRep:'Unlinked return rep',returnBalance:'0',commissionBalance:'0'});
  const customer=f.readTable('customer').find(row=>row.name==='Unlinked return buyer');
  const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Unlinked return item',size:'8',color:'NATURE',originalPrice:'30000',stock:10,customerCommissionRate:0.1});
  const other=await action('desktop-goods-save',{categoryId:category.id,name:'Unlinked retained item',size:'10',color:'NATURE',originalPrice:'20000',stock:10,customerCommissionRate:0.05});
  const pricing={lines:[{goodsId:goods.id,kind:'unit-price',value:'25000'}],order:{kind:'amount',value:'9000'}};
  const preview=(await store.queryDatabaseDetail({...actor,module:'orderPricingPreview',customer:customer.name,items:[{goodsId:goods.id,quantity:2},{goodsId:other.id,quantity:2}],pricing})).row;
  const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:customer.name,items:[{goodsId:goods.id,quantity:2},{goodsId:other.id,quantity:2}],pricing,reason:'cash sale',operationId:'unlinked-return-order-0001',previewFingerprint:preview.previewFingerprint,expectedDatabaseRevision:preview.databaseRevision})).order;
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'20000',collection:true});
  assert.equal(f.readTable('app_meta').find(row=>row.key==='finance_link_enabled')?.value||'0','0');
  const originalPayments=f.readTable('order_payment');
  const returned=await action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:customer.name,
    items:[{goodsId:goods.id,sourceOrderLineId:order.items.find(item=>item.goodsId===goods.id).lineId,quantity:1,size:'8',color:'NATURE',unitPrice:'25000'}]});
  assert.equal(returned.row.grossReturnAmount,2250000);
  assert.equal(returned.row.receivableReduction,2250000);
  assert.equal(returned.row.deductionAmount,0);
  assert.equal(returned.row.returnAccountCreditAmount,0);
  assert.equal(f.readTable('sales_order').find(row=>row.order_no===order.orderNo).arrears_amount,3850000);
  assert.deepEqual(f.readTable('order_payment'),originalPayments,'return may not rewrite original payment rows');
  assert.equal(f.readTable('finance_transaction').length,0,'unlinked cash collection and receivable adjustment do not fabricate finance ledger rows');
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'35000',collection:true});
  let savedOrder=f.readTable('sales_order').find(row=>row.order_no===order.orderNo);
  assert.equal(savedOrder.arrears_amount,350000,'subsequent collection reconciles against receivable after the first return exactly once');
  const sourceB=f.readTable('sales_order_item').find(row=>row.order_id===order.id && row.goods_id===other.id);
  const returnB=await action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:customer.name,
    items:[{goodsId:other.id,sourceOrderLineId:order.items.find(item=>item.goodsId===other.id).lineId,quantity:1,size:'10',color:'NATURE',unitPrice:'20000'}]});
  assert.equal(returnB.row.grossReturnAmount,sourceB.amount/2);
  assert.equal(returnB.row.receivableReduction,350000);
  assert.equal(returnB.row.returnAccountCreditAmount,sourceB.amount/2-350000,'only the return value above remaining receivable enters the return account');
  savedOrder=f.readTable('sales_order').find(row=>row.order_no===order.orderNo);
  assert.equal(savedOrder.arrears_amount,0);
  assert.equal(f.readTable('order_payment').filter(row=>row.order_no===order.orderNo).length,2);
  assert.equal(f.readTable('customer_return_account').find(row=>row.customer_id===customer.id)?.available_balance||0,sourceB.amount/2-350000);
  assert.deepEqual(f.readTable('return_order').map(row=>row.receivable_reduction),[2250000,350000]);
  await store.queryBusinessBackupInfo();
  await action('desktop-sales-rep-save',{name:'Return scope A',baseSalary:'0',commissionRate:0});
  await action('desktop-sales-rep-save',{name:'Return scope B',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'Return scope buyer',salesRep:'Return scope B',returnBalance:'0',commissionBalance:'0'});
  const scopeCustomer=f.readTable('customer').find(row=>row.name==='Return scope buyer');
  const scopeOrder=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:scopeCustomer.name,salesRep:'Return scope B',items:[{goodsId:other.id,quantity:1}]})).order;
  await action('desktop-customer-save',{id:scopeCustomer.id,name:scopeCustomer.name,salesRep:'Return scope A'});
  const role=await action('desktop-role-save',{name:'Return scope backstop',code:'return_scope_backstop',scope:'指定销售代表',dataScopeSalesReps:['Return scope A'],permissions:['returnService','customerManage']});
  const scopedUser=await action('desktop-user-save',{nickname:'Return scope backstop',username:'return_scope_backstop',password:'return-scope-test-123',roleId:role.id,status:'启用'});
  await assert.rejects(store.mutateActionInDatabase('desktop-return-save',{sourceOrderNo:scopeOrder.orderNo,customer:scopeCustomer.name,salesRep:'Return scope A',
    items:[{goodsId:other.id,sourceOrderLineId:scopeOrder.items[0].lineId,size:'10',color:'NATURE',quantity:1,unitPrice:'20000'}],
    actor:'return_scope_backstop',actorUsername:'return_scope_backstop',actorId:scopedUser.id}),error=>error.code==='DATA_SCOPE_FORBIDDEN');
  assert.equal(f.readTable('return_order').some(row=>row.source_order_no===scopeOrder.orderNo),false,'SQLite write transaction also rejects a customer reassigned into scope when the source order remains outside it');
  console.log('RETURN_UNLINKED_COMMISSION_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;}).finally(async()=>{
  if(!f?.root)return;
  await f.store.closeStoreWorkerConnections?.();
  const root=path.resolve(f.root),temp=fs.realpathSync(os.tmpdir());
  if(path.dirname(root)!==temp||!path.basename(root).startsWith('business-manager-money-v2-runtime-')||fs.realpathSync(root)!==root)throw new Error('Refusing unverified fixture cleanup: '+root);
  fs.rmSync(root,{recursive:true,force:true});
});
