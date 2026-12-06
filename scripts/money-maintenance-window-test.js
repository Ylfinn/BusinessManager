const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const r=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(r.status??1);}
const {_electron}=require('../vendor/test-runner/node_modules/playwright');let app,page,f;const errors=[];
(async()=>{
  let source;
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native,completeOnboarding:true,beforeMigration:async store=>{source=await store.captureMoneyMigrationSource();return {};}});
  fs.writeFileSync(f.file,source.sourceDatabaseBytes);
  const tasks=require('../src/store/money-migration-tasks').createMoneyMigrationTasks(path.join(f.root,'money-migration-tasks'));
  let task=await tasks.create(source,{actorId:1,assertContext:()=>{}});
  if(task.totalIssues)task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,assertContext:()=>{},resolutions:Object.fromEntries(task.issues.filter(i=>i.resolutionKey).map(i=>[i.resolutionKey,'NGN']))});
  task=await tasks.prepare(task.taskId,{taskRevision:task.taskRevision,actorId:1,assertContext:()=>{}});
  const project=path.resolve(__dirname,'..'),config=path.join(f.root,'release.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false,apiBaseUrl:''},updates:{enabled:false}}));
  const launch=async maintenance=>{
    const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',
      BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:native?'0':'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config};delete env.ELECTRON_RUN_AS_NODE;
    app=await _electron.launch({executablePath:require('../vendor/test-runner/node_modules/electron'),timeout:30000,cwd:project,args:['--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs'),...(maintenance?['--money-maintenance',task.taskId]:[])],
      env});
    page=await app.firstWindow();page.setDefaultTimeout(20000);page.on('pageerror',error=>errors.push(error.message));await page.waitForLoadState('domcontentloaded');
  };
  const login=async()=>{await page.locator('#login input[name=username]').fill('admin');await page.locator('#login input[name=password]').fill('admin123');await page.getByRole('button',{name:'登录维护',exact:true}).click();await page.locator('#workspace').waitFor({state:'visible'});};
  await launch(true);assert.match(page.url(),/money-maintenance.html/);
  await login();await page.locator('#confirmed').check();
  // This recovery test intentionally stops at the real checkpoint. The
  // separate handoff test exercises the combined production button and its
  // automatic activation/finish, which would otherwise race this interruption.
  await page.evaluate(async()=>{if(!document.getElementById('confirmed').checked)throw Error('Explicit fixture confirmation required');render(await moneyMaintenanceAPI.install());});
  await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('尚未启用'));
  assert.equal(f.readTable('money_migration_control')[0].stage,'health-pending');
  await page.screenshot({path:path.join(f.root,'maintenance-health-pending.png')});await app.close();app=null;
  await launch(true);await login();assert.equal(await page.locator('#confirmed').isChecked(),false,'a restarted checkpoint requires a new explicit confirmation');await page.locator('#confirmed').check();
  await page.evaluate(async()=>{if(!document.getElementById('confirmed').checked)throw Error('Explicit fixture reconfirmation required');render(await moneyMaintenanceAPI.activate());});
  await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('新账本已启用'));
  assert.equal(f.readTable('money_migration_control')[0].stage,'active');assert(await page.locator('#restore').isHidden());
  await page.screenshot({path:path.join(f.root,'maintenance-active.png')});await app.close();app=null;
  await launch(false);await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  assert.equal(await page.evaluate(()=>state.data.settings.amountFormatVersion),2,'normal app starts activated V2 without fixture money capability');
  assert.equal(f.readTable('audit_log').filter(row=>row.action==='金额格式升级启用').length,1);
  assert.deepEqual(errors,[]);console.log('MONEY_MAINTENANCE_WINDOW_PASS',f.root);
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page&&f){console.error(await page.locator('body').innerText().catch(()=>''));await page.screenshot({path:path.join(f.root,'maintenance-window-failed.png')}).catch(()=>{});}}).finally(async()=>{await app?.close();});
