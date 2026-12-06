const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');let app;
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',completeOnboarding:true}),s=f.store,project=path.resolve(__dirname,'..');
  for(const name of ['Restricted A','Allowed B'])await s.mutateFinanceInDatabase('desktop-finance-account-save',{name,accountType:'cash',currency:'USD',openingBalance:'100',openingDate:'2026-01-01',actorId:1});
  const accounts=f.readTable('finance_account');
  const role=await s.mutateActionInDatabase('desktop-role-save',{name:'Finance viewer',code:'finance-viewer',scope:'all',permissions:['financeView'],dataScopeFinanceAccounts:[accounts[0].id],actor:'admin',actorId:1});
  await s.mutateActionInDatabase('desktop-user-save',{username:'viewer',nickname:'Viewer',password:'test-password',roleId:role.id,role:'Finance viewer',status:'启用',actor:'admin',actorId:1});
  const config=path.join(f.root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false},updates:{enabled:false}}));
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],cwd:project,
    env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config,MONEY_BACKUP_QUERY_RACE:'1'}});
  const login=async(p,user,password)=>{p.setDefaultTimeout(20000);await p.waitForLoadState('domcontentloaded');await p.locator('#loginUsername').fill(user);await p.locator('#loginPassword').fill(password);await p.locator('#loginForm button[type=submit]').click();await p.locator('#loginOverlay').waitFor({state:'detached'});};
  const viewer=await app.firstWindow();await login(viewer,'viewer','test-password');
  const opened=app.waitForEvent('window');await app.evaluate(async({BrowserWindow},base)=>{const w=new BrowserWindow({show:false,webPreferences:{preload:base+'/src/preload.js',contextIsolation:true,nodeIntegration:false,sandbox:true}});await w.loadFile(base+'/src/renderer/index.html');},project);
  const admin=await opened;await login(admin,'admin','admin123');
  await app.evaluate(()=>{globalThis.pauseMoneyQuery='financeAccounts';});
  const stale=viewer.evaluate(async()=>{try{return {allowed:true,result:await nativeDesktopAPI.queryDatabaseList({module:'financeAccounts'})};}catch(e){return {allowed:false,error:e.message};}});
  for(let i=0;i<100&&!await app.evaluate(()=>typeof globalThis.resumeMoneyQuery==='function');i++)await viewer.waitForTimeout(50);
  await admin.evaluate(async({role,id})=>{const state=await desktopAPI.getAppState();return desktopAPI.mutateDatabase({action:'desktop-role-save',payload:{id:role.id,name:'Finance viewer',code:'finance-viewer',scope:'all',permissions:['financeView'],dataScopeFinanceAccounts:[id]},meta:{baseRevision:state.__revision,moneyProtocolVersion:2}});},{role,id:accounts[1].id});
  await app.evaluate(()=>globalThis.resumeMoneyQuery());const old=await stale;assert.equal(old.allowed,false);assert.match(old.error,/权限或账本/);
  const current=await viewer.evaluate(()=>nativeDesktopAPI.queryDatabaseList({module:'financeAccounts'}));assert.deepEqual(current.rows.map(row=>row.id),[accounts[1].id]);
  console.log('DATABASE_READ_SCOPE_PASS',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await app?.close().catch(()=>{});});
