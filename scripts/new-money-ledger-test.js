const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),Module=require('node:module');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-new-money-'));
  process.env.BUSINESS_MANAGER_USER_DATA=root;process.env.BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE=native?'0':'1';
  delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;delete process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST;
  const original=Module._load;Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>root}}:original.call(this,name,...args);};
  const store=require('../src/store'),state=await store.loadState();
  assert.equal(state.settings.amountFormatVersion,2);assert.equal(state.orders.length,0);assert.equal(state.customers.length,0);assert.equal(state.goods.length,0);
  assert.equal(state.settings.commissionSetup.status,'pending');
  assert(!fs.existsSync(path.join(root,'.money-new-ledger.json')));
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,actor:'admin'});
  await action('desktop-onboarding-start',{mode:'new'});
  await action('desktop-sales-rep-save',{name:'First rep',baseSalary:'0',commissionRate:0});
  await action('desktop-customer-save',{name:'First customer',salesRep:'First rep',returnBalance:'0',commissionBalance:'0'});
  const category=await action('desktop-goods-category-save',{name:'First category'});
  const goods=await action('desktop-goods-save',{name:'First item',categoryId:category.id,originalPrice:'100',size:'8',color:'NATURE',stock:10});
  const order=()=>store.mutateDesktopOrderCreateInDatabase({customer:'First customer',items:[{goodsId:goods.id,quantity:1}],actor:'admin'});
  await assert.rejects(order(),/佣金/);
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',actor:'admin'});
  await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
  const saved=await order();assert.equal(saved.order.orderAmount,10000);
  const reloaded=await store.loadState();assert.equal(reloaded.settings.amountFormatVersion,2);assert.equal(reloaded.orders.length,1);
  const backup=await store.queryBusinessBackupSnapshot();assert.equal(backup.schemaVersion,10);await store.queryBusinessBackupInfo(backup.snapshot);
  assert.equal((await store.databaseHealthCheck()).ok,true);
  if(native){const before=await store.queryLedgerGeneration(),fileBackup=await store.createAutomaticDatabaseBackup('v2-file-restore',{force:true});
    const restored=await store.restoreDatabaseFileFromBackup(fileBackup.path);assert.equal(restored.sourceVersion,19);
    assert.notEqual(await store.queryLedgerGeneration(),before);assert.equal((await store.databaseHealthCheck()).ok,true);}
  console.log('NEW_MONEY_LEDGER_PASS',native?'native':'sqljs',root);
})().catch(error=>{console.error(error.code,error.stack,error.details||'');process.exitCode=1;});
