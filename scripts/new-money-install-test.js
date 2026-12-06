const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const helper=require('./update-nsis-e2e-test');
(async()=>{
  const lease=helper.lockInstallerTests(),task=helper.dashboardTaskSnapshot();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-fresh-install-')),install=path.join(root,'application'),data=path.join(root,'data');
  try{
    helper.clearRegistry();
    const installer=path.resolve('dist/nsis-update-e2e/BusinessManagerUpdateE2E-Setup-0.1.26.exe');assert(fs.existsSync(installer));
    const refused=spawn(installer,['/S'],{windowsHide:true,stdio:'ignore',env:{...process.env,BUSINESS_MANAGER_NSIS_TEST_MODE:'',BUSINESS_MANAGER_USER_DATA:'',BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:''}});
    assert.equal(await helper.waitForProcessExit(refused,30000),22,'an isolated artifact must refuse ordinary installation before resolving the production path');
    const child=spawn(installer,['/S','/currentuser',`/D=${install}`],{windowsHide:true,stdio:'ignore',env:{...process.env,
      APPDATA:path.join(root,'roaming'),BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:path.join(root,'stage'),BUSINESS_MANAGER_NSIS_TEST_MODE:'1',
      BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY:'1',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS:'18000',BUSINESS_MANAGER_DISABLE_GPU:'1'}});
    assert.equal(await helper.waitForProcessExit(child,120000),0);
    const log=path.join(data,'logs','launcher.log');await helper.waitFor(()=>fs.existsSync(log)&&fs.readFileSync(log,'utf8').includes('startup-ready'),60000);
    const databasePath=path.join(data,'business-manager.sqlite');
    const db=new (require('node:sqlite').DatabaseSync)(databasePath,{readOnly:true});
    try{
      assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get().value,'2');
      assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version,18);
      assert.equal(db.prepare("SELECT stage FROM money_migration_control WHERE singleton=1").get().stage,'active');
      for(const table of ['sales_order','order_payment','customer','goods'])assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0);
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    }finally{db.close();}
    fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({passed:true,version:'0.1.26',schema:18,amountFormatVersion:2,emptyLedger:true,installerSha256:helper.hash(installer)},null,2));
    console.log('NEW_MONEY_INSTALL_PASS',root);
  }finally{helper.clearRegistry();assert.deepEqual(helper.dashboardTaskSnapshot(),task);lease.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
