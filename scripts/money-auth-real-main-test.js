'use strict';
// A new native V2 ledger and real authenticated main IPC, without business
// reads to discover the protocol while a temporary password is in use.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
if(!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{
  env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(result.status??1);}
const {_electron}=require('../vendor/test-runner/node_modules/playwright'),executablePath=require('../vendor/test-runner/node_modules/electron');
const repository=path.resolve(__dirname,'..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-auth-main-')),dataRoot=path.join(root,'data');
for(const name of ['data','roaming','local','chrome'])fs.mkdirSync(path.join(root,name));
Object.assign(process.env,{BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_NEW_LEDGER_V2:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE:'0',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',APPDATA:path.join(root,'roaming'),LOCALAPPDATA:path.join(root,'local')});
const hashes=()=>require('./release-source-snapshot').captureSource(repository).files;
const report={kind:'real-main-forced-money-auth-regression',root,acceptance:false,sourceBefore:hashes(),checks:[],passed:false};
const save=()=>fs.writeFileSync(path.join(root,'report.json'),JSON.stringify(report,null,2)+'\n');
let application;
(async()=>{
  const helper=require('./fixtures/scale-native-ledger.cjs');
  await helper.createTemplates(dataRoot,{orders:64,batchSize:11,customers:4,representatives:2,goodsPerCurrency:5,longPayments:2,hotDayOrders:21,initialStock:1000000,startDate:'2019-01-01',anchorDate:new Date().toISOString().slice(0,10)},()=>{});
  const pool=helper.newPool(dataRoot),users=[];
  try{await pool.start();const {action}=helper.calls(pool);
    const role=await action('desktop-role-save',{name:'Forced V2 regression',code:'forced_v2_regression',scope:'全部',permissions:['orderManage']});
    for(let index=0;index<2;index++){
      const username='forced-v2-'+index;
      const user=await action('desktop-user-save',{username,nickname:'Forced V2 '+index,password:'Initial-fixture-123',roleId:role.id||role.row?.id,status:'启用'});
      const reset=await action('desktop-user-reset-password',{id:user.id||user.row?.id});assert(reset.temporaryPassword);users.push({username,password:reset.temporaryPassword});
    }
  }finally{await pool.close();}
  const db=helper.open(path.join(dataRoot,'business-manager.sqlite'),true);try{helper.assertNativeContract(db);}finally{db.close();}
  const config=path.join(root,'release.json');fs.writeFileSync(config,JSON.stringify({dataContract:require('../src/shared/update-data-contract').contractForMode('v2'),cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}));
  const env={...process.env,BUSINESS_MANAGER_RELEASE_CONFIG:config,BUSINESS_MANAGER_DISABLE_GPU:'1'};delete env.ELECTRON_RUN_AS_NODE;
  application=await _electron.launch({executablePath,args:['--disable-gpu','--user-data-dir='+path.join(root,'chrome'),repository],cwd:repository,env});
  const page=await application.firstWindow();page.setDefaultTimeout(15000);await page.locator('#loginForm').waitFor({state:'visible'});
  for(let index=0;index<users.length;index++){
    const user=users[index],session=await page.evaluate(async credentials=>window.desktopAPI.login(credentials),user);
    assert.equal(session.authenticated,true);assert.equal(session.mustChangePassword,true);assert(Number.isSafeInteger(session.revision));
    if(index===1){await page.reload();await page.waitForFunction(()=>Boolean(window.desktopAPI&&window.BusinessMoneyProtocol)&&BusinessMoneyProtocol.version===2);}
    const protocol=await page.evaluate(()=>BusinessMoneyProtocol.version);assert.equal(protocol,2,'A forced session discovers V2 solely through authentication metadata');
    const active=await page.evaluate(()=>window.desktopAPI.getSession());assert.equal(active.mustChangePassword,true);
    const blocked=await page.evaluate(async revision=>{
      const call=async fn=>{try{await fn();return {ok:true};}catch(error){return {ok:false,message:error.message};}};
      return {read:await call(()=>window.desktopAPI.getAppState()),write:await call(()=>window.desktopAPI.mutateDatabase({action:'desktop-goods-save',payload:{name:'must-not-create'},meta:{baseRevision:revision}}))};
    },active.revision);
    assert.equal(blocked.read.ok,false);assert.match(blocked.read.message,/PASSWORD_CHANGE_REQUIRED/);
    assert.equal(blocked.write.ok,false);assert.match(blocked.write.message,/PASSWORD_CHANGE_REQUIRED/);
    const changed=await page.evaluate(async revision=>window.desktopAPI.mutateDatabase({action:'desktop-user-change-password',payload:{newPassword:'Changed-fixture-456'},meta:{baseRevision:revision}}),active.revision);
    assert.equal(changed.result.passwordChanged,true);assert.equal(changed.result.mustChangePassword,false);
    const after=await page.evaluate(()=>window.desktopAPI.getSession());assert.equal(after.authenticated,true);assert.equal(after.mustChangePassword,false);
    await page.evaluate(()=>window.desktopAPI.getAppState());
    report.checks.push({case:index===0?'first-forced-v2-login':'restored-forced-v2-session',protocol,blockedRead:true,blockedWrite:true,passwordChanged:true});save();
    await page.evaluate(()=>window.desktopAPI.logout());
  }
  await page.screenshot({path:path.join(root,'forced-v2-completed.png')});
  report.passed=true;
})().catch(error=>{report.error={message:error.message,stack:error.stack};process.exitCode=1;}).finally(async()=>{
  try{if(application)await require('./test-paths').withTimeout(application.close(),10000);}catch(error){report.passed=false;report.closeError=error.message;process.exitCode=1;}
  report.sourceAfter=hashes();report.sourceStable=JSON.stringify(report.sourceBefore)===JSON.stringify(report.sourceAfter);if(!report.sourceStable){report.passed=false;process.exitCode=1;}
  save();console.log(JSON.stringify({root,passed:report.passed,checks:report.checks.length,sourceStable:report.sourceStable,acceptance:false}));
  if(report.passed)console.log('MONEY_AUTH_REAL_MAIN_PASS');else console.error(report.error?.stack||report.closeError||'Frozen source changed.');
});
