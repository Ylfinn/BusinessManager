'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const native = process.argv.includes('--native');
if (native && !process.versions.electron) {
  const child = require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename,'--native'],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});
  process.exit(child.status ?? 1);
}
let fixture;
(async () => {
  fixture = await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native});
  const {store} = fixture;
  const actor = {actor:'admin',actorId:1};
  const action = (name,payload) => store.mutateActionInDatabase(name,{...payload,...actor});
  const commission = (name,payload) => store.mutateCustomerCommissionInDatabase('desktop-commission-'+name,{...payload,...actor});
  const draft = await commission('setup-revise',{});
  await commission('rule-save',{versionId:draft.versionId,name:'Full amount instant',currencyCode:'NGN',type:'order_tier',
    basis:'full_order_first_positive_payment',fulfillmentType:'instant_deduction',tiers:[{minAmount:'0',maxAmount:null,ratePercent:5}]});
  await commission('setup-confirm',{versionId:draft.versionId,confirmed:true});
  const category = await action('desktop-goods-category-save',{name:'Instant return'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'0',commissionRate:0});
  const customer = await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep'});
  const goods = await action('desktop-goods-save',{categoryId:category.id,name:'Item',size:'8',color:'NATURE',originalPrice:'1000',stock:3});
  const {order} = await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:3}]});
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'2800',collection:true});
  const originalPayments = fixture.readTable('order_payment');
  assert.equal(originalPayments[0].commission_auto_deduction,20000);
  const balances = [93300,186700,280000];
  const deductions = [6700,6600,6700];
  const saved = [];
  for (let index=0;index<3;index++) {
    const result = await action('desktop-return-save',{sourceOrderNo:order.orderNo,customer:'Buyer',
      items:[{goodsId:goods.id,sourceOrderLineId:order.items[0].lineId,quantity:1,size:'8',color:'NATURE'}]});
    saved.push(result.row);
    assert.equal(result.row.grossReturnAmount,100000);
    assert.equal(result.row.receivableReduction,0);
    assert.equal(result.row.commissionBenefitRetained,deductions[index]);
    assert.equal(result.row.returnAccountCreditAmount,100000-deductions[index]);
    assert.equal(result.row.paymentCoverage.filter(entry=>entry.kind==='automatic').reduce((sum,entry)=>sum+entry.amount,0),deductions[index]);
    assert.equal(fixture.readTable('customer_return_account').find(row=>row.customer_id===customer.id).available_balance,balances[index]);
    const snapshot = (await store.queryBusinessBackupSnapshot()).snapshot;
    await store.queryBusinessBackupInfo(snapshot);
  }
  assert.deepEqual(fixture.readTable('order_payment'),originalPayments);
  assert.equal(fixture.readTable('finance_transaction').length,0);
  assert.equal(fixture.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),0);
  await action('desktop-return-delete',{id:saved[2].id,returnNo:saved[2].returnNo});
  assert.equal(fixture.readTable('customer_return_account').find(row=>row.customer_id===customer.id).available_balance,186700);
  assert.equal(fixture.readTable('customer_commission_ledger').reduce((sum,row)=>sum+row.earned_amount,0),6700);
  assert.deepEqual(fixture.readTable('order_payment'),originalPayments);
  await store.queryBusinessBackupInfo((await store.queryBusinessBackupSnapshot()).snapshot);
  console.log('RETURN_FULL_INSTANT_SETTLEMENT_PASS',native?'native':'sqljs');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{
  if(!fixture)return;
  await fixture.store.closeStoreWorkerConnections();
  const directory=fs.realpathSync(fixture.root);
  if(path.dirname(directory)!==fs.realpathSync(os.tmpdir()) || !path.basename(directory).startsWith('business-manager-money-v2-runtime-'))throw new Error('Unverified cleanup target');
  fs.rmSync(directory,{recursive:true});
});
