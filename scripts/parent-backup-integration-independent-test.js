'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const repository=path.resolve(__dirname,'..'),runtimeParent=path.join(os.tmpdir(),'bm-parent');
fs.mkdirSync(runtimeParent,{recursive:true});
const root=fs.mkdtempSync(path.join(runtimeParent,'run-'));
const legacyRestore=process.argv.includes('--v1-restore'),legacyCreate=process.argv.includes('--v1-create');
const persistentReaderLoss=process.argv.includes('--persistent-reader-loss');
const only=process.argv.find(value=>value.startsWith('--only='))?.slice(7).toLowerCase();
const {invokePage,successfulPage,loginPage,assertPageRequiresLogin,withCleanup}=require('./fixtures/independent-parent-integration-client.cjs');
const dataRoot=path.join(root,'data'),out=require('./test-evidence-path').validationPath('parent-integration');
fs.mkdirSync(dataRoot);fs.mkdirSync(out,{recursive:true});
const sourceNames=['src/main.js','src/store.js','src/store/desktop-store.js','src/store/maintenance-worker.js','src/store/worker-pool.js','src/store/worker-adapter.js','src/store/worker-control.js','src/store/rpc-protocol.js','src/store/operation-journal.js','src/store/worker-runtime.js'];
const harnessNames=['scripts/parent-backup-integration-independent-test.js','scripts/fixtures/independent-parent-integration-entry.cjs','scripts/fixtures/independent-import-maintenance-worker.cjs','scripts/fixtures/independent-parent-integration-adapter.cjs','scripts/fixtures/independent-backup-fault-adapter.cjs','scripts/fixtures/independent-parent-integration-client.cjs'];
const hashes=()=>Object.fromEntries(sourceNames.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(repository,file))).digest('hex')]));
const evidence={scope:'Independent cross-review of parent integration through real Electron main IPC',mode:legacyRestore?'v1-restore':legacyCreate?'v1-create':'v2-faults',root,startedAt:new Date().toISOString(),beforeHashes:hashes(),
  harnessHashes:Object.fromEntries(harnessNames.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(repository,file))).digest('hex')])),checks:[],findings:[]};
const resultFile=path.join(out,'ipc-'+evidence.mode+'-'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'.json');let app,page,anchor;
const save=()=>{evidence.afterHashes=hashes();evidence.sourceChanged=sourceNames.filter(name=>evidence.beforeHashes[name]!==evidence.afterHashes[name]);fs.writeFileSync(resultFile,JSON.stringify(evidence,null,2)+'\n');};
const {DatabaseSync}=require('node:sqlite');
function sql(query,...args){const db=new DatabaseSync(path.join(dataRoot,'business-manager.sqlite'),{readOnly:true});try{return db.prepare(query).all(...args).map(row=>({...row}));}finally{db.close();}}
const state=()=>({generation:sql("SELECT value FROM app_meta WHERE key='ledger_generation'")[0].value,orders:sql('SELECT COUNT(*) n FROM sales_order')[0].n,
  cash:sql('SELECT COALESCE(SUM(cash_amount),0) n FROM order_payment')[0].n,imports:sql("SELECT COUNT(*) n FROM audit_log WHERE action IN ('data-import','旧备份金额核对恢复')")[0].n,
  receipts:sql("SELECT COUNT(*) n FROM local_mutation_receipt WHERE method IN ('importBusinessBackupFile','importStateAndAiSnapshot')")[0].n,counters:sql('SELECT counter_key,max_no FROM business_no_counter ORDER BY counter_key')});
const invoke=(name,value)=>invokePage(page,name,value);
const successful=(name,value)=>successfulPage(page,name,value);
const control=value=>app.evaluate((_,value)=>Object.assign(__parentIntegrationReview,value),value);
const status=()=>app.evaluate(()=>({importCalls:__parentIntegrationReview.importCalls,importReturns:__parentIntegrationReview.importReturns,
  lastPreview:__parentIntegrationReview.previews.at(-1),lastOperation:__parentIntegrationReview.operations.filter(Boolean).at(-1),worker:__parentIntegrationReview.store.storeWorkerStatus(),driver:__parentIntegrationReview.driver()}));
async function select(file,extra={}){await control({nextPath:file});return invoke('selectImportPreview',extra);}
const login=(username='admin',password='admin123')=>loginPage(page,username,password);
async function reauthenticate(username='admin',password='admin123'){await successful('logout');await login(username,password);}
async function prepared(file,password){const result=await select(file,{encrypted:true,password});assert(result.ok,JSON.stringify(result));assert(result.value.canCommit);return result.value;}
async function freshWindow() {
  const old=page,pending=app.waitForEvent('window');
  pending.catch(()=>{});
  await app.evaluate(async({BrowserWindow},files)=>{
    const window=new BrowserWindow({show:false,width:1100,height:850,webPreferences:{preload:files.preload,contextIsolation:true,nodeIntegration:false,sandbox:true}});
    await window.loadFile(files.page);
  },{preload:path.join(repository,'src/preload.js'),page:path.join(repository,'src/renderer/index.html')});
  page=await pending;page.setDefaultTimeout(30000);await page.waitForFunction(()=>Boolean(window.desktopAPI));await login();
  if(old&&old!==anchor){await old.evaluate(()=>window.desktopAPI.logout()).catch(()=>{});await old.close();}
}
async function check(name,run){if(only&&!name.toLowerCase().includes(only))return;try{await freshWindow();const details=await run();evidence.checks.push({name,passed:true,details});console.log('PASS',name);}catch(error){evidence.checks.push({name,passed:false,error:{message:error.message,code:error.code,stack:error.stack,...(error.cleanupError?{cleanupError:{message:error.cleanupError.message,code:error.cleanupError.code,stack:error.cleanupError.stack}}:{})}});evidence.findings.push({name,error:error.message});console.error('FAIL',name,error.message);}save();}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFile(file,timeout=10000){const start=Date.now();while(!fs.existsSync(file)){if(Date.now()-start>timeout)throw Error('Timed out waiting for '+file);await pause(30);}return JSON.parse(fs.readFileSync(file,'utf8'));}
function fault(name,value){const file=path.join(root,name+'-fault.json'),marker=path.join(root,name+'-fault-marker.json');if(fs.existsSync(marker))fs.unlinkSync(marker);fs.writeFileSync(file,JSON.stringify(value));return marker;}
function sign(value){const backup=require('../src/store/business-backup');for(const module of Object.values(value.snapshot.modules)){module.counts=Object.fromEntries(Object.entries(module.tables).map(([name,rows])=>[name,rows.length]));module.checksum=backup.checksum(module.tables);}const {checksum,...content}=value.snapshot;value.snapshot.checksum=backup.checksum(content);return value;}
function decrypt(file,password){const bytes=fs.readFileSync(file),magic='BMBACKUP-AES256-GCM-V1\n';assert.equal(bytes.subarray(0,magic.length).toString(),magic);const end=bytes.indexOf(10,magic.length),meta=JSON.parse(bytes.subarray(magic.length,end).toString());const key=crypto.scryptSync(password,Buffer.from(meta.salt,'base64'),32,{N:16384,r:8,p:1,maxmem:64*1024*1024});try{const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(meta.iv,'base64'));decipher.setAuthTag(bytes.subarray(-16));return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(end+1,-16)),decipher.final()]).toString('utf8'));}finally{key.fill(0);}}
async function setOperatorPermissions(setup,permissions) {
  const session=await successfulPage(anchor,'getSession');
  assert.equal(session.authenticated,true,'Prepare the administrator window before starting the revocation phase.');
  assert.equal(session.user.username,'admin');
  const bootstrap=await successfulPage(anchor,'bootstrapDatabase');
  return successfulPage(anchor,'mutateDatabase',{action:'desktop-role-save',payload:{id:setup.roleId,name:'Independent import operator',code:'independent_import_operator',scope:'指定销售代表',
    dataScopeSalesReps:['Allowed Rep'],dataScopeFinanceAccounts:[setup.accounts[0]],permissions},meta:{baseRevision:bootstrap.__revision}});
}
(async()=>{
  let legacyFile;
  if(legacyRestore||legacyCreate) {
    let legacy;
    const originalTmpdir=os.tmpdir;os.tmpdir=()=>runtimeParent;
    try {await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
      const actor={actor:'admin',actorId:1},mutate=(name,value)=>store.mutateActionInDatabase(name,{...value,...actor});
      await mutate('desktop-sales-rep-save',{name:'Legacy IPC rep',baseSalary:120,commissionRate:0});
      await mutate('desktop-customer-save',{name:'Legacy IPC buyer',salesRep:'Legacy IPC rep',returnBalance:0,commissionBalance:0});
      const category=await mutate('desktop-goods-category-save',{name:'Legacy IPC goods'}),goods=await mutate('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:12,stock:100});
      const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Legacy IPC buyer',items:[{goodsId:goods.id,quantity:2}],...actor})).order;
      await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:6,collection:true,...actor});legacy=await store.queryBusinessBackupSnapshot();
      if(legacyCreate)await require('../src/store/backup-native').copyDatabaseConsistent(store.getSqliteStorePath(),path.join(dataRoot,'business-manager.sqlite'));
      return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
    }});}finally{os.tmpdir=originalTmpdir;}
    legacyFile=path.join(root,'legacy-full8.json');fs.writeFileSync(legacyFile,JSON.stringify(legacy));evidence.legacySourceHash=crypto.createHash('sha256').update(fs.readFileSync(legacyFile)).digest('hex');
  }
  const config=path.join(root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false},dataContract:require('../src/shared/update-data-contract').contractForMode('v2')}));
  app=await require('../vendor/test-runner/node_modules/playwright')._electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:repository,
    args:['--disable-gpu',path.join(__dirname,'fixtures/independent-parent-integration-entry.cjs')],env:{...process.env,BUSINESS_MANAGER_PARENT_REVIEW_ROOT:root,BUSINESS_MANAGER_USER_DATA:dataRoot,
      BUSINESS_MANAGER_EXPORT_DIR:path.join(root,'exports'),BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_NEW_LEDGER_V2:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config}});
  page=await app.firstWindow();anchor=page;page.setDefaultTimeout(30000);await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(()=>Boolean(window.desktopAPI));
  const setup=legacyCreate?{}:await app.evaluate(async()=>{
    const store=__parentIntegrationReview.store,actor={actor:'admin',actorId:1,actorUsername:'admin'};
    const call=(method,...args)=>store.withStoreRequestContext({system:true,actorKey:'independent-fixture'},()=>store[method](...args));
    const mutate=(name,value)=>call('mutateActionInDatabase',name,{...value,...actor});
    const state=await call('queryRuntimeState');await mutate('desktop-system-record-save',{entity:'configs',...state.configs.find(row=>row.code==='currency_code'),value:'USD'});
    const draft=await call('mutateCustomerCommissionInDatabase','desktop-commission-preset-apply',{mode:'disabled',...actor});await call('mutateCustomerCommissionInDatabase','desktop-commission-setup-confirm',{versionId:draft.versionId,confirmed:true,...actor});
    await mutate('desktop-sales-rep-save',{name:'Allowed Rep',baseSalary:'0',commissionRate:0});await mutate('desktop-sales-rep-save',{name:'Other Rep',baseSalary:'0',commissionRate:0});
    await mutate('desktop-customer-save',{name:'Allowed Buyer',salesRep:'Allowed Rep'});await mutate('desktop-customer-save',{name:'Other Buyer',salesRep:'Other Rep'});
    const category=await mutate('desktop-goods-category-save',{name:'Independent IPC goods'}),goods=await mutate('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'12.00',stock:100});
    const order=(await call('mutateDesktopOrderCreateInDatabase',{customer:'Allowed Buyer',items:[{goodsId:goods.id,quantity:2}],...actor})).order;
    await call('mutateOrderPaymentInDatabase',{orderNo:order.orderNo,cashAmount:'12.00',collection:true,...actor});
    for(const name of ['Allowed Cash','Other Cash'])await call('mutateFinanceInDatabase','desktop-finance-account-save',{name,accountType:'cash',currency:'USD',openingBalance:'0',openingDate:'2026-01-01',...actor});
    const accounts=(await call('queryDatabaseList',{module:'financeAccounts',pageSize:100})).rows;
    const role=await mutate('desktop-role-save',{name:'Independent import operator',code:'independent_import_operator',scope:'指定销售代表',dataScopeSalesReps:['Allowed Rep'],dataScopeFinanceAccounts:[accounts[0].id],permissions:['dataManage','customerManage','orderManage']});
    await mutate('desktop-user-save',{username:'independent_operator',nickname:'Independent import operator',password:'Independent-operator-123',roleId:role.id,status:'启用'});
    const now=new Date().toISOString(),ai={providers:[{id:'independent-provider',name:'Independent provider',protocol:'openai-chat',baseUrl:'https://fixture.invalid/v1',enabled:true,createdAt:now,updatedAt:now}],
      models:Array.from({length:1005},(_,id)=>({providerId:'independent-provider',modelId:'model-'+id,name:'Model '+id,capabilities:['text'],source:'fixture',healthStatus:'untested',latencyMs:null,lastCheckedAt:''})),routes:[],conversations:[],messages:[],toolExecutions:[],reminders:[],documents:[],generatedFiles:[],health:[]};
    await call('mutateAiStore','snapshot-replace',{snapshot:ai});return {goodsId:goods.id,orderNo:order.orderNo,roleId:role.id,accounts:accounts.map(row=>row.id)};
  });evidence.setup=setup;
  await login();assert.equal((await status()).driver.driver,'better-sqlite3');
  if(legacyCreate||legacyRestore) {
    await check(legacyCreate?'Current V1 ledger creates a file migration task through main IPC':'Full V1 schema-8 import, review, native candidate and actual V2 restore through main IPC',async()=>{
      const before=state();let task;
      if(legacyCreate)task=await successful('moneyMigrationCreate');
      else {await control({nextPath:legacyFile});task=await successful('moneyMigrationImport',{});}
      assert.equal(task.sourceSchemaVersion,17);assert.equal(task.targetSchemaVersion,19);assert.equal(task.purpose,legacyCreate?'migration':'backup-restore');
      const sources=await app.evaluate(()=>__parentIntegrationReview.migrationSources||[]);assert(sources.some(row=>row.operation==='create-file-source'&&row.kind==='business-backup-file'&&!row.hasDatabaseBytes));
      const read=await successful('moneyMigrationRead',{taskId:task.taskId,page:1});assert.equal(read.taskRevision,task.taskRevision);
      const resolutions=Object.fromEntries(task.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(issue=>[issue.resolutionKey,'USD']));
      if(Object.keys(resolutions).length)task=await successful('moneyMigrationSave',{taskId:task.taskId,taskRevision:task.taskRevision,resolutions});
      assert(task.canConvert,JSON.stringify(task.issues));task=await successful('moneyMigrationBuild',{taskId:task.taskId,taskRevision:task.taskRevision});assert(task.candidateReady);
      if(legacyCreate){assert.deepEqual(state(),before);return {before,task,sources,after:state()};}
      await control({holdQuit:true,...(persistentReaderLoss?{armReadFaultAfterImport:'persistent'}:{})});const result=await invoke('moneyMigrationRestore',{taskId:task.taskId,taskRevision:task.taskRevision,confirmed:true}),after=state();
      if(persistentReaderLoss){assert(!result.ok);assert.match(result.message,/RESTORE_COMMITTED_RELOAD_REQUIRED/);await pause(650);assert((await app.evaluate(()=>__parentIntegrationReview.relaunches))>0);}
      else {assert(result.ok,JSON.stringify(result));assert(result.value.restored);assert(result.value.safetyBackupCreated);}
      assert.notEqual(after.generation,before.generation);assert.equal(after.orders,1);assert.equal(after.cash,600);assert.equal(after.receipts,before.receipts+1);
      assert.equal(sql('SELECT order_amount FROM sales_order')[0].order_amount,2400);assert.equal(sql("SELECT COUNT(*) n FROM audit_log WHERE action='旧备份金额核对恢复'")[0].n,1);
      return {before,after,result,sources};
    });evidence.passed=evidence.checks.every(item=>item.passed);return;
  }
  const password='Independent-backup-123',exported=await successful('exportData',{encrypted:true,password}),original=decrypt(exported.path,password);
  assert.equal(original.schemaVersion,10);assert.equal(original.snapshot.ai.models.length,1005);evidence.export={path:exported.path,fileHash:crypto.createHash('sha256').update(fs.readFileSync(exported.path)).digest('hex')};
  await check('V2 encrypted export, dialog selection, compact report and real restore',async()=>{
    const preview=await select(exported.path,{encrypted:true,password});assert(preview.ok,JSON.stringify(preview));assert(preview.value.canCommit);assert.equal(preview.value.report.backupSchemaVersion,10);assert.equal(preview.value.report.after.orders,1);assert.equal(preview.value.preparedFile,undefined);
    const before=state(),result=await invoke('commitImport',{previewToken:preview.value.previewToken}),after=state();assert(result.ok,JSON.stringify(result));assert.notEqual(after.generation,before.generation);assert.equal(after.cash,1200);assert.equal(after.imports,1);assert.equal(after.receipts,before.receipts+1);
    const expired=await assertPageRequiresLogin(page),anchorExpired=await assertPageRequiresLogin(anchor);
    await login();const duplicate=await invoke('commitImport',{previewToken:preview.value.previewToken});assert(!duplicate.ok);assert.match(duplicate.message,/INVALID_IMPORT_PREVIEW/);assert.deepEqual(state(),after);return {before,after,responseOk:result.ok,expired,anchorExpired,duplicate};
  });
  await check('Non-admin retains sales scope and rejects auth, permission, finance-scope and out-of-fragment AI changes',async()=>{
    await reauthenticate('independent_operator','Independent-operator-123');
    const customers=await successful('queryDatabaseList',{module:'customerManage',page:1,pageSize:100});
    assert.deepEqual(customers.rows.map(row=>row.name),['Allowed Buyer']);
    const unchanged=await prepared(exported.path,password),detail=(await status()).lastPreview;
    assert.equal(detail.reportData.fragments.aiModels.complete,false);assert.equal(detail.reportData.aiCounts.models,1005);
    const cases=[];
    for(const [name,change,expected] of [
      ['auth',value=>{const user=value.snapshot.data.users.find(row=>row.username==='independent_operator');user.nickname='Forged identity';const row=value.snapshot.modules.business.tables.app_user.find(row=>row.id===user.id);row.nickname=user.nickname;row.payload_json=JSON.stringify(user);},/FORBIDDEN_IMPORT_AUTH_STATE/],
      ['permission',value=>value.snapshot.modules.business.tables.role_permission.push({role_id:setup.roleId,permission_code:'roleManage'}),/FORBIDDEN_IMPORT_AUTH_STATE/],
      ['finance-scope',value=>{const row=value.snapshot.modules.finance.tables.finance_account_scope.find(row=>row.role_id===setup.roleId);assert(row);row.account_id=setup.accounts.find(id=>id!==row.account_id);},/FORBIDDEN_IMPORT_AUTH_STATE/],
      ['ai-over-fragment-limit',value=>{value.snapshot.ai.models[1004].name='Forged last model';},/FORBIDDEN_IMPORT_AI_CONFIG/]
    ]) {
      const value=structuredClone(original);change(value);sign(value);const file=path.join(root,name+'.json');fs.writeFileSync(file,JSON.stringify(value));
      const result=await select(file);assert(!result.ok,JSON.stringify(result));assert.match(result.message,expected);cases.push({name,result});
    }
    const fresh=await prepared(exported.path,password),before=state();const committed=await invoke('commitImport',{previewToken:fresh.previewToken});assert(committed.ok,JSON.stringify(committed));
    assert.equal(state().receipts,before.receipts+1);const expired=await assertPageRequiresLogin(page);await login('independent_operator','Independent-operator-123');
    const afterCustomers=await successful('queryDatabaseList',{module:'customerManage',page:1,pageSize:100});assert.deepEqual(afterCustomers.rows.map(row=>row.name),['Allowed Buyer']);
    await reauthenticate();return {cases,unchangedCanCommit:unchanged.canCommit,expired,scopeBefore:customers.rows.map(row=>row.name),scopeAfter:afterCustomers.rows.map(row=>row.name)};
  });
  await check('Sealed preview source tampering prevents a business commit',async()=>{
    const preview=await prepared(exported.path,password),info=await status(),before=state();fs.appendFileSync(info.lastPreview.sourceDatabasePath,'independent-tamper');
    const result=await invoke('commitImport',{previewToken:preview.previewToken});assert(!result.ok,JSON.stringify(result));assert.deepEqual(state(),before);assert.match(result.message,/变化|改变|哈希/);return {before,result,after:state()};
  });
  await check('Revoking data-management permission after preview prevents commit',async()=>{
    await loginPage(anchor);
    await reauthenticate('independent_operator','Independent-operator-123');const preview=await prepared(exported.path,password),before=state(),calls=(await status()).importCalls;
    return withCleanup(async()=>{
      await setOperatorPermissions(setup,['customerManage','orderManage']);const result=await invoke('commitImport',{previewToken:preview.previewToken});
      assert(!result.ok,JSON.stringify(result));assert.match(result.message,/FORBIDDEN|权限/);assert.deepEqual(state(),before);assert.equal((await status()).importCalls,calls);return {before,result,after:state()};
    },()=>setOperatorPermissions(setup,['dataManage','customerManage','orderManage']));
  });
  await check('Revocation after the export snapshot copy prevents file publication',async()=>{
    await loginPage(anchor);
    await reauthenticate('independent_operator','Independent-operator-123');const destination=path.join(root,'revoked-export');
    await app.evaluate((_,destination)=>__parentIntegrationReview.setExportDirectory(destination),destination);
    const marker=fault('backup',{method:'queryBusinessBackupFile',mode:'delay-after-consistent-copy'}),before=state();
    const pending=invoke('exportData',{encrypted:true,password});
    return withCleanup(async()=>{
      await waitFile(marker);
      await setOperatorPermissions(setup,['customerManage','orderManage']);const result=await pending;assert(!result.ok,JSON.stringify(result));
      assert.deepEqual(state(),before);assert.equal(fs.existsSync(destination)?fs.readdirSync(destination).length:0,0);return {before,result,after:state()};
    },()=>setOperatorPermissions(setup,['dataManage','customerManage','orderManage']));
  });
  await check('Forced backup ENOSPC aborts before the import transaction',async()=>{
    const preview=await prepared(exported.path,password),before=state(),calls=(await status()).importCalls;
    const marker=fault('backup',{method:'createAutomaticDatabaseBackup',mode:'automatic-low-space'});
    const result=await invoke('commitImport',{previewToken:preview.previewToken});assert(!result.ok,JSON.stringify(result));assert.match(result.message,/空间|ENOSPC/);assert.deepEqual(state(),before);assert.equal((await status()).importCalls,calls);return {result,before,after:state(),faultConsumed:!fs.existsSync(path.join(root,'backup-fault.json'))};
  });
  await check('Logout and same-user relogin during the file dialog invalidate the old selection',async()=>{
    await control({nextPath:exported.path,holdDialog:true,dialogEntered:false});const before=state();
    const pending=invoke('selectImportPreview',{encrypted:true,password});
    return withCleanup(async()=>{
      for(let n=0;n<100&&!await app.evaluate(()=>__parentIntegrationReview.dialogEntered);n++)await pause(20);
      assert(await app.evaluate(()=>__parentIntegrationReview.dialogEntered),'The file dialog must be entered before changing the session.');
      await reauthenticate();await app.evaluate(()=>{__parentIntegrationReview.holdDialog=false;__parentIntegrationReview.releaseDialog();});
      const result=await pending;assert(!result.ok,JSON.stringify(result));assert.deepEqual(state(),before);return {result,before,after:state()};
    },()=>app.evaluate(()=>{__parentIntegrationReview.holdDialog=false;__parentIntegrationReview.releaseDialog?.();}));
  });
  await check('COMMIT followed by real maintenance-worker exit recovers exactly once across generations',async()=>{
    const preview=await prepared(exported.path,password),before=state(),calls=(await status()).importCalls;
    const marker=fault('maintenance',{method:'importBusinessBackupFile',mode:'lose-after-commit'});
    const result=await invoke('commitImport',{previewToken:preview.previewToken}),proof=await waitFile(marker),after=state();
    assert(result.ok,JSON.stringify(result));assert.equal(proof.stage,'real-commit-before-reply');assert.notEqual(after.generation,before.generation);assert.equal(after.receipts,before.receipts+1);assert.equal((await status()).importCalls,calls+1);assert.equal((await status()).worker.state,'running');
    const receipt=await app.evaluate(async(_,operation)=>__parentIntegrationReview.store.withStoreRequestContext({system:true},()=>__parentIntegrationReview.store.queryMaintenanceReceipt(operation)),proof.operation);
    assert.equal(receipt.identity.generation,after.generation);assert.equal(receipt.committed,true);
    const bindings=await app.evaluate(async(_,operation)=>{
      const store=__parentIntegrationReview.store,results=[];
      for(const [key,value] of [['sourceGeneration','unrelated-ledger'],['fingerprint','0'.repeat(64)],['actorKey','desktop:other']]) {
        try {results.push({key,ok:true,value:await store.withStoreRequestContext({system:true},()=>store.queryMaintenanceReceipt({...operation,[key]:value}))});}
        catch(error){results.push({key,ok:false,message:error.message});}
      }return results;
    },proof.operation);
    assert.equal(bindings[0].ok,false);assert.equal(bindings[1].ok,false);assert.equal(bindings[2].value,null);
    await assertPageRequiresLogin(page);await login();const duplicate=await invoke('commitImport',{previewToken:preview.previewToken});assert(!duplicate.ok);assert.match(duplicate.message,/INVALID_IMPORT_PREVIEW/);assert.deepEqual(state(),after);
    return {before,after,proof,receipt,bindings,duplicate};
  });
  await check('Preview cleanup failure preserves a successful restore result',async()=>{
    const preview=await prepared(exported.path,password),before=state();await control({failPreviewCleanup:1});
    const result=await invoke('commitImport',{previewToken:preview.previewToken}),after=state();assert(result.ok,JSON.stringify(result));assert.equal(after.receipts,before.receipts+1);assert.notEqual(after.generation,before.generation);return {before,after,responseOk:result.ok};
  });
  await check('Receipt cleanup failure recovers on worker restart without repeating import',async()=>{
    const preview=await prepared(exported.path,password),before=state();await control({failReceiptCleanup:true});
    const result=await invoke('commitImport',{previewToken:preview.previewToken}),after=state(),calls=(await status()).importCalls;assert(result.ok,JSON.stringify(result));assert.equal(after.receipts,before.receipts+1);
    const journal=path.join(dataRoot,'.database-operations');assert(fs.readdirSync(journal).some(name=>name.endsWith('.json')));await control({failReceiptCleanup:false});
    await app.evaluate(async()=>{const store=__parentIntegrationReview.store;await store.closeStoreWorkers({timeoutMs:15000});await store.startStoreWorkers();});
    assert.deepEqual(state(),after);assert.equal((await status()).importCalls,calls);assert.equal(fs.readdirSync(journal).filter(name=>name.endsWith('.json')).length,0);return {before,after,responseOk:result.ok};
  });
  await check('Logout before the final replacement approval rolls back and resumes workers',async()=>{
    const preview=await prepared(exported.path,password),before=state();const marker=fault('maintenance',{method:'importBusinessBackupFile',mode:'pause-before-replace'});
    const pending=invoke('commitImport',{previewToken:preview.previewToken});await waitFile(marker);await successful('logout');const result=await pending;
    assert(!result.ok,JSON.stringify(result));assert.deepEqual(state(),before);assert.equal((await status()).worker.state,'running');await login();return {before,result,after:state()};
  });
  if(process.argv.includes('--reader-loss')||persistentReaderLoss)await check('A reader crash after durable commit must not report an uncommitted import',async()=>{
    const preview=await prepared(exported.path,password),before=state();await control({armReadFaultAfterImport:persistentReaderLoss?'persistent':true,holdQuit:true});
    const result=await invoke('commitImport',{previewToken:preview.previewToken}),after=state(),marker=await waitFile(path.join(root,'read-fault-marker.json'));
    evidence.postCommitReadFailure={before,after,result,marker};assert.equal(after.receipts,before.receipts+1);
    assert(result.ok||result.outcome==='committed'||/RESTORE_COMMITTED_RELOAD_REQUIRED/.test(result.message),'Durable import was surfaced as failure without committed outcome: '+JSON.stringify(result));
    if(persistentReaderLoss)assert(!result.ok,'The persistent injected reader failure must reach the explicit committed/restart branch.');
    if(!result.ok){assert.match(result.message,/已经恢复并提交/);assert.doesNotMatch(result.message,/本次请求未提交/);await pause(650);assert((await app.evaluate(()=>__parentIntegrationReview.relaunches))>0);}
    return evidence.postCommitReadFailure;
  });
  evidence.passed=evidence.checks.every(item=>item.passed);
})().catch(error=>{evidence.harnessError={message:error.message,stack:error.stack};process.exitCode=1;console.error(error.stack);}).finally(async()=>{
  if(app){await control({holdQuit:false}).catch(()=>{});await app.close().catch(error=>{evidence.closeError=error.message;});}evidence.completedAt=new Date().toISOString();save();if(evidence.checks.some(item=>!item.passed))process.exitCode=1;console.log('PARENT_INTEGRATION_EVIDENCE',resultFile,root);
});
