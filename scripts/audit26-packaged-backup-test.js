'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {_electron}=require('../vendor/test-runner/node_modules/playwright'),helper=require('./update-nsis-e2e-test');let app;
(async()=>{
  const root=path.resolve(process.argv[2]||''),relative=path.relative(os.tmpdir(),root);
  assert(!path.isAbsolute(relative)&&!relative.startsWith('..')&&relative.startsWith('business-manager-money-install-'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'result.json'),'utf8')).passed,true);
  const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data'),version=JSON.parse(fs.readFileSync(path.join(install,'current.json'),'utf8')).version;
  const read=()=>{const db=new(require('node:sqlite').DatabaseSync)(path.join(data,'business-manager.sqlite'),{readOnly:true});try{return {
    generation:db.prepare("SELECT value FROM app_meta WHERE key='ledger_generation'").get().value,
    format:db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get().value,
    tables:Object.fromEntries(['sales_order','order_payment','customer_receipt','customer_fund_source','customer_fund_order_application','customer_fund_movement','finance_transaction','business_no_counter',
      'return_order','return_order_item','customer_return_account_state','customer_return_account','historical_repair','commission_return_state','commission_allocation_correction'].map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
    foreignKeys:db.prepare('PRAGMA foreign_key_check').all()};}finally{db.close();}};
  const stop=()=>require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{windowsHide:true,encoding:'utf8'});
  const lease=helper.lockInstallerTests();
  try{
    assert.equal(stop().status,0);const before=read(),output=path.join(root,'backup-exports');fs.mkdirSync(output,{recursive:true});
    const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_ROOT:install,BUSINESS_MANAGER_EXPORT_DIR:output,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.BUSINESS_MANAGER_RELEASE_CONFIG;
    app=await _electron.launch({executablePath:path.join(install,'versions',version,'BusinessManager.exe'),args:['--disable-gpu'],env});
    const page=await app.firstWindow();page.setDefaultTimeout(30000);await page.waitForLoadState('domcontentloaded');
    await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
    const cloud=await page.evaluate(()=>nativeDesktopAPI.getCloudBootstrap());assert(cloud.required&&cloud.active);
    // The configured export directory is isolated; authorization, preview and
    // transaction code are the installed production paths.
    const exported=await page.evaluate(()=>nativeDesktopAPI.exportData({})),target=path.resolve(exported.filePath||exported.path||exported);assert.equal(path.dirname(target),output);
    const backup=JSON.parse(fs.readFileSync(target,'utf8'));assert.equal(backup.schemaVersion,9);
    const preview=await page.evaluate(async backup=>{const state=await nativeDesktopAPI.getAppState();return nativeDesktopAPI.previewImport({...backup,baseRevision:state.__revision});},backup);assert.equal(preview.canCommit,true);
    await page.evaluate(previewToken=>nativeDesktopAPI.commitImport({previewToken}),preview.previewToken);
    await app.close();app=null;const after=read();assert.equal(after.format,'2');assert.deepEqual(after.foreignKeys,[]);
    const businessRows=tables=>({...tables,business_no_counter:tables.business_no_counter.map(({updated_at,...row})=>row)});
    // The counter UPSERT records its restore time. All counter identities,
    // high-water values and payloads, and every financial field stay exact.
    assert.deepEqual(businessRows(after.tables),businessRows(before.tables),'complete V2 backup round trip must preserve original money, sources, applications, historical return repairs and occupied numbers');
    fs.writeFileSync(path.join(root,'packaged-backup-result-f2.json'),JSON.stringify({passed:true,version,schemaVersion:9,format:2,generationBefore:before.generation,generationAfter:after.generation,verifiedTables:Object.keys(before.tables),backupSha256:helper.hash(target),fixtureBypass:false,moneyBypass:false},null,2));
    console.log('AUDIT26_PACKAGED_BACKUP_PASS '+root);
  }finally{await app?.close().catch(()=>{});app=null;stop();lease.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
