'use strict';
// A new installation of the same frozen target used by the upgrade test.
// Only the dedicated NSIS test GUID, Temp paths and isolated signing key apply.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process');
const helper=require('./update-nsis-e2e-test');
(async()=>{
  const build=JSON.parse(fs.readFileSync(process.env.BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT,'utf8'));
  const target=build.results.find(row=>row.mode==='v2');assert(target&&fs.existsSync(target.file));
  const contractFile=target.file+'.data-contract.json';
  const contract=require('../src/shared/update-data-contract').normalizeDataContract(JSON.parse(fs.readFileSync(contractFile,'utf8')).dataContract);
  assert.equal(contract.mode,'v2');
  const lease=helper.lockInstallerTests(),task=helper.dashboardTaskSnapshot();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-install-fresh-')),install=path.join(root,'公司 新安装'),data=path.join(root,'data');
  try{
    helper.clearRegistry();
    const refused=spawn(target.file,['/S'],{windowsHide:true,stdio:'ignore',env:{...process.env,BUSINESS_MANAGER_NSIS_TEST_MODE:'',BUSINESS_MANAGER_USER_DATA:'',BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:''}});
    assert.equal(await helper.waitForProcessExit(refused,30000),22,'isolated installer must reject ordinary installation before resolving any production path');
    fs.mkdirSync(data,{recursive:true});const authEnv={...process.env};delete authEnv.ELECTRON_RUN_AS_NODE;
    const auth=spawnSync(require('../vendor/test-runner/node_modules/electron'),[path.join(__dirname,'fixtures/audit26-install-auth.cjs'),data,build.keysFile],{env:authEnv,windowsHide:true,encoding:'utf8',timeout:60000});
    assert.equal(auth.status,0,auth.stdout+auth.stderr);
    const child=spawn(target.file,['/S','/currentuser',`/D=${install}`],{windowsHide:true,stdio:'ignore',env:{...process.env,
      BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:path.join(root,'stage'),BUSINESS_MANAGER_NSIS_TEST_MODE:'1',
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY:'1',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS:'18000',BUSINESS_MANAGER_DISABLE_GPU:'1'}});
    assert.equal(await helper.waitForProcessExit(child,120000),0);
    const log=path.join(data,'logs','launcher.log');await helper.waitFor(()=>fs.existsSync(log)&&fs.readFileSync(log,'utf8').includes('startup-ready'),60000);
    const db=new(require('node:sqlite').DatabaseSync)(path.join(data,'business-manager.sqlite'),{readOnly:true});
    try{
      assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get().value,'2');
      assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version,contract.schemaVersion);
      assert.equal(db.prepare('SELECT stage FROM money_migration_control WHERE singleton=1').get().stage,'active');
      for(const table of ['sales_order','order_payment','customer','goods'])assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0);
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    }finally{db.close();}
    fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({passed:true,version:target.version,schema:contract.schemaVersion,amountFormatVersion:2,emptyLedger:true,installerSha256:helper.hash(target.file),fixtureBypass:false,moneyBypass:false},null,2));
    console.log('AUDIT26_FRESH_INSTALL_PASS',root);
  }finally{
    spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.resolve('launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{windowsHide:true,encoding:'utf8'});
    helper.clearRegistry();assert.deepEqual(helper.dashboardTaskSnapshot(),task);lease.close();
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
