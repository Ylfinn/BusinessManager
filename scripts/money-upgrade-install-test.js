// Real archived executable -> isolated bridge NSIS -> isolated V2 NSIS.
// All registry entries, application/data paths, and credentials are fixtures.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto'),{spawn}=require('node:child_process');
const {chromium}=require('../vendor/test-runner/node_modules/playwright');
const helpers=require('./update-nsis-e2e-test');
const project=path.resolve(__dirname,'..'),guid='7f351662-cf5c-47fb-84e6-a6ed95c13407';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-install-'));
const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data');
const source=process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP;
let browser,page,child;const errors=[];
async function waitAsync(check,timeout=60000){const end=Date.now()+timeout;let last;while(Date.now()<end){try{const value=await check();if(value)return value;}catch(error){last=error;}await new Promise(r=>setTimeout(r,200));}throw last||Error('Packaged restart timed out');}
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function copyFixtureTree(from,to){
  // Node 22 fs.cpSync on this Windows build corrupts non-ASCII destination
  // paths. Individual wide-path fs operations preserve the real test layout.
  fs.mkdirSync(to,{recursive:true});for(const entry of fs.readdirSync(from,{withFileTypes:true})){
    assert(!entry.isSymbolicLink());const a=path.join(from,entry.name),b=path.join(to,entry.name);
    if(entry.isDirectory())copyFixtureTree(a,b);else fs.copyFileSync(a,b);
  }
}
function register(){
  for(const [key,name,value] of [[`HKCU\\Software\\${guid}`,'InstallLocation',install],[`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`,'DisplayVersion','0.1.24']])assert.equal(helpers.registry(['add',key,'/v',name,'/t','REG_SZ','/d',value,'/f']).status,0);
}
const file=path.join(data,'business-manager.sqlite');
function inspect(){const db=new (require('node:sqlite').DatabaseSync)(require('node:url').pathToFileURL(file).href+'?immutable=1',{readOnly:true});try{
  const format=db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get()?.value||'1';
  return {format,orders:db.prepare('SELECT id,order_no,order_amount,paid_amount,arrears_amount FROM sales_order ORDER BY id').all(),payments:db.prepare('SELECT id,order_no,cash_amount FROM order_payment ORDER BY id').all()};
}finally{db.close();}}
async function installVersion(version,expectedExit=0){
  const installer=path.join(project,'dist/nsis-update-e2e',`BusinessManagerUpdateE2E-Setup-${version}.exe`);
  assert(fs.existsSync(installer));register();
  const child=spawn(installer,['/S','/currentuser',`/D=${path.join(install,'versions',version)}`],{cwd:project,windowsHide:true,stdio:'ignore',env:{...process.env,
    BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:path.join(root,'stage'),BUSINESS_MANAGER_NSIS_TEST_MODE:'1',BUSINESS_MANAGER_DISABLE_GPU:'1',
    BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY:'1',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS:'2500',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_LAUNCH_STABILITY_MS:'1500'}});
  assert.equal(await helpers.waitForProcessExit(child,120000),expectedExit,'installer '+version);
  if(expectedExit)return;
  const pending=await helpers.waitFor(()=>{const p=readJson(path.join(install,'pending-update.json'));return p.state==='committed'&&p.targetVersion===version?p:null;},60000);
  await helpers.waitFor(()=>{try{process.kill(pending.candidatePid,0);return false;}catch{return true;}},15000);
  assert.equal(pending.targetDataContract?.mode,version==='0.1.25'?'bridge':'v2');
  assert.equal(require('../src/shared/installed-launcher').installedLauncherProtocol(install),2);
  console.log('MONEY_INSTALL_STAGE_PASS',version);
}
(async()=>{
  assert(source&&fs.existsSync(path.join(source,'BusinessManager.exe')),'Supply the real archived 0.1.24 application');
  const lease=helpers.lockInstallerTests();
  const productionTask=helpers.dashboardTaskSnapshot();helpers.clearRegistry();
  try{
    const previous=path.join(install,'versions','0.1.24');copyFixtureTree(source,previous);
    copyFixtureTree(path.join(source,'launcher'),path.join(install,'launcher'));
    assert(fs.existsSync(path.join(previous,'BusinessManager.exe')),'the real old application must exist at the exact Unicode path');
    fs.writeFileSync(path.join(install,'current.json'),JSON.stringify({layoutVersion:1,version:'0.1.24',slot:previous}));
    helpers.seedDatabase(data,source);
    const seeded=require('node:child_process').spawnSync(path.join(source,'BusinessManager.exe'),[path.join(__dirname,'fixtures/archived-ledger-create.cjs')],{encoding:'utf8',windowsHide:true,timeout:45000,
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_SOURCE_APP:source}});
    assert.equal(seeded.status,0,seeded.stderr||seeded.stdout);
    const original=inspect(),hash=helpers.hash(file);
    await installVersion('0.1.26',21);
    assert.equal(helpers.hash(file),hash,'unsupported direct install must not modify the source database');
    assert(!fs.existsSync(path.join(install,'versions','0.1.26','BusinessManager.exe')));
    await installVersion('0.1.25');assert.equal(inspect().format,'1','bridge must keep major-unit money');
    await installVersion('0.1.26');assert.equal(inspect().format,'1','installing the target must not silently activate migration');
    const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
    const config=path.join(root,'local-services.json');fs.writeFileSync(config,JSON.stringify({cloud:{required:false},updates:{enabled:false}}));
    const log=fs.openSync(path.join(root,'packaged-maintenance.log'),'a');
    const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_RELEASE_CONFIG:config,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_UPDATE_ROOT:install};delete env.ELECTRON_RUN_AS_NODE;
    child=spawn(path.join(install,'versions','0.1.26','BusinessManager.exe'),[`--remote-debugging-port=${port}`,'--disable-gpu'],{cwd:install,env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
    const connect=async pattern=>waitAsync(async()=>{
      const version=await fetch(`http://127.0.0.1:${port}/json/version`).then(r=>r.json());const b=await chromium.connectOverCDP(version.webSocketDebuggerUrl);
      const p=b.contexts().flatMap(c=>c.pages()).find(p=>pattern.test(p.url()));if(!p){await b.close();return false;}browser=b;page=p;page.setDefaultTimeout(30000);page.on('pageerror',e=>errors.push(e.message));return true;
    },60000);
    const login=async()=>{await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});};
    await connect(/renderer\/index.html/);await login();
    const task=await page.evaluate(async()=>{
      let task=await nativeDesktopAPI.moneyMigrationCreate();
      if(!task.canConvert){const resolutions=Object.fromEntries(task.issues.filter(i=>i.code==='MONEY_CURRENCY_REVIEW_REQUIRED'&&i.resolutionKey).map(i=>[i.resolutionKey,'NGN']));if(!Object.keys(resolutions).length)throw Error('Synthetic source needs unsupported review');task=await nativeDesktopAPI.moneyMigrationSave({taskId:task.taskId,taskRevision:task.taskRevision,resolutions});}
      if(!task.canConvert)throw Error('Archived fixture conflicts: '+JSON.stringify(task.issues.map(i=>({code:i.code,table:i.table,id:i.id}))));
      return nativeDesktopAPI.moneyMigrationBuild({taskId:task.taskId,taskRevision:task.taskRevision});
    });assert(task.candidateReady);
    await page.evaluate(task=>nativeDesktopAPI.moneyMigrationHandoff({taskId:task.taskId,taskRevision:task.taskRevision}),task);
    await helpers.waitFor(()=>child.exitCode!==null);await browser.close().catch(()=>{});browser=null;
    await connect(/money-maintenance.html/);await page.locator('#login input[name=username]').fill('admin');await page.locator('#login input[name=password]').fill('admin123');await page.locator('#login button').click();await page.locator('#workspace').waitFor({state:'visible'});
    await page.locator('#confirmed').check();await page.locator('#install').click();await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('候选库已经安装'));
    await page.locator('#confirmed').check();await page.locator('#activate').click();await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('新账本已启用'));
    await page.screenshot({path:path.join(root,'installed-money-active.png')});await page.locator('#finish').click();await browser.close().catch(()=>{});browser=null;
    await connect(/renderer\/index.html/);await login();assert.equal(await page.evaluate(()=>state.data.settings.amountFormatVersion),2);
    const converted=inspect();assert.equal(converted.format,'2');assert.equal(converted.orders.length,original.orders.length);assert.equal(converted.payments.length,original.payments.length);
    for(let i=0;i<original.orders.length;i++){assert.equal(converted.orders[i].order_no,original.orders[i].order_no);for(const key of ['order_amount','paid_amount','arrears_amount'])assert.equal(converted.orders[i][key],original.orders[i][key]*100);}
    assert.deepEqual(errors,[]);fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({passed:true,sourceVersion:'0.1.24',bridgeVersion:'0.1.25',targetVersion:'0.1.26',original,converted,
      installers:Object.fromEntries(['0.1.25','0.1.26'].map(v=>[v,helpers.hash(path.join(project,'dist/nsis-update-e2e',`BusinessManagerUpdateE2E-Setup-${v}.exe`))]))},null,2));
    console.log('MONEY_UPGRADE_INSTALL_PASS',root);
  }finally{helpers.clearRegistry();assert.deepEqual(helpers.dashboardTaskSnapshot(),productionTask);lease.close();}
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page)console.error(await page.locator('body').innerText().catch(()=>''));console.error('Evidence:',root);})
.finally(async()=>{await page?.close().catch(()=>{});await browser?.close().catch(()=>{});if(child&&child.exitCode===null)child.kill();
  require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(project,'launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{encoding:'utf8',windowsHide:true});
});
