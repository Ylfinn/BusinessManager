const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
if (process.argv.includes('--native') && !process.versions.electron) {
  const child = require('child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'), [__filename, '--native'], { env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true });
  process.exit(child.status ?? 1);
}
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'commission-order-boundary-'));
process.env.BUSINESS_MANAGER_USER_DATA=folder;
process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';
process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=process.argv.includes('--native')?'0':'1';
const load=Module._load;Module._load=function(name,parent,main){if(name==='electron')return {app:{getPath:()=>folder}};return load.call(this,name,parent,main)};
const store=require('../src/store');
(async()=>{
  await store.loadState(true);
  await store.mutateActionInDatabase('desktop-onboarding-start',{mode:'new',actor:'setup-test'});
  const before=await store.queryBusinessBackupSnapshot();
  await assert.rejects(()=>store.mutateDesktopOrderCreateInDatabase({customer:'missing',items:[{goodsId:1,quantity:1}],initialSetup:true}),{code:'COMMISSION_SETUP_REQUIRED'});
  await assert.rejects(()=>store.mutateMobileOrderCreateInDatabase({type:'customer',id:1,name:'missing'},{submissionProtocol:4,receiverId:'probe',ledgerIdentity:'probe',clientOrderId:'probe',customerId:1,items:[{goodsId:1,quantity:1}]}),{code:'COMMISSION_SETUP_REQUIRED'});
  const after=await store.queryBusinessBackupSnapshot();
  assert.deepEqual(after.snapshot.modules,before.snapshot.modules,'Rejected orders must not reserve numbers or write business rows');
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',actor:'setup-test'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'setup-test'});
  const category=await store.mutateActionInDatabase('desktop-goods-category-save',{name:'测试分类',actor:'setup-test'});
  const goods=await store.mutateActionInDatabase('desktop-goods-save',{name:'测试商品',categoryId:category.id,size:'8',color:'NATURE',originalPrice:1000,discount:1,stock:5,actor:'setup-test'});
  await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'测试业务员',commissionRate:0,baseSalary:0,actor:'setup-test'});
  await store.mutateActionInDatabase('desktop-customer-save',{name:'测试客户',salesRep:'测试业务员',actor:'setup-test'});
  const created=await store.mutateDesktopOrderCreateInDatabase({customer:'测试客户',salesRep:'测试业务员',items:[{goodsId:goods.id,quantity:1}],actor:'setup-test'});
  assert(created.order.orderNo);assert.equal(created.order.commissionRuleVersionId,draft.versionId);
  assert.equal((await store.queryDatabaseList({module:'orderMoney'})).total,1);
  console.log('COMMISSION_SETUP_ORDER_TEST_PASS',process.argv.includes('--native')?'native':'sqljs');
})().catch(error=>{console.error(error);process.exitCode=1});
