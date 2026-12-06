'use strict';
// Browser plugin not available. Exercise the real renderer/preload/main and
// upgrade preparation against isolated legacy captures, never a user ledger.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const nativeMode=process.argv.includes('--native'),repo=path.resolve(__dirname,'..');
if(nativeMode&&!process.versions.electron){const child=cp.spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{cwd:repo,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit',timeout:180000});process.exit(child.status??1);}
const {_electron}=require('../vendor/test-runner/node_modules/playwright'),native=require('../src/store/backup-native');
const {closeTestApplication}=require('./test-paths');
const sourceFiles=['src/renderer/money-migration-review.js','src/renderer/money-migration-review.css','src/money-maintenance-renderer.js','src/money-maintenance.html'];
const sourceHashes=Object.fromEntries(sourceFiles.map(file=>[file,native.hashFile(path.join(repo,file))]));
let fixture,app,page,failure,closeError,sourceHash,logicalBaseline,archive,archiveHash;const captures={},checks=[],pageErrors=[],consoleErrors=[],screenshots=[],sourceChecks=[],taskSourceHashes=new Map();
const check=name=>checks.push({name,passed:true});
function logicalSource(){
  const db=native.openNativeDatabase(fixture.file,{readonly:true});try{db.run('BEGIN');
    const definitions=native.sqlRows(db,"SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"),tables=native.sqlRows(db,"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
    const checksum=require('../src/store/business-backup').checksum;
    return {definitions:checksum(definitions),tables:Object.fromEntries(tables.map(({name})=>{
      const keys=native.sqlRows(db,'PRAGMA table_info('+native.quoted(name)+')').filter(row=>row.pk).sort((a,b)=>a.pk-b.pk).map(row=>native.quoted(row.name));
      return [name,checksum(native.sqlRows(db,'SELECT * FROM '+native.quoted(name)+' ORDER BY '+(keys.length?keys.join(','):native.tableOrder(db,name))))];
    })),meta:Object.fromEntries(native.sqlRows(db,'SELECT key,value FROM app_meta ORDER BY key').map(row=>[row.key,row.value]))};
  }finally{try{db.run('ROLLBACK');}catch{}db.close();}
}
async function launch(capture){
  fs.writeFileSync(fixture.file,capture.sourceDatabaseBytes);
  archive=path.join(fixture.root,'sealed-ui-source-'+(sourceChecks.length+1)+'.sqlite');fs.writeFileSync(archive,capture.sourceDatabaseBytes);archiveHash=native.hashFile(archive);
  const release=path.join(fixture.root,'simplified-ui-release.json');fs.writeFileSync(release,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:repo,FRONTEND_AUDIT_RUN_ROOT:fixture.root,BUSINESS_MANAGER_USER_DATA:fixture.root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:nativeMode?'0':'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:release};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:repo,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],env});
  app.process()?.stderr?.on('data',chunk=>fs.appendFileSync(path.join(fixture.root,'simplified-ui-main-stderr.log'),chunk));
  page=await app.firstWindow();page.setDefaultTimeout(25000);page.on('pageerror',error=>pageErrors.push(error.message));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});await page.waitForLoadState('domcontentloaded');
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>window.isVisible()).setContentSize(1280,900));
  assert.match(page.url(),/renderer\/index\.html$/);assert((await page.title()).length>0);assert((await page.locator('body').innerText()).includes('订单'));assert.equal(await page.locator('vite-error-overlay,nextjs-portal').count(),0);
  await page.evaluate(()=>setActive('dataManage'));await page.getByRole('button',{name:'准备账本升级',exact:true}).click();await idle();
  sourceHash=native.hashFile(fixture.file);logicalBaseline=logicalSource();
  fs.writeFileSync(path.join(fixture.root,'before-preparation-'+(sourceChecks.length+1)+'.json'),JSON.stringify(logicalBaseline));
}
async function close(){if(app)await closeTestApplication(app);app=null;page=null;}
async function idle(){await page.waitForFunction(()=>{const host=document.querySelector('.money-migration-review');return host&&!host.hasAttribute('aria-busy');});}
async function view(){const list=await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList());return page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),list[0].taskId);}
async function choose(control,value){const id=await control.getAttribute('aria-controls');await control.click();await page.locator('#'+id).getByRole('option',{name:value,exact:true}).click();}
function originalUnchanged(task){
  const currentHash=native.hashFile(fixture.file),current=logicalSource();
  fs.writeFileSync(path.join(fixture.root,'after-preparation-'+(sourceChecks.length+1)+'.json'),JSON.stringify(current));
  assert.deepEqual(current,logicalBaseline,'Preparation must preserve every active SQL table and schema definition');
  assert.equal(native.hashFile(archive),archiveHash,'The sealed legacy source must retain its exact bytes');
  // The live native main file can absorb already-committed WAL pages while
  // backing up. Exact SQL fingerprints and immutable-source bytes prove that
  // this physical checkpoint does not change authoritative business records.
  if(!nativeMode)assert.equal(currentHash,sourceHash);
  assert.equal(fixture.readTable('app_meta').find(row=>row.key==='amount_format_version')?.value||'1','1');
  const taskRoot=path.join(fixture.root,'money-migration-tasks',task.taskId),record=JSON.parse(fs.readFileSync(path.join(taskRoot,'manifest.json'),'utf8'));
  const taskFiles={physical:native.hashFile(path.join(taskRoot,'source.sqlite')),json:native.hashFile(path.join(taskRoot,'source.json'))};assert.equal(taskFiles.physical,record.sourceDatabaseHash);
  if(record.storageMode==='files'){assert.equal(taskFiles.json,record.sourceBackup.fileSha256);assert.equal(native.hashFile(path.join(taskRoot,'source.index.sqlite')),record.sourceIndexHash);}
  else assert.equal(require('../src/store/business-backup').checksum(JSON.parse(fs.readFileSync(path.join(taskRoot,'source.json'),'utf8'))),record.sourceFingerprint);
  if(taskSourceHashes.has(task.taskId))assert.deepEqual(taskFiles,taskSourceHashes.get(task.taskId));else taskSourceHashes.set(task.taskId,taskFiles);
  sourceChecks.push({liveMainBytesUnchanged:currentHash===sourceHash,logicalSourceUnchanged:true,sealedSourceUnchanged:true,taskSourceFilesUnchanged:true,amountFormatVersion:1});
}
async function screenshot(name,width=1280,height=900){
  await app.evaluate(({BrowserWindow},size)=>{const window=BrowserWindow.getAllWindows().find(window=>window.isVisible());window.setMinimumSize(600,420);window.setContentSize(size.width,size.height);},{width,height});
  await page.waitForFunction(width=>innerWidth===width,width);
  const bad=await page.evaluate(()=>{const modal=document.querySelector('.money-migration-modal'),box=modal.getBoundingClientRect();return [...modal.querySelectorAll('button,.smart-select')].filter(node=>{const r=node.getBoundingClientRect();return r.width>1&&(r.left<box.left-1||r.right>box.right+1);}).map(node=>node.textContent);});assert.deepEqual(bad,[]);
  const file=path.join(fixture.root,name+'.png');await page.screenshot({path:file});screenshots.push(file);
}
(async()=>{
  fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:nativeMode,completeOnboarding:true,beforeMigration:async store=>{
    captures.clean=await store.captureMoneyMigrationSource();
    const actor={actor:'admin'},action=(name,payload)=>store.mutateActionInDatabase(name,{...actor,...payload});
    await action('desktop-sales-rep-save',{name:'Simplified upgrade representative',baseSalary:120,commissionRate:0});captures.currency=await store.captureMoneyMigrationSource();
    const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Simplified upgrade rule',currencyCode:'USD',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
    await action('desktop-customer-save',{name:'Simplified upgrade buyer',salesRep:'Simplified upgrade representative'});
    const category=await action('desktop-goods-category-save',{name:'Simplified upgrade goods'}),goods=await action('desktop-goods-save',{categoryId:category.id,size:'20',color:'NATURE',originalPrice:120,stock:10,customerCommissionRate:0.1});
    const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Simplified upgrade buyer',salesRep:'Simplified upgrade representative',items:[{goodsId:goods.id,quantity:1}]})).order;
    await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,parts:{cashAmount:120},collection:true,method:'现金'});captures.ledger=await store.captureMoneyMigrationSource();
    return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  await launch(captures.clean);assert.match(await page.locator('.money-migration-review').innerText(),/新版程序兼容原账本/);
  assert.equal(await page.getByRole('button',{name:'新建升级核对任务',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'生成升级候选库',exact:true}).count(),0);await screenshot('simple-start');
  await page.evaluate(()=>{const button=[...document.querySelectorAll('.money-migration-review button')].find(button=>button.textContent==='检查并准备账本升级');button.click();button.click();});
  await page.getByText('新版账本已准备好',{exact:true}).waitFor();await idle();let task=await view();
  assert.equal(task.candidateReady,true);assert.equal(task.summary.pendingCurrencyCount,0);assert.equal(task.summary.otherIssueCount,0);assert.equal((await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList())).length,1);
  assert.equal(task.compatibilityPreparation.policyVersion,1);assert.equal(await page.locator('.money-review-reconcile').count(),0);assert.equal(await page.getByRole('button',{name:'生成升级候选库',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'继续升级',exact:true}).count(),1);
  assert.equal(await page.locator('.money-review-requirements').count(),0,'Explicitly confirmed rules need no post-upgrade setting prompt');
  const record=JSON.parse(fs.readFileSync(path.join(fixture.root,'money-migration-tasks',task.taskId,'manifest.json'),'utf8'));assert(!record.reconciliationConfirmation?.confirmed);originalUnchanged(task);await screenshot('simple-ready');await screenshot('simple-ready-narrow',680,820);
  await page.getByRole('button',{name:'高级核对',exact:true}).click();await page.getByRole('button',{name:'返回简易升级',exact:true}).click();await idle();task=await view();originalUnchanged(task);
  check('one preparation builds verified candidate, avoids duplicate tasks and leaves the active legacy book and immutable task sources unchanged');
  await close();await launch(captures.currency);await page.getByRole('button',{name:'检查并准备账本升级',exact:true}).click();await idle();task=await view();
  assert.equal(task.candidateReady,false);assert.equal(task.summary.pendingCurrencyCount,1);assert.equal(await page.locator('select[data-money-resolution]').count(),0);
  const currency=page.getByRole('combobox',{name:'这组历史记录的币种',exact:true});assert.equal(await currency.locator('..').locator('select').inputValue(),'');await screenshot('simple-currency-confirmation');
  await choose(currency,'USD');await page.getByRole('button',{name:'确认这组币种并继续',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});await page.waitForFunction(()=>document.getElementById('appDialogTitle')?.innerText==='确认批量历史币种'&&document.getElementById('appDialogMessage')?.innerText.includes('1 项'));assert.match(await page.locator('#appDialogMessage').innerText(),/1 项/);
  await page.locator('#appDialogOk').click();await page.getByText('新版账本已准备好',{exact:true}).waitFor();await idle();task=await view();assert.equal(task.candidateReady,true);assert.equal(task.summary.pendingCurrencyCount,0);originalUnchanged(task);check('unknown historical currency is explicitly grouped and one confirmation continues preparation');
  await close();
  fs.writeFileSync(fixture.file,captures.ledger.sourceDatabaseBytes);const ledgerDb=native.openNativeDatabase(fixture.file);try{const ledger=native.sqlRows(ledgerDb,"SELECT * FROM customer_commission_ledger WHERE source_type='order_payment'")[0];assert.equal(ledger.earned_amount,12);assert.equal(ledger.deferred_amount,12);ledgerDb.run('UPDATE customer_commission_ledger SET earned_amount=13,deferred_amount=13 WHERE id=$id',{$id:ledger.id});}finally{ledgerDb.close();}
  const conflicted={sourceDatabaseBytes:fs.readFileSync(fixture.file)};await launch(conflicted);await page.getByRole('button',{name:'检查并准备账本升级',exact:true}).click();await idle();task=await view();
  assert.equal(task.candidateReady,false);assert.equal(task.canConvert,false);const hard=task.issues.filter(issue=>issue.code==='MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED');assert.equal(hard.length,2);
  const grouped=page.locator('.money-review-rows .money-review-row.conflict');assert.equal(await grouped.count(),1);const text=await grouped.innerText();assert.match(text,/已计佣金/);assert.match(text,/递延佣金/);assert(!text.includes('commission_earned')&&!text.includes('commission_deferred'));
  assert.deepEqual(await grouped.locator('dd').allTextContents(),['13','12','13','12']);assert.equal(await page.getByRole('button',{name:'继续升级',exact:true}).count(),0);originalUnchanged(task);await screenshot('simple-ledger-blocked');check('real ledger conflict stays blocked and two channels display as one payment record');
  await close();fs.writeFileSync(fixture.file,captures.ledger.sourceDatabaseBytes);
  const implicit=native.openNativeDatabase(fixture.file);try{const settings=JSON.parse(native.scalar(implicit,"SELECT value FROM app_meta WHERE key='settings_json'"));delete settings.commissionSetup;delete settings.commissionSetupsByCurrency;
    implicit.run("UPDATE app_meta SET value=$value WHERE key='settings_json'",{$value:JSON.stringify(settings)});implicit.run("INSERT INTO app_meta(key,value) VALUES('app_state_snapshot_dirty','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  }finally{implicit.close();}
  await launch({sourceDatabaseBytes:fs.readFileSync(fixture.file)});await page.getByRole('button',{name:'检查并准备账本升级',exact:true}).click();await idle();task=await view();
  if(task.summary.pendingCurrencyCount){await choose(page.getByRole('combobox',{name:'这组历史记录的币种',exact:true}),'USD');await page.getByRole('button',{name:'确认这组币种并继续',exact:true}).click();await page.locator('#appDialogBackdrop').waitFor({state:'visible'});await page.locator('#appDialogOk').click();}
  await page.getByText('新版账本已准备好',{exact:true}).waitFor();await idle();task=await view();
  assert.equal(task.candidateReady,true);assert.equal(task.summary.otherIssueCount,0);assert.equal(task.postUpgradeRequirements.length,1);assert.equal(task.postUpgradeRequirements[0].code,'COMMISSION_SETUP_CONFIRMATION_REQUIRED');
  assert.match(await page.locator('.money-review-requirements').innerText(),/按当前币种明确确认佣金设置/);assert.equal(await page.getByRole('button',{name:'继续升级',exact:true}).isEnabled(),true);
  assert.equal(await page.getByRole('button',{name:'核对佣金设置',exact:true}).count(),1);originalUnchanged(task);await screenshot('simple-commission-setting-required');
  await page.getByRole('button',{name:'核对佣金设置',exact:true}).click();await page.waitForFunction(()=>!state.modal&&state.activeModuleId==='commissionRuleManage');assert.equal(await page.locator('.history-repair-workspace').count(),0,'A custom existing rule must open current settings rather than an empty legacy repair list');originalUnchanged(task);
  check('implicit old rules show an explicit first-business setting requirement and a valid settings route without becoming a fake amount blocker');
  assert.deepEqual(pageErrors,[]);assert.deepEqual(consoleErrors,[]);check('page identity, layout, meaningful content and console health');
})().catch(async error=>{failure=error.stack;process.exitCode=1;if(page&&fixture)await page.screenshot({path:path.join(fixture.root,'simple-upgrade-failed.png')}).catch(()=>{});})
.finally(async()=>{
  try{await close();}catch(error){closeError=error.stack;process.exitCode=1;}
  const sourceStable=sourceFiles.every(file=>native.hashFile(path.join(repo,file))===sourceHashes[file]);if(!sourceStable)process.exitCode=1;
  const result={name:'money-upgrade-simplified-ui',engine:nativeMode?'native':'builtin',passed:!failure&&!closeError&&sourceStable,root:fixture?.root,checks,pageErrors,consoleErrors,screenshots,sourceChecks,sourceHashes,sourceStable,failure,closeError};
  if(fixture)fs.writeFileSync(path.join(fixture.root,'simplified-upgrade-ui-result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
});
