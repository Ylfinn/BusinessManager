// Browser plugin not available. Exercise the real Electron/Main/preload/IPC
// and SmartSelect controls in an isolated fixture with repository Playwright.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
const {closeTestApplication}=require('./test-paths'),{captureSource}=require('./release-source-snapshot');
const encrypted=process.argv.includes('--encrypted'),raw=process.argv.includes('--raw'),mode=raw?'raw-json':encrypted?'encrypted':'json';
let app,page,mainProcess,f,task,ready,failure,completedResult,stage='fixture';const errors=[],checks=[];
const sourceBefore=captureSource(path.resolve(__dirname,'..'));
const check=name=>checks.push({name,passed:true});
async function idle(){await page.waitForFunction(()=>{const host=document.querySelector('.money-migration-review');return host&&!host.hasAttribute('aria-busy');});}
async function chooseRecord(key,value){
  const mirror=page.locator('select[data-money-resolution="'+key+'"]');
  await mirror.waitFor({state:'attached'});
  const trigger=mirror.locator('..').getByRole('combobox');
  const menu=await trigger.getAttribute('aria-controls');assert(menu,'SmartSelect must expose its real menu');
  await trigger.click();await page.locator('#'+menu).getByRole('option',{name:value,exact:true}).click();
  assert.equal(await mirror.inputValue(),value);
}
async function waitForMainExit(){
  const process=mainProcess;
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{process.removeListener('exit',finish);reject(Error('Restore did not exit the real application within 15 seconds.'));},15000);
    const finish=()=>{clearTimeout(timer);resolve();};
    if(process.exitCode!==null||process.signalCode!==null)finish();else process.once('exit',finish);
  });
  assert.equal(process.exitCode,0);assert.equal(process.signalCode,null);check('restore naturally closes the application with exit code zero');
}
(async()=>{
  let oldBackup,goodsId;
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',completeOnboarding:true,beforeMigration:async s=>{
    const category=await s.mutateActionInDatabase('desktop-goods-category-save',{name:'Backup UI',actor:'admin'});
    goodsId=(await s.mutateActionInDatabase('desktop-goods-save',{name:'Original item',categoryId:category.id,originalPrice:12,stock:10,size:'8',color:'NATURE',actor:'admin'})).id;
    await s.mutateActionInDatabase('desktop-sales-rep-save',{name:'Backup UI representative',baseSalary:20,commissionRate:0,actor:'admin'});
    oldBackup=await s.queryBusinessBackupSnapshot();
    const histories=Object.values(oldBackup.snapshot.modules).flatMap(module=>module.tables.sales_rep_salary_history||[]);assert.equal(histories.length,1);
    return {currencyResolutions:{['sales_rep_salary_history:'+histories[0].id]:'USD'}};
  }});
  const oldGoods=JSON.parse(f.readTable('goods').find(r=>r.id===goodsId).payload_json);
  await f.store.mutateActionInDatabase('desktop-goods-save',{...require('../src/shared/money-wire').envelope(oldGoods,'USD'),originalPrice:'12.34',actor:'admin'});
  if(raw)await f.store.mutateFinanceInDatabase('desktop-finance-account-save',{name:'Existing target account',accountType:'cash',currency:'USD',openingBalance:'10.00',openingDate:'2026-01-01',actorId:1,actor:'admin'});
  const password='isolated-backup-pass',file=path.join(f.root,encrypted?'old.bmbackup':'old.json');
  if(encrypted){const salt=crypto.randomBytes(16),iv=crypto.randomBytes(12),key=crypto.scryptSync(password,salt,32),cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
    const metadata={version:1,algorithm:'aes-256-gcm',kdf:'scrypt',salt:salt.toString('base64'),iv:iv.toString('base64')};
    fs.writeFileSync(file,Buffer.concat([Buffer.from('BMBACKUP-AES256-GCM-V1\n'+JSON.stringify(metadata)+'\n'),cipher.update(JSON.stringify(oldBackup)),cipher.final(),cipher.getAuthTag()]));key.fill(0);
  }else {const data=structuredClone(oldBackup.snapshot.data);if(raw)data.settings.commissionSetup={status:'pending'};fs.writeFileSync(file,JSON.stringify(raw?{schemaVersion:6,data}:oldBackup));}
  const originalHash=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const project=path.resolve(__dirname,'..'),config=path.join(f.root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false},updates:{enabled:false}}));
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],cwd:project,
    env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config,MONEY_BACKUP_QUERY_RACE:'1'}});
  mainProcess=app.process();
  page=await app.firstWindow();page.setDefaultTimeout(30000);page.on('pageerror',e=>errors.push(e.message));await page.waitForLoadState('domcontentloaded');
  const login=async()=>{await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});};await login();
  assert.match(page.url(),/renderer\/index\.html$/);assert((await page.title()).trim());assert.match(await page.locator('body').innerText(),/订单|数据管理/);
  assert.equal(await page.locator('vite-error-overlay,nextjs-portal').count(),0);check('real page identity, meaningful rendering and no framework overlay');
  stage='delayed-real-query-and-replacement';
  const modern=await f.store.queryBusinessBackupSnapshot(); // Capture the real app's normalized local credentials.
  const preview=await page.evaluate(async backup=>{const s=await desktopAPI.getAppState();return desktopAPI.previewImport({...backup,baseRevision:s.__revision});},modern);
  assert.equal(preview.canCommit,true,JSON.stringify(preview.report));
  await app.evaluate(()=>{globalThis.pauseMoneyQuery='goodsManage';});
  const staleQuery=page.evaluate(async()=>{try{await nativeDesktopAPI.queryDatabaseList({module:'goodsManage'});return 'allowed';}catch(e){return e.message;}});
  for(let i=0;i<100&&!await app.evaluate(()=>typeof globalThis.resumeMoneyQuery==='function');i++)await page.waitForTimeout(50);
  assert.equal(await app.evaluate(()=>typeof globalThis.resumeMoneyQuery==='function'),true,'The real main/facade query must reach the delayed-response barrier before import.');
  const imported=await page.evaluate(token=>desktopAPI.commitImport({previewToken:token}),preview.previewToken);
  await app.evaluate(()=>globalThis.resumeMoneyQuery());assert.match(await staleQuery,/账本已变化|权限或账本|登录/);
  assert.equal(imported.settings.amountFormatVersion,2);assert.equal(f.readTable('goods')[0].price,1234,'ordinary V2 restore must not round cents');
  check('real main/facade delayed query cannot return old permissions or ledger data after replacement');
  stage='native-dialog-logout';
  await page.reload();await login();
  await app.evaluate(({dialog})=>{dialog.showOpenDialog=()=>new Promise(resolve=>{globalThis.releaseMoneyBackupDialog=resolve;});});
  const obsolete=page.evaluate(async()=>{try{await nativeDesktopAPI.moneyMigrationImport();return 'allowed';}catch(e){return e.message;}});
  for(let i=0;i<100&&!await app.evaluate(()=>typeof globalThis.releaseMoneyBackupDialog==='function');i++)await page.waitForTimeout(50);
  await page.evaluate(()=>nativeDesktopAPI.logout());
  await app.evaluate((_electron,file)=>globalThis.releaseMoneyBackupDialog({canceled:false,filePaths:[file]}),file);
  assert.match(await obsolete,/登录|变化|失效|过期/);await page.reload();await login();
  check('logout invalidates an already opened native backup dialog');
  stage='backup-import-and-task-selection';
  await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},file);
  task=await page.evaluate(payload=>nativeDesktopAPI.moneyMigrationImport(payload),{encrypted,password:encrypted?password:''});
  assert.equal(task.purpose,'backup-restore');
  if(raw)assert.equal(task.requiresFinanceClear,true);
  assert.equal(f.readTable('goods')[0].price,1234,'backup inspection cannot overwrite the target');
  await page.evaluate(()=>setActive('dataManage'));await page.getByRole('button',{name:'准备账本升级',exact:true}).click();await page.getByRole('button',{name:'高级核对',exact:true}).click();
  await idle();
  // The public task row deliberately omits internal IDs. Resolve the unique
  // visible timestamp from the trusted list using the imported task ID.
  const savedTasks=await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList());
  const saved=savedTasks.find(row=>row.taskId===task.taskId);assert(saved&&saved.createdAt);
  const row=page.locator('.money-review-task').filter({has:page.locator('span').filter({hasText:saved.createdAt})});
  assert.equal(await row.count(),1,'the imported task ID must identify exactly one visible saved row');
  await row.getByRole('button',{name:'打开任务',exact:true}).click();await idle();
  check('the saved task is opened through its visible row matched to the stable imported task ID');
  stage='visible-currency-review';
  let inspected=await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),task.taskId);
  const currencyIssues=inspected.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED');
  assert.equal(inspected.summary?.otherIssueCount||0,0,JSON.stringify(inspected.issues));
  if(currencyIssues.length){
    assert.equal(await page.getByRole('button',{name:'生成升级候选库',exact:true}).count(),0,'unconfirmed currency must withhold candidate generation');
    for(const issue of currencyIssues)await chooseRecord(issue.resolutionKey,'USD');
    await page.getByRole('button',{name:/^保存已选币种/}).click();await idle();
    inspected=await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),task.taskId);
    assert.equal(inspected.summary.pendingCurrencyCount,0);assert.equal(inspected.confirmedCount,currencyIssues.length);
    check('real SmartSelect menus and save button confirm the fixture currencies before candidate generation');
  }
  assert.equal(inspected.canConvert,true,JSON.stringify(inspected.issues));
  assert.equal(f.readTable('goods')[0].price,1234);assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),originalHash);
  await page.screenshot({path:path.join(f.root,'old-backup-currencies-confirmed.png')});
  stage='visible-candidate-generation';
  await page.getByRole('button',{name:'生成升级候选库',exact:true}).click();await idle();
  await page.getByRole('button',{name:'确认恢复到当前 V2 账本',exact:true}).waitFor();
  ready=await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),task.taskId);
  assert.equal(ready.taskId,task.taskId);assert.equal(ready.candidateReady,true);assert.equal(ready.runtimeActivationReady,false);
  assert.equal(f.readTable('goods')[0].price,1234,'detached candidate generation cannot overwrite the target');
  check('the actual UI builds a saved candidate for the same task while preserving the active target');
  assert.match(await page.evaluate(async t=>{try{await nativeDesktopAPI.moneyMigrationHandoff({taskId:t.taskId,taskRevision:t.taskRevision});return 'allowed';}catch(e){return e.message;}},ready),/备份候选/);
  assert.match(await page.evaluate(async t=>{try{await nativeDesktopAPI.moneyMigrationRestore({taskId:t.taskId,taskRevision:t.taskRevision});return 'allowed';}catch(e){return e.message;}},ready),/确认/);
  await page.screenshot({path:path.join(f.root,'old-backup-confirmation.png')});
  if(raw){assert.match(await page.evaluate(async t=>{try{await nativeDesktopAPI.moneyMigrationRestore({taskId:t.taskId,taskRevision:t.taskRevision,confirmed:true});return 'allowed';}catch(e){return e.message;}},ready),/单独确认清空/);assert.equal(f.readTable('finance_account').length,1);}
  check('real IPC rejects candidate handoff, unconfirmed restore and omitted raw-backup finance clearing confirmation');
  stage='visible-restore-confirmation';
  const beforeConfirmPrice=f.readTable('goods')[0].price;
  await page.getByRole('button',{name:'确认恢复到当前 V2 账本',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});
  await page.locator('#appDialogTitle').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认下一步' && !document.querySelector('#appDialogOk')?.disabled);
  assert.equal(await page.locator('#appDialogTitle').innerText(),'确认下一步');
  assert.match(await page.locator('#appDialogMessage').innerText(),/先备份当前账本/);assert.equal(f.readTable('goods')[0].price,beforeConfirmPrice);
  await page.locator('#appDialogCancel').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});
  assert.equal(f.readTable('goods')[0].price,beforeConfirmPrice);if(raw)assert.equal(f.readTable('finance_account').length,1);
  check('cancelling the real restore confirmation preserves target goods and finance data');
  const replyPath=path.join(f.root,'actual-restore-ipc-reply.json');
  // Observe the genuine IPC result without changing arguments, permission
  // checks, mutations or replies. The action itself is invoked by the UI.
  await app.evaluate(({app,ipcMain},input)=>{
    app.relaunch=()=>{};
    const channel='db:money-migration-restore',original=ipcMain._invokeHandlers.get(channel),fs=process.getBuiltinModule('fs');
    if(typeof original!=='function')throw Error('Expected the actual production restore IPC handler.');
    ipcMain._invokeHandlers.set(channel,async(event,payload)=>{
      try{const result=await original(event,payload);fs.writeFileSync(input.file,JSON.stringify({payload,result}));return result;}
      catch(error){fs.writeFileSync(input.file,JSON.stringify({payload,error:{code:error.code,message:error.message}}));throw error;}
    });
  },{file:replyPath});
  await page.getByRole('button',{name:'确认恢复到当前 V2 账本',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});await page.locator('#appDialogOk').click();
  if(raw){
    await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认清空资金账');
    assert.match(await page.locator('#appDialogMessage').innerText(),/清空当前资金账户/);assert.equal(f.readTable('finance_account').length,1);
    await page.screenshot({path:path.join(f.root,'old-backup-finance-clear-confirmation.png')});
    await page.locator('#appDialogCancel').click();await page.locator('#appDialogBackdrop').waitFor({state:'hidden'});
    assert.equal(f.readTable('goods')[0].price,1234);assert.equal(f.readTable('finance_account').length,1);assert.equal(fs.existsSync(replyPath),false);
    check('cancelling the separate finance-clear dialog preserves the original financial ledger');
    await page.getByRole('button',{name:'确认恢复到当前 V2 账本',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});await page.locator('#appDialogOk').click();
    await page.waitForFunction(()=>document.querySelector('#appDialogTitle')?.innerText==='确认清空资金账');await page.locator('#appDialogOk').click();
  }
  await waitForMainExit();
  const observed=JSON.parse(fs.readFileSync(replyPath,'utf8')),restored=observed.result;
  assert.equal(observed.error,undefined,JSON.stringify(observed.error));
  assert.equal(observed.payload.taskId,task.taskId);assert.equal(observed.payload.confirmed,true);assert.equal(observed.payload.confirmFinanceClear,ready.requiresFinanceClear);
  assert.equal(restored.restored,true);assert.equal(restored.safetyBackupCreated,true);assert.equal(f.readTable('goods')[0].price,1200);
  assert.equal(f.readTable('app_meta').find(r=>r.key==='amount_format_version').value,'2');
  if(raw)assert.equal(f.readTable('finance_account').length,0);
  assert.equal(f.readTable('audit_log').filter(r=>r.action==='旧备份金额核对恢复').length,1);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),originalHash);assert.deepEqual(errors,[]);
  check('actual UI restore creates a safety backup, restores 12.00 without rescaling, records one audit and preserves the original backup hash');
  completedResult={passed:true,mode,browser:'Browser plugin not available; repository Electron/Playwright',checks,errors,taskId:task.taskId,ready,observedReply:observed,originalHash,originalSourcePreserved:true,evidence:f.root};
})().catch(async error=>{
  failure=error;process.exitCode=1;console.error(error.stack);
  const diagnostic={passed:false,mode,stage,error:{message:error.message,stack:error.stack},checks,errors,taskId:task?.taskId,ready};
  if(page){diagnostic.body=await page.locator('body').innerText().catch(()=>null);diagnostic.taskState=task?await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),task.taskId).catch(error=>({error:error.message})):null;
    if(f)await page.screenshot({path:path.join(f.root,'backup-ui-failed.png')}).catch(()=>{});}
  if(f){fs.writeFileSync(path.join(f.root,'backup-ui-failed.json'),JSON.stringify(diagnostic,null,2));console.error('Evidence:',f.root);}
}).finally(async()=>{
  try{if(app&&mainProcess.exitCode===null&&mainProcess.signalCode===null)await closeTestApplication(app);}catch(error){failure||=error;process.exitCode=1;console.error(error.stack);}
  const sourceAfter=captureSource(path.resolve(__dirname,'..')),sourceStable=sourceBefore.sha256===sourceAfter.sha256;
  if(!sourceStable){failure||=Error('Source changed during backup UI regression.');process.exitCode=1;}
  if(f)fs.writeFileSync(path.join(f.root,'backup-ui-source-stability.json'),JSON.stringify({sourceBefore,sourceAfter,sourceStable},null,2));
  if(completedResult&&!failure&&!process.exitCode){completedResult.normalExit=true;completedResult.sourceStable=sourceStable;fs.writeFileSync(path.join(f.root,'backup-ui-result.json'),JSON.stringify(completedResult,null,2));console.log('MONEY_BACKUP_UI_PASS',mode,f.root);}
}).catch(error=>{console.error(error.stack);process.exitCode=1;});
