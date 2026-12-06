// Browser plugin not available; use the repository's real Electron harness.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');
let app,page,f;const errors=[];
(async()=>{
  let oldBytes;
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',completeOnboarding:true,beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Migration rep',baseSalary:10000,commissionRate:0,actor:'admin'});
    const role=await store.mutateActionInDatabase('desktop-role-save',{name:'Migration clerk',code:'migration-clerk',permissions:['dataManage'],scope:'all',actor:'admin'});
    await store.mutateActionInDatabase('desktop-user-save',{username:'migration-clerk',nickname:'Migration clerk',password:'clerk-pass',roleId:role.id,role:'Migration clerk',status:'启用',actor:'admin'});
    oldBytes=(await store.captureMoneyMigrationSource()).sourceDatabaseBytes;return {};
  }});
  fs.writeFileSync(f.file,oldBytes);
  const project=path.resolve(__dirname,'..'),config=path.join(f.root,'release.json');
  fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const launch=async()=>{
    app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),cwd:project,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],
      env:{...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,
        BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config}});
    page=await app.firstWindow();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    await page.waitForLoadState('domcontentloaded');
  };
  const login=async()=>{await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});};
  await launch();
  const denied=await page.evaluate(async()=>{try{await nativeDesktopAPI.moneyMigrationCreate();return 'allowed';}catch(error){return error.message;}});
  assert.notEqual(denied,'allowed','unauthenticated IPC must be denied');
  await login();await page.evaluate(()=>setActive('dataManage'));
  await page.getByRole('button',{name:'准备账本升级',exact:true}).click();
  await page.getByRole('button',{name:'高级核对',exact:true}).click();
  await page.getByRole('button',{name:'新建升级核对任务',exact:true}).click();
  await page.locator('select[data-money-resolution]').first().waitFor({state:'attached'});
  const count=await page.locator('select[data-money-resolution]').count();assert(count>0);
  for(const select of await page.locator('select[data-money-resolution]').all()){assert.equal(await select.inputValue(),'');await select.selectOption('NGN',{force:true});}
  await page.getByRole('button',{name:/^保存已选币种/}).click();
  await page.getByRole('button',{name:'生成升级候选库',exact:true}).waitFor();
  const tasks=await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList());assert.equal(tasks.length,1);const taskId=tasks[0].taskId;
  await page.screenshot({path:path.join(f.root,'migration-currencies-confirmed.png')});
  await app.close();app=null;await launch();await login();
  await page.evaluate(()=>setActive('dataManage'));await page.getByRole('button',{name:'准备账本升级',exact:true}).click();await page.getByRole('button',{name:'高级核对',exact:true}).click();
  await page.locator('.money-review-task').filter({hasText:'继续核对'}).getByRole('button',{name:'打开任务',exact:true}).click();
  await page.getByRole('button',{name:'生成升级候选库',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.money-migration-review')?.textContent.includes('候选数据库已生成并保存'));
  const task=await page.evaluate(id=>nativeDesktopAPI.moneyMigrationRead({taskId:id}),taskId);
  assert.equal(task.candidateReady,true);assert.equal(task.runtimeActivationReady,false);
  assert.equal(f.readTable('app_meta').find(row=>row.key==='amount_format_version')?.value || '1','1','review never activates the real fixture ledger');
  await page.screenshot({path:path.join(f.root,'migration-candidate-saved.png')});
  await page.evaluate(async()=>{closeModal();await mutateDesktopSalesRepSave({name:'Changed after review',baseSalary:0,commissionRate:0});});
  const stale=await page.evaluate(async task=>{try{await nativeDesktopAPI.moneyMigrationBuild({taskId:task.taskId,taskRevision:task.taskRevision});return 'allowed';}catch(error){return error.message;}},task);
  assert.match(stale,/账本已变化/,'stale candidates must not be reused after new business writes');
  const profile=await app.evaluate(({app})=>app.getPath('userData'));
  const manifestPath=path.join(profile,'money-migration-tasks',taskId,'manifest.json'),manifest=fs.readFileSync(manifestPath,'utf8');
  fs.writeFileSync(manifestPath,JSON.stringify({...JSON.parse(manifest),sourceGeneration:'previous-ledger'}));
  assert.equal((await page.evaluate(()=>nativeDesktopAPI.moneyMigrationList())).length,0,'old-ledger task summaries are not exposed');
  assert.match(await page.evaluate(async id=>{try{await nativeDesktopAPI.moneyMigrationRead({taskId:id});return 'allowed';}catch(error){return error.message;}},taskId),/账本代次/);
  fs.writeFileSync(manifestPath,manifest);
  await page.evaluate(()=>nativeDesktopAPI.logout());
  assert.notEqual(await page.evaluate(async id=>{try{await nativeDesktopAPI.moneyMigrationRead({taskId:id});return 'allowed';}catch(error){return error.message;}},taskId),'allowed');
  await page.evaluate(()=>nativeDesktopAPI.login({username:'migration-clerk',password:'clerk-pass'}));
  assert.notEqual(await page.evaluate(async id=>{try{await nativeDesktopAPI.moneyMigrationRead({taskId:id});return 'allowed';}catch(error){return error.message;}},taskId),'allowed','dataManage alone does not authorize migration');
  assert.deepEqual(errors,[]);console.log('MONEY_MIGRATION_UI_PASS',f.root);
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page&&f){console.error(await page.locator('body').innerText().catch(()=>''));await page.screenshot({path:path.join(f.root,'migration-ui-failed.png')}).catch(()=>{});}})
.finally(async()=>{await app?.close();});
