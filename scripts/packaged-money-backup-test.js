const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {_electron}=require('../vendor/test-runner/node_modules/playwright');let app;
(async()=>{
  const root=path.resolve(process.env.MONEY_PACKAGED_ROOT||'.'),relative=path.relative(os.tmpdir(),root);
  assert(!path.isAbsolute(relative)&&!relative.startsWith('..')&&/^business-manager-money-install-/.test(relative));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'result.json'),'utf8')).passed,true);
  const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data'),exe=path.join(install,'versions/0.1.26/BusinessManager.exe');
  const stopped=require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'../launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{encoding:'utf8',windowsHide:true});assert.equal(stopped.status,0,stopped.stderr);
  const old=path.join(data,'archived-business-backup.json');assert(fs.existsSync(old));
  const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_ROOT:install,BUSINESS_MANAGER_RELEASE_CONFIG:path.join(root,'local-services.json'),BUSINESS_MANAGER_EXPORT_DIR:path.join(root,'exports'),BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'};delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({executablePath:exe,args:['--disable-gpu'],env});const page=await app.firstWindow();page.setDefaultTimeout(30000);await page.waitForLoadState('domcontentloaded');
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  const exported=await page.evaluate(()=>nativeDesktopAPI.exportData({}));const file=exported.filePath||exported.path||exported;
  assert(path.resolve(file).startsWith(path.join(root,'exports')+path.sep));const backup=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(backup.schemaVersion,9);
  const preview=await page.evaluate(async backup=>{const state=await nativeDesktopAPI.getAppState();return nativeDesktopAPI.previewImport({...backup,baseRevision:state.__revision});},backup);assert.equal(preview.canCommit,true);
  await page.evaluate(token=>desktopAPI.commitImport({previewToken:token}),preview.previewToken);
  await page.reload();await page.waitForLoadState('domcontentloaded');
  if(!(await page.evaluate(()=>nativeDesktopAPI.getSession())).authenticated){await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});}
  await app.evaluate(({dialog},old)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[old]});},old);
  let task=await page.evaluate(()=>nativeDesktopAPI.moneyMigrationImport({}));
  if(!task.canConvert)task=await page.evaluate(t=>nativeDesktopAPI.moneyMigrationSave({taskId:t.taskId,taskRevision:t.taskRevision,resolutions:Object.fromEntries(t.issues.filter(i=>i.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(i=>[i.resolutionKey,'NGN']))}),task);
  assert.equal(task.canConvert,true,JSON.stringify(task.issues));task=await page.evaluate(t=>nativeDesktopAPI.moneyMigrationBuild({taskId:t.taskId,taskRevision:t.taskRevision}),task);
  await app.evaluate(({app})=>{app.relaunch=()=>{};});
  const result=await page.evaluate(t=>nativeDesktopAPI.moneyMigrationRestore({taskId:t.taskId,taskRevision:t.taskRevision,confirmed:true}),task);assert.equal(result.restored,true);
  const db=new (require('node:sqlite').DatabaseSync)(path.join(data,'business-manager.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get().value,'2');assert.equal(db.prepare('SELECT order_amount FROM sales_order').get().order_amount,200000);assert.equal(db.prepare('SELECT cash_amount FROM order_payment').get().cash_amount,100000);}finally{db.close();}
  fs.writeFileSync(path.join(root,'packaged-backup-result.json'),JSON.stringify({passed:true,version:'0.1.26',v2BackupRoundTrip:true,oldBackupRestore:true,amountFormatVersion:2},null,2));
  console.log('PACKAGED_MONEY_BACKUP_PASS',root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await app?.close().catch(()=>{});});
