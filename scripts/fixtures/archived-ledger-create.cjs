// Run with the archived application's own Electron and store implementation.
const path=require('node:path'),Module=require('node:module');
const fixturePath=require('../../src/shared/maintenance-journal').safePath(path.resolve(process.env.BUSINESS_MANAGER_USER_DATA||'.'));
const fixtureRelative=path.relative(require('node:fs').realpathSync(require('node:os').tmpdir()),fixturePath);
if(path.isAbsolute(fixtureRelative)||fixtureRelative.startsWith('..')||!/^business-manager-(money-install|valid-legacy)-/.test(fixtureRelative.split(path.sep)[0]))throw new Error('Archived fixture creation requires its isolated temporary workspace.');
process.env.BUSINESS_MANAGER_USER_DATA=fixturePath;
const original=Module._load;
Module._load=function(name,...args){return name==='electron'?{app:{getPath:()=>process.env.BUSINESS_MANAGER_USER_DATA}}:original.call(this,name,...args);};
(async()=>{
  const store=require(path.join(process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP,'resources','app.asar','src','store.js'));
  await store.loadState();
  await store.mutateActionInDatabase('desktop-onboarding-start',{mode:'new',actor:'admin'});
  const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-preset-apply',{mode:'disabled',actor:'admin'});
  if (draft.status === 'draft') await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,actor:'admin'});
  else if (!['active','scheduled'].includes(draft.status)) throw Error('Unsupported archived preset state: '+draft.status);
  const state=await store.loadState(),company=state.configs.find(row=>row.code==='company_name');
  await store.mutateActionInDatabase('desktop-system-record-save',{...company,entity:'configs',value:'Upgrade Fixture',actor:'admin'});
  await store.mutateActionInDatabase('desktop-onboarding-progress',{stepId:'company',status:'completed',actor:'admin'});
  await store.mutateActionInDatabase('desktop-onboarding-complete',{teachingSkipped:true,actor:'admin'});
  await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Upgrade rep',baseSalary:0,commissionRate:0,actor:'admin'});
  await store.mutateActionInDatabase('desktop-customer-save',{name:'Upgrade customer',salesRep:'Upgrade rep',returnBalance:0,commissionBalance:0,actor:'admin'});
  const category=await store.mutateActionInDatabase('desktop-goods-category-save',{name:'Upgrade category',actor:'admin'});
  const goods=await store.mutateActionInDatabase('desktop-goods-save',{name:'Upgrade item',categoryId:category.id,originalPrice:1000,size:'8',color:'NATURE',stock:10,actor:'admin'});
  const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Upgrade customer',items:[{goodsId:goods.id,quantity:2}],actor:'admin'})).order;
  await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:1000,collection:true,actor:'admin'});
  require('node:fs').writeFileSync(path.join(process.env.BUSINESS_MANAGER_USER_DATA,'archived-business-backup.json'),JSON.stringify(typeof store.queryBusinessBackupSnapshot === 'function' ? await store.queryBusinessBackupSnapshot() : await store.loadState()));
  console.log('ARCHIVED_LEDGER_CREATED',order.orderNo);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
