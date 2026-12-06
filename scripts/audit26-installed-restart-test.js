'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),{spawn,spawnSync}=require('node:child_process');
const helper=require('./update-nsis-e2e-test'),root=path.resolve(process.argv[2]||''),relative=path.relative(os.tmpdir(),root);
assert(relative.startsWith('business-manager-money-install-')&&!relative.startsWith('..')&&!path.isAbsolute(relative));
const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data'),file=path.join(data,'business-manager.sqlite');
function snapshot(){const db=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});try{
  assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get().value,'2');
  assert.equal(db.prepare('SELECT stage FROM money_migration_control WHERE singleton=1').get().stage,'active');
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  return Object.fromEntries(['sales_order','order_payment','customer_fund_source','customer_fund_operation','customer_fund_reservation','customer_fund_movement','finance_transaction','business_no_counter',
    'return_order','return_order_item','customer_return_account_state','customer_return_account','historical_repair','commission_return_state','commission_allocation_correction'].map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}finally{db.close();}}
const stop=()=>{const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{windowsHide:true,encoding:'utf8'});assert.equal(r.status,0,r.stderr||r.stdout);};
(async()=>{
  const lease=helper.lockInstallerTests();
  try{
    stop();const before=snapshot(),pointer=JSON.parse(fs.readFileSync(path.join(install,'current.json'),'utf8'));
    const log=path.join(data,'logs','launcher.log'),offset=fs.statSync(log).size;
    const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_ROOT:install,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_DISABLE_GPU:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.BUSINESS_MANAGER_RELEASE_CONFIG;
    const child=spawn(path.join(install,'launcher','BusinessManagerLauncher.exe'),[],{cwd:install,env,windowsHide:true,stdio:'ignore'});
    const ready=await helper.waitFor(()=>fs.readFileSync(log).subarray(offset).toString('utf8').split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)).find(event=>event.event==='startup-ready'),60000);
    assert.equal(ready.version,pointer.version);assert.equal(ready.observedMs,0,'committed startup does not repeat an upgrade observation period');
    // Hard-stop the real installed processes after new financial transactions.
    stop();assert.deepEqual(snapshot(),before,'post-activation restart/crash must preserve all new financial records and numbers');
    const afterPointer=JSON.parse(fs.readFileSync(path.join(install,'current.json'),'utf8'));
    // Startup may republish the pointer from the committed local journal.
    // Its publication timestamp can change; its selected installation cannot.
    for(const key of ['layoutVersion','version','slot'])assert.equal(afterPointer[key],pointer[key]);
    fs.writeFileSync(path.join(root,'post-commit-restart.json'),JSON.stringify({passed:true,version:pointer.version,ready,pointerBefore:pointer,pointerAfter:afterPointer,unchangedTables:Object.keys(before),newReceiptPreserved:true,fixtureBypass:false,moneyBypass:false},null,2));
    console.log('AUDIT26_INSTALLED_RESTART_PASS '+root);
  }finally{stop();lease.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
