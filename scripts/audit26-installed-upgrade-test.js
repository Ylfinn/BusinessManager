// Real archived executable -> isolated bridge NSIS -> isolated V2 NSIS.
// All registry entries, application/data paths, and credentials are fixtures.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),crypto=require('node:crypto'),{spawn}=require('node:child_process');
const {chromium}=require('../vendor/test-runner/node_modules/playwright');
const helpers=require('./update-nsis-e2e-test');
const project=path.resolve(__dirname,'..'),guid='7f351662-cf5c-47fb-84e6-a6ed95c13407';
const resumeRoot=process.env.BUSINESS_MANAGER_ACCEPTANCE_RESUME_ROOT;
const root=resumeRoot?path.resolve(resumeRoot):fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-install-'));
if(resumeRoot){const relative=path.relative(os.tmpdir(),root);assert(relative.startsWith('business-manager-money-install-')&&!relative.startsWith('..')&&!path.isAbsolute(relative),'resume is limited to this test’s isolated fixtures');}
const install=path.join(root,'公司 app versions','BusinessManager'),data=path.join(root,'data');
const source=process.env.BUSINESS_MANAGER_UPDATE_SOURCE_APP;
const legacyReturnHistory=process.env.BUSINESS_MANAGER_ACCEPTANCE_LEGACY_RETURN==='1';
const monthlyReturnHistory=process.env.BUSINESS_MANAGER_ACCEPTANCE_MONTHLY_RETURN==='1';
assert(!(legacyReturnHistory&&monthlyReturnHistory),'Use separate isolated ledgers for the two archived history variants');
const build=JSON.parse(fs.readFileSync(process.env.BUSINESS_MANAGER_ACCEPTANCE_BUILD_RESULT,'utf8'));
const bridgeVersion=build.results.find(row=>row.mode==='bridge').version,targetVersion=build.results.find(row=>row.mode==='v2').version;
let browser,page,child;const errors=[];
async function waitAsync(check,timeout=60000){const end=Date.now()+timeout;let last;while(Date.now()<end){try{const value=await check();if(value)return value;}catch(error){last=error;}await new Promise(r=>setTimeout(r,200));}throw last||Error('Packaged restart timed out');}
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function copyFixtureTree(from,to,excludeRootLauncher=false){
  // Node 22 fs.cpSync on this Windows build corrupts non-ASCII destination
  // paths. Individual wide-path fs operations preserve the real test layout.
  fs.mkdirSync(to,{recursive:true});for(const entry of fs.readdirSync(from,{withFileTypes:true})){
    if(excludeRootLauncher&&entry.name==='launcher')continue;
    assert(!entry.isSymbolicLink());const a=path.join(from,entry.name),b=path.join(to,entry.name);
    if(entry.isDirectory())copyFixtureTree(a,b);else fs.copyFileSync(a,b);
  }
}
function register(){
  const version=readJson(path.join(install,'current.json')).version;
  for(const [key,name,value] of [[`HKCU\\Software\\${guid}`,'InstallLocation',install],[`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`,'DisplayVersion',version]])assert.equal(helpers.registry(['add',key,'/v',name,'/t','REG_SZ','/d',value,'/f']).status,0);
}
const file=path.join(data,'business-manager.sqlite');
function inspect(databaseFile=file){const db=new (require('node:sqlite').DatabaseSync)(require('node:url').pathToFileURL(databaseFile).href+'?immutable=1',{readOnly:true});try{
  const format=db.prepare("SELECT value FROM app_meta WHERE key='amount_format_version'").get()?.value||'1';
  return {format,orders:db.prepare('SELECT id,order_no,order_amount,paid_amount,arrears_amount FROM sales_order ORDER BY id').all(),payments:db.prepare('SELECT id,order_no,cash_amount FROM order_payment ORDER BY id').all()};
}finally{db.close();}}
async function installVersion(version,expectedExit=0){
  const installer=build.results.find(row=>row.version===version)?.file;
  assert(fs.existsSync(installer));register();
  if(expectedExit===0){
    const size=directory=>fs.existsSync(directory)?fs.readdirSync(directory,{withFileTypes:true}).reduce((total,entry)=>{assert(!entry.isSymbolicLink());const file=path.join(directory,entry.name);return total+(entry.isDirectory()?size(file):fs.statSync(file).size);},0):0;
    const sourceSlot=readJson(path.join(install,'current.json')).slot,space=fs.statfsSync(root);
    const requiredMiB=Math.floor(size(sourceSlot)/1048576)*4+Math.floor(size(data)/1048576)*3+1024;
    const availableMiB=Math.floor(space.bavail*space.bsize/1048576);
    // Mirror the existing installer guard before starting a hidden /S fixture.
    // Do not bypass that guard or wait indefinitely on its low-space dialog.
    assert(availableMiB>=requiredMiB,`Environment: ${version} requires ${requiredMiB} MiB free under the product disk guard; available ${availableMiB} MiB`);
  }
  const child=spawn(installer,['/S','/currentuser',`/D=${path.join(install,'versions',version)}`],{cwd:project,windowsHide:true,stdio:'ignore',env:{...process.env,
    BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_TEST_STAGE_ROOT:path.join(root,'stage'),BUSINESS_MANAGER_NSIS_TEST_MODE:'1',BUSINESS_MANAGER_DISABLE_GPU:'1',
    BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY:'0',BUSINESS_MANAGER_UPDATE_TEST_EXIT_AFTER_READY_MS:'2500',BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_LAUNCH_STABILITY_MS:'15000'}});
  assert.equal(await helpers.waitForProcessExit(child,120000),expectedExit,'installer '+version);
  if(expectedExit)return;
  const pending=await helpers.waitFor(()=>{const p=readJson(path.join(install,'pending-update.json'));return p.state==='committed'&&p.targetVersion===version?p:null;},60000);
  const stop=require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(project,'launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{windowsHide:true,encoding:'utf8'});
  assert.equal(stop.status,0,stop.stderr||stop.stdout);
  assert.equal(pending.targetDataContract?.mode,version===bridgeVersion?'bridge':'v2');
  assert.equal(require('../src/shared/installed-launcher').installedLauncherProtocol(install),3);
  console.log('MONEY_INSTALL_STAGE_PASS',version);
}
(async()=>{
  assert(source&&fs.existsSync(path.join(source,'BusinessManager.exe')),'Supply the real archived 0.1.24 application');
  const lease=helpers.lockInstallerTests();
  const productionTask=helpers.dashboardTaskSnapshot();helpers.clearRegistry();
  try{
    let original;
    if(resumeRoot){
      assert(legacyReturnHistory,'only the recorded historical fixture may be resumed');
      const pointer=readJson(path.join(install,'current.json')),pending=readJson(path.join(install,'pending-update.json'));
      assert.equal(pointer.version,bridgeVersion);assert.equal(pending.state,'committed');assert.equal(pending.targetVersion,bridgeVersion);
      const journal=require('../src/shared/maintenance-journal').readOperations(file).find(row=>row.id===pending.journalOperationId);
      assert(journal&&journal.stage==='committed');assert.equal(helpers.hash(journal.backupPath),journal.sourceHash);
      original=inspect(journal.backupPath);assert.deepEqual(inspect(),original,'retry must preserve all original order and payment amounts and identities');
      assert(fs.existsSync(path.join(data,'archived-return-history.json')));
      fs.writeFileSync(path.join(root,'verified-bridge-resume.json'),JSON.stringify({verified:true,bridgeVersion,journalOperationId:journal.id,originalBackupHash:journal.sourceHash,original},null,2));
    }else{
    // Managed installations keep one launcher beside versions, not another
    // full Electron launcher inside each version slot (the NSIS layout uses
    // the same exclusion). Keep the genuine archived program bytes intact.
    const previous=path.join(install,'versions','0.1.24');copyFixtureTree(source,previous,true);
    copyFixtureTree(path.join(source,'launcher'),path.join(install,'launcher'));
    assert(fs.existsSync(path.join(previous,'BusinessManager.exe')),'the real old application must exist at the exact Unicode path');
    fs.writeFileSync(path.join(install,'current.json'),JSON.stringify({layoutVersion:1,version:'0.1.24',slot:previous}));
    helpers.seedDatabase(data,source);
    const seeded=require('node:child_process').spawnSync(path.join(source,'BusinessManager.exe'),[path.join(__dirname,monthlyReturnHistory?'fixtures/audit26-archived-monthly-history.cjs':'fixtures/archived-ledger-create.cjs')],{encoding:'utf8',windowsHide:true,timeout:45000,
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_SOURCE_APP:source}});
    assert.equal(seeded.status,0,seeded.stderr||seeded.stdout);
    if(legacyReturnHistory){const history=require('node:child_process').spawnSync(path.join(source,'BusinessManager.exe'),[path.join(__dirname,'fixtures/audit26-archived-return-history.cjs')],{encoding:'utf8',windowsHide:true,timeout:60000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_UPDATE_SOURCE_APP:source}});assert.equal(history.status,0,history.stderr||history.stdout);}
    const authEnv={...process.env};delete authEnv.ELECTRON_RUN_AS_NODE;
    const authorization=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[path.join(__dirname,'fixtures/audit26-install-auth.cjs'),data,build.keysFile],{env:authEnv,windowsHide:true,encoding:'utf8',timeout:60000});
    assert.equal(authorization.status,0,authorization.stderr||authorization.stdout);
    original=inspect();const hash=helpers.hash(file);
    await installVersion(targetVersion,21);
    assert.equal(helpers.hash(file),hash,'unsupported direct install must not modify the source database');
    assert(!fs.existsSync(path.join(install,'versions',targetVersion,'BusinessManager.exe')));
    await installVersion(bridgeVersion);assert.equal(inspect().format,'1','bridge must keep major-unit money');
    }
    await installVersion(targetVersion);assert.equal(inspect().format,'1','installing the target must not silently activate migration');
    const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));

    const log=fs.openSync(path.join(root,'packaged-maintenance.log'),'a');
    const env={...process.env,BUSINESS_MANAGER_USER_DATA:data,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'0',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_UPDATE_ROOT:install};delete env.ELECTRON_RUN_AS_NODE;delete env.BUSINESS_MANAGER_RELEASE_CONFIG;
    child=spawn(path.join(install,'versions',targetVersion,'BusinessManager.exe'),[`--remote-debugging-port=${port}`,'--disable-gpu'],{cwd:install,env,windowsHide:true,stdio:['ignore',log,log]});fs.closeSync(log);
    const connect=async pattern=>waitAsync(async()=>{
      const version=await fetch(`http://127.0.0.1:${port}/json/version`).then(r=>r.json());const b=await chromium.connectOverCDP(version.webSocketDebuggerUrl);
      const p=b.contexts().flatMap(c=>c.pages()).find(p=>pattern.test(p.url()));if(!p){await b.close();return false;}browser=b;page=p;page.setDefaultTimeout(30000);page.on('pageerror',e=>errors.push(e.message));return true;
    },60000);
    const login=async()=>{await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});};
    await connect(/renderer\/index.html/);await login();
    const license=await page.evaluate(()=>nativeDesktopAPI.getCloudBootstrap());assert.equal(license.required,true);assert.equal(license.active,true);assert.equal(license.authorization.state,'active');
    const engine=await page.evaluate(()=>nativeDesktopAPI.getDatabaseEngineStatus());assert.equal(engine.active,'native','the actual installed native SQLite binary must load');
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
    let monthlyHistoryAcceptance=null;
    if(monthlyReturnHistory){
      const recorded=readJson(path.join(data,'archived-monthly-history.json'));
      const db=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});
      try{
        const state=db.prepare('SELECT * FROM commission_return_state WHERE order_id=?').get(recorded.orderId),periods=JSON.parse(state.period_targets_json);
        assert.equal(state.earned_amount,10000);assert.equal(state.base_amount,100000);assert.equal(state.quantity,1);
        assert.equal(Object.values(periods).reduce((sum,row)=>sum+row.earned,0),10000);
        assert.equal(Object.values(periods).reduce((sum,row)=>sum+row.eligibleBase,0),100000);
      }finally{db.close();}
      const returned=await page.evaluate(async recorded=>{
        const bootstrap=await nativeDesktopAPI.bootstrapDatabase();
        return(await nativeDesktopAPI.mutateDatabase({action:'desktop-return-save',payload:{sourceOrderNo:recorded.orderNo,customer:'Upgrade customer',
          items:[{goodsId:recorded.goodsId,sourceOrderLineId:recorded.lineId,quantity:2,unitPrice:'1000',size:'8',color:'NATURE'}]},
          meta:{baseRevision:bootstrap.__revision,moneyProtocolVersion:2}})).result;
      },recorded);
      const check=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});
      try{
        const totals=check.prepare('SELECT SUM(earned_amount) AS earned,SUM(base_amount) AS base FROM customer_commission_ledger WHERE order_id=?').get(recorded.orderId);
        assert.equal(totals.earned,0);assert.equal(totals.base,0);
        assert.equal(check.prepare('SELECT stock FROM goods WHERE id=?').get(recorded.goodsId).stock,10);
        assert.equal(check.prepare('SELECT SUM(quantity) AS quantity FROM return_order WHERE source_order_no=?').get(recorded.orderNo).quantity,3);
        monthlyHistoryAcceptance={passed:true,recorded,returned,totals,finalStock:10,finalReturnedQuantity:3};
      }finally{check.close();}
    }
    let historyAcceptance=null;
    if(legacyReturnHistory){
      const recorded=readJson(path.join(data,'archived-return-history.json'));
      const migratedHistoryDb=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});
      try{
        const row=migratedHistoryDb.prepare('SELECT id,quantity,deduction_amount,commission_reversal,commission_recovery FROM return_order WHERE return_no=?').get(recorded.returnNo);
        assert.equal(row.id,recorded.sourceEvidence.returned.id);assert.equal(row.quantity,1);assert.equal(row.deduction_amount,100000);
        assert.equal(row.commission_reversal,0);assert.equal(row.commission_recovery,0);
        assert.equal(migratedHistoryDb.prepare('SELECT return_balance FROM customer WHERE id=?').get(recorded.returnCustomerId).return_balance,100000);
        const lines=migratedHistoryDb.prepare('SELECT id,line_index,goods_id,source_order_line_id,quantity,unit_price,amount FROM return_order_item WHERE return_id=? ORDER BY line_index').all(row.id);
        assert.deepEqual(lines.map(line=>[line.id,line.line_index,line.goods_id,line.source_order_line_id,line.quantity,line.unit_price,line.amount]),
          recorded.sourceEvidence.lines.map(line=>[line.id,line.lineIndex,line.goodsId,line.sourceOrderLineId,line.quantity,line.unitPrice*100,line.amount*100]));
        for(const goods of recorded.sourceEvidence.goods){const current=migratedHistoryDb.prepare('SELECT stock,price FROM goods WHERE id=?').get(goods.id);assert.equal(current.stock,9);assert.equal(current.stock,goods.stock);assert.equal(current.price,goods.price*100);}
      }finally{migratedHistoryDb.close();}
      const wrongCurrency=await page.evaluate(async customerId=>{
        const result=await desktopAPI.mutateDatabase({action:'desktop-history-repair-preview',
          payload:{issueKey:'return-currency:'+customerId,openingCurrencyCode:'XOF'},meta:{baseRevision:state.data.__revision}});
        applyDatabaseMutationResult(result);return result.result;
      },recorded.openingCustomerId);
      assert.equal(wrongCurrency.canApply,false,'an installed V2 client cannot relabel a migrated NGN opening as XOF');
      assert.match(wrongCurrency.reason,/迁移确认/);
      await page.evaluate(()=>openHistoryRepairWorkbench());
      const historySelector=`[data-repair-preview="return-currency:${recorded.openingCustomerId}"]`;
      await page.locator(historySelector).waitFor();
      await page.evaluate(selector=>{const select=document.querySelector(selector).__returnOpeningCurrency;select.value='NGN';select.dispatchEvent(new Event('change',{bubbles:true}));},historySelector);
      await page.locator(historySelector).click();await page.locator('#appDialogBackdrop:not(.hidden)').waitFor();
      const confirmationText=await page.locator('#appDialogBackdrop').innerText();
      assert(confirmationText.includes('期初退货余额 3000.00 确认为 NGN'));
      assert(confirmationText.includes('退款余额：3,000 → 3,000'));
      await page.screenshot({path:path.join(root,'installed-history-confirmation.png')});
      await page.locator('#appDialogCancel').click();await page.locator('#modalCancel').click();
      const repair=await page.evaluate(async recorded=>{
        const action=async(action,payload)=>{const b=await nativeDesktopAPI.bootstrapDatabase();return(await nativeDesktopAPI.mutateDatabase({action,payload,meta:{baseRevision:b.__revision,moneyProtocolVersion:2}})).result;};
        const preview=await action('desktop-history-repair-preview',{issueKey:'return-currency:'+recorded.openingCustomerId,openingCurrencyCode:'NGN'});
        if(!preview.canApply)throw Error('Legacy opening must remain reviewable: '+preview.reason);
        const confirmed=await action('desktop-history-repair-confirm',{previewId:preview.previewId,evidenceHash:preview.evidenceHash,confirmAmounts:true});
        const issues=await nativeDesktopAPI.queryDatabaseList({module:'historicalRepairIssues',page:1,pageSize:50});
        const returnCustomerIssue=issues.rows.find(row=>row.issueKey==='return-currency:'+recorded.returnCustomerId);
        let returnedBalanceConfirmation=null;
        if(returnCustomerIssue){const p=await action('desktop-history-repair-preview',{issueKey:returnCustomerIssue.issueKey,openingCurrencyCode:'NGN'});if(!p.canApply)throw Error(p.reason);returnedBalanceConfirmation=await action('desktop-history-repair-confirm',{previewId:p.previewId,evidenceHash:p.evidenceHash,confirmAmounts:true});}
        return{preview,confirmed,returnedBalanceConfirmation};
      },recorded);
      const db=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});try{
        const returned=db.prepare('SELECT deduction_amount,commission_reversal,commission_recovery,payload_json FROM return_order WHERE return_no=?').get(recorded.returnNo);
        assert.equal(returned.deduction_amount,100000);assert.equal(JSON.parse(returned.payload_json).grossReturnAmount,100000);
        assert.equal(returned.commission_reversal,0);assert.equal(returned.commission_recovery,0);
        const account=db.prepare('SELECT available_balance,amount_format_version FROM customer_return_account WHERE customer_id=? AND currency_code=?').get(recorded.openingCustomerId,'NGN');
        assert.equal(account.available_balance,300000);assert.equal(account.amount_format_version,2);
        historyAcceptance={passed:true,recorded,repair,confirmationText,incompatibleCurrencyRejected:!wrongCurrency.canApply,returnedAmountMinor:returned.deduction_amount,openingAccount:account};
      }finally{db.close();}
    }
    const funds = await page.evaluate(async()=>{
      const action=async(action,payload)=>{const b=await nativeDesktopAPI.bootstrapDatabase();return (await nativeDesktopAPI.mutateDatabase({action,payload,meta:{baseRevision:b.__revision,moneyProtocolVersion:2}})).result;};
      await action('desktop-inventory-save',{isRestock:true,owner:'admin',items:[{goodsId:1,quantity:10}]});
      const order=(await action('desktop-order-create',{customer:'Upgrade customer',items:[{goodsId:1,quantity:10}]})).order;
      await action('desktop-finance-account-save',{name:'Isolated acceptance bank',accountType:'bank',bankName:'Local fixture',accountNumber:'0001',currency:'NGN',openingBalance:'0',openingDate:'2026-01-01'});
      const account=(await nativeDesktopAPI.queryDatabaseList({module:'financeAccounts',page:1,pageSize:30})).rows.find(row=>row.name==='Isolated acceptance bank');
      await action('desktop-finance-link-toggle',{enabled:1});
      const customer=(await nativeDesktopAPI.queryDatabaseList({module:'customerManage',filters:{search:'Upgrade customer'},page:1,pageSize:30})).rows.find(row=>row.name==='Upgrade customer');
      const context=await nativeDesktopAPI.queryDatabaseList({module:'customerFunds',filters:{customerId:customer.id}});
      const payload={customerId:customer.id,accountId:account.id,amount:'12050',receivedAt:new Date().toISOString(),voucher:'isolated actual receipt',orderAllocations:[{orderNo:order.orderNo,amount:'10000'}],requestId:crypto.randomUUID(),ledgerGeneration:context.ledgerGeneration,expectedLedgerRevision:context.ledgerRevision};
      const receipt=await action('desktop-customer-funds-receive',payload),retry=await action('desktop-customer-funds-receive',payload);
      return {orderNo:order.orderNo,accountId:account.id,receipt,replayed:retry.replayed};
    });
    assert.equal(funds.replayed,true);
    const fundsDb=new(require('node:sqlite').DatabaseSync)(file,{readOnly:true});
    let actualFunds;
    try {actualFunds={bank:fundsDb.prepare('SELECT amount FROM finance_transaction WHERE account_id=?').all(funds.accountId),
      order:fundsDb.prepare('SELECT payable_amount,paid_amount,arrears_amount FROM sales_order WHERE order_no=?').get(funds.orderNo),
      sources:fundsDb.prepare('SELECT available_minor,reserved_minor FROM customer_fund_source').all()};
      assert.deepEqual(actualFunds.bank.map(row=>row.amount),[1205000]);assert.equal(actualFunds.order.paid_amount,1000000);assert.equal(actualFunds.order.arrears_amount,0);
      assert.equal(actualFunds.sources.reduce((sum,row)=>sum+row.available_minor,0),205000);
      if(historyAcceptance){
        actualFunds.returnAccounts=fundsDb.prepare('SELECT customer_id,currency_code,available_balance,amount_format_version FROM customer_return_account ORDER BY customer_id,currency_code').all();
        const returnedAccount=actualFunds.returnAccounts.find(row=>row.customer_id===historyAcceptance.recorded.returnCustomerId&&row.currency_code==='NGN');
        assert(returnedAccount);assert.equal(returnedAccount.available_balance,100000);assert.equal(returnedAccount.amount_format_version,2);
        assert.equal(actualFunds.returnAccounts.find(row=>row.customer_id===historyAcceptance.recorded.openingCustomerId&&row.currency_code==='NGN').available_balance,300000);
      }
    }finally{fundsDb.close();}
    assert.deepEqual(errors,[]);fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({passed:true,resumedFromVerifiedBridge:Boolean(resumeRoot),sourceVersion:'0.1.24',bridgeVersion:bridgeVersion,targetVersion:targetVersion,original,converted,historyAcceptance,monthlyHistoryAcceptance,funds:actualFunds,databaseEngine:engine.active,licenseRequired:license.required,authorizationActive:license.active,fixtureBypass:false,moneyBypass:false,
      installers:Object.fromEntries([bridgeVersion,targetVersion].map(v=>[v,helpers.hash(build.results.find(row=>row.version===v).file)]))},null,2));
    console.log('AUDIT26_INSTALLED_UPGRADE_PASS',root);
  }finally{helpers.clearRegistry();assert.deepEqual(helpers.dashboardTaskSnapshot(),productionTask);lease.close();}
})().catch(async error=>{console.error(error.stack);process.exitCode=1;if(page)console.error(await page.locator('body').innerText().catch(()=>''));console.error('Evidence:',root);})
.finally(async()=>{await page?.close().catch(()=>{});await browser?.close().catch(()=>{});if(child&&child.exitCode===null)child.kill();
  require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(project,'launcher-src/installer-helper.ps1'),'-Action','stop','-InstallRoot',install],{encoding:'utf8',windowsHide:true});
});
