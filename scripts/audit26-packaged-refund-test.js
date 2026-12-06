'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {_electron}=require('../vendor/test-runner/node_modules/playwright'),helper=require('./update-nsis-e2e-test');
const root=path.resolve(process.argv[2]||''),relative=path.relative(os.tmpdir(),root);
assert(relative.startsWith('business-manager-money-install-')&&!relative.startsWith('..')&&!path.isAbsolute(relative));
const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data'),file=path.join(data,'business-manager.sqlite');
const read=()=>{const db=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});try{return{
  sources:db.prepare('SELECT amount_minor,available_minor,reserved_minor FROM customer_fund_source ORDER BY id').all(),
  bank:db.prepare('SELECT id,transaction_type,amount FROM finance_transaction ORDER BY id').all(),
  orders:db.prepare('SELECT order_no,paid_amount,arrears_amount FROM sales_order ORDER BY id').all(),
  refunds:db.prepare('SELECT id,status,amount_minor,unsettled_reason FROM customer_refund ORDER BY rowid').all(),
  operations:db.prepare('SELECT COUNT(*) AS count FROM customer_fund_operation').get().count,
  counters:db.prepare('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key').all(),
  foreignKeys:db.prepare('PRAGMA foreign_key_check').all()};}finally{db.close();}};
(async()=>{
 const lease=helper.lockInstallerTests();let app;
 try{
  const baseline=read();assert.equal(baseline.sources.length,1);assert.equal(baseline.sources[0].available_minor,205000);assert(baseline.orders.some(r=>r.arrears_amount>0));
  const version=JSON.parse(fs.readFileSync(path.join(install,'current.json'),'utf8')).version;
  const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_ROOT:install,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.BUSINESS_MANAGER_RELEASE_CONFIG;
  app=await _electron.launch({executablePath:path.join(install,'versions',version,'BusinessManager.exe'),args:['--disable-gpu'],env});
  const page=await app.firstWindow();page.setDefaultTimeout(30000);await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  assert.equal((await page.evaluate(()=>nativeDesktopAPI.getCloudBootstrap())).active,true);
  const identities=await page.evaluate(async()=>({customerId:(await nativeDesktopAPI.queryDatabaseList({module:'customerManage',page:1,pageSize:30})).rows.find(r=>r.name==='Upgrade customer').id,accountId:(await nativeDesktopAPI.queryDatabaseList({module:'financeAccounts',page:1,pageSize:30})).rows.find(r=>r.name==='Isolated acceptance bank').id}));
  const request=payload=>page.evaluate(async({customerId,payload})=>{const context=await nativeDesktopAPI.queryDatabaseList({module:'customerFunds',filters:{customerId}});return{customerId,...payload,requestId:crypto.randomUUID(),ledgerGeneration:context.ledgerGeneration,expectedLedgerRevision:context.ledgerRevision};},{...identities,payload});
  const act=(action,payload)=>page.evaluate(async({action,payload})=>{const b=await nativeDesktopAPI.bootstrapDatabase();return(await nativeDesktopAPI.mutateDatabase({action:'desktop-customer-funds-'+action,payload,meta:{baseRevision:b.__revision,moneyProtocolVersion:2}})).result;},{action,payload});
  const draftInput={amount:'50',sourceKind:'prepayment',reason:'实际退还本次多付款的50奈拉尾款'};
  const beforeRejected=read();await assert.rejects(act('refund-draft',await request(draftInput)),/欠款|管理员|抵债/);assert.deepEqual(read(),beforeRejected,'missing debt decision must not write any fund record or reserve a number');
  const reason='隔离验收：明确保留原订单欠款，退还本笔超收尾款；不跨单抵债。';
  const draft=await act('refund-draft',await request({...draftInput,unsettledReason:reason}));
  await act('refund-reserve',await request({refundId:draft.refundId}));const reserved=read();assert.equal(reserved.sources[0].available_minor,200000);assert.equal(reserved.sources[0].reserved_minor,5000);assert.deepEqual(reserved.bank,baseline.bank);
  await act('refund-cancel',await request({refundId:draft.refundId}));const cancelled=read();assert.equal(cancelled.sources[0].available_minor,205000);assert.equal(cancelled.sources[0].reserved_minor,0);assert.deepEqual(cancelled.bank,baseline.bank);
  const next=await act('refund-draft',await request({...draftInput,unsettledReason:reason}));await act('refund-reserve',await request({refundId:next.refundId}));
  const payRequest=await request({refundId:next.refundId,accountId:identities.accountId,voucher:'隔离验收，人工已支付50奈拉'});await act('refund-pay',payRequest);assert.equal((await act('refund-pay',payRequest)).replayed,true);
  await app.close();app=null;const after=read();assert.deepEqual(after.orders,baseline.orders);assert.equal(after.sources[0].available_minor,200000);assert.equal(after.sources[0].reserved_minor,0);
  assert.deepEqual(after.bank.map(r=>[r.transaction_type,r.amount]),[['income',1205000],['expense',5000]]);assert.equal(after.bank.reduce((sum,r)=>sum+(r.transaction_type==='income'?r.amount:-r.amount),0),1200000);assert.deepEqual(after.foreignKeys,[]);
  assert.deepEqual(after.refunds.map(r=>r.status),['cancelled','paid']);assert(after.refunds.every(r=>r.unsettled_reason===reason));
  fs.writeFileSync(path.join(root,'packaged-refund-result.json'),JSON.stringify({passed:true,version,fixtureBypass:false,moneyBypass:false,baseline,reserved,cancelled,after,repeatedPaymentDidNotDuplicate:true},null,2));
  console.log('AUDIT26_PACKAGED_REFUND_PASS '+root);
 }finally{await app?.close().catch(()=>{});lease.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
