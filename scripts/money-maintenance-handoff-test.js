// The Browser plugin cannot attach Electron IPC; use the existing Playwright
// runtime through CDP so a genuine app.relaunch is observable across processes.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),net=require('node:net'),{spawn,spawnSync,execFileSync}=require('node:child_process');
const nativeMode=process.argv.includes('--native');
if(nativeMode&&!process.versions.electron){const child=spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{cwd:path.resolve(__dirname,'..'),env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true,timeout:180000});process.exit(child.status??1);}
const {chromium}=require('../vendor/test-runner/node_modules/playwright');
let browser,page,child,f,testFailure,debugPort;const failures=[],ownedPids=[];
function processExists(pid){try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}}
async function observeOwnedPid(connection){const protocol=await connection.newBrowserCDPSession();try{const info=await protocol.send('SystemInfo.getProcessInfo'),pid=Number(info.processInfo.find(row=>row.type==='browser')?.id);assert(Number.isSafeInteger(pid)&&pid>0,'The current isolated browser PID must be observed');if(!ownedPids.includes(pid))ownedPids.push(pid);return pid;}finally{await protocol.detach();}}
function runNativeScript(script){assert.equal(process.platform,'win32','Native process verification requires the Windows target');return execFileSync(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:10000,encoding:'utf8'});}
function nativeProcessAction(pid,force=false){
  assert(Number.isSafeInteger(pid)&&pid>0&&f&&Number.isSafeInteger(debugPort),'An owned test process identity is required');
  const executable=require('../vendor/test-runner/node_modules/electron').replace(/'/g,"''"),privateRoot=f.root.replace(/'/g,"''");
  const verify=`$taskProcess=Get-Process -Id ${pid} -ErrorAction Stop; $taskRecord=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if($taskProcess.Path -ne '${executable}' -or $taskRecord.CommandLine.Contains('--type=') -or -not $taskRecord.CommandLine.Contains('--remote-debugging-port=${debugPort}') -or -not $taskRecord.CommandLine.Contains('${privateRoot}')){throw 'Unverified isolated test process'}; `;
  runNativeScript(verify+(force?`Stop-Process -Id ${pid} -Force`:"if($taskProcess.MainWindowHandle -eq [IntPtr]::Zero -or -not $taskProcess.CloseMainWindow()){throw 'Native window close was not requested'}"));
}
function discoverOwnedListenerPids(){
  if(!Number.isSafeInteger(debugPort)||!f)return[];
  const privateRoot=f.root.replace(/'/g,"''");
  return runNativeScript(`Get-CimInstance Win32_Process -Filter "Name='electron.exe'"|Where-Object {$_.CommandLine -and -not $_.CommandLine.Contains('--type=') -and $_.CommandLine.Contains('--remote-debugging-port=${debugPort}') -and $_.CommandLine.Contains('${privateRoot}')}|Select-Object -ExpandProperty ProcessId|Sort-Object -Unique`).trim().split(/\s+/).filter(Boolean).map(value=>{const pid=Number(value);assert(Number.isSafeInteger(pid)&&pid>0);return pid;});
}
function forceCleanupOwnedRoots(record){
  record.forcedPids=record.forcedPids||[];record.cleanupErrors=record.cleanupErrors||[];record.scanSamples=[];
  const deadline=Date.now()+8000;let quiet=0;
  for(let attempt=0;attempt<5&&quiet<2&&Date.now()<deadline;attempt++){
    let found=[];try{found=discoverOwnedListenerPids();}catch(error){record.cleanupErrors.push(error.message);break;}
    for(const pid of found)if(!record.ownedPids.includes(pid))record.ownedPids.push(pid);
    const alive=record.ownedPids.filter(processExists);record.scanSamples.push({at:Date.now(),found,alive});
    quiet=found.length||alive.length?0:quiet+1;
    for(const pid of alive)try{nativeProcessAction(pid,true);if(!record.forcedPids.includes(pid))record.forcedPids.push(pid);}catch(error){record.cleanupErrors.push({pid,message:error.message});}
  }
  try{for(const pid of discoverOwnedListenerPids())if(!record.ownedPids.includes(pid))record.ownedPids.push(pid);}catch(error){record.cleanupErrors.push(error.message);}
  record.remainingPids=record.ownedPids.filter(processExists);
}
async function closeCurrentApplication(){
  if(!browser||!page)throw Error('No current isolated application connection');
  const pid=await observeOwnedPid(browser),renderer=/renderer\/index.html/.test(page.url());
  nativeProcessAction(pid);
  if(renderer)await page.getByRole('button',{name:'退出软件',exact:true}).click();
  await waitFor(()=>!processExists(pid),30000);
  assert(ownedPids.every(pid=>!processExists(pid)),'Every observed relaunch process must exit');
}
async function waitFor(run,timeout=45000){const end=Date.now()+timeout;let error;while(Date.now()<end){try{const result=await run();if(result)return result;}catch(e){error=e;}await new Promise(r=>setTimeout(r,200));}throw error||Error('Handoff timed out');}
const completionProbe=process.argv.includes('--completion-probe');
const watchdogRoot=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'business-manager-handoff-controller-'));
// Keep the controller alive until final reporting. A deadline stops this
// process after owned-process cleanup; it cannot leave a racing body alive.
const completionTimer=setTimeout(()=>{
  const record={kind:'handoff-controller-deadline',passed:false,completionProbe,ownedPids:[...ownedPids],forcedPids:[],cleanupErrors:[]};
  forceCleanupOwnedRoots(record);
  if(child&&child.exitCode===null){try{child.kill('SIGKILL');record.originalChildForced=true;}catch(error){record.cleanupErrors.push(error.message);}}
  record.remainingPids=record.ownedPids.filter(processExists);
  const report=path.join(watchdogRoot,'result.json');fs.writeFileSync(report,JSON.stringify(record,null,2)+'\n');
  fs.writeSync(1,'MONEY_HANDOFF_WATCHDOG_RESULT '+report+'\n');process.exit(1);
},completionProbe?50:65000);
(async()=>{
  if(completionProbe){await new Promise(()=>{});return;}
  let source;
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',native:nativeMode,completeOnboarding:true,beforeMigration:async store=>{source=await store.captureMoneyMigrationSource();return {};}});
  fs.writeFileSync(f.file,source.sourceDatabaseBytes);
  const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;debugPort=port;await new Promise(r=>server.close(r));
  const project=path.resolve(__dirname,'..'),config=path.join(f.root,'release.json');
  fs.writeFileSync(config,JSON.stringify({cloud:{required:false},updates:{enabled:false}}));
  const env={...process.env,FRONTEND_AUDIT_SNAPSHOT:project,FRONTEND_AUDIT_RUN_ROOT:f.root,BUSINESS_MANAGER_USER_DATA:f.root,
    BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_V2_RUNTIME_TEST:'0',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:nativeMode?'0':'1',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1',BUSINESS_MANAGER_RELEASE_CONFIG:config};delete env.ELECTRON_RUN_AS_NODE;
  const logs=fs.openSync(path.join(f.root,'handoff-process.log'),'a');
  child=spawn(require('../vendor/test-runner/node_modules/electron'),[`--remote-debugging-port=${port}`,'--user-data-dir='+f.root,'--disable-gpu',path.join(__dirname,'fix23-electron-entry.cjs')],{cwd:project,env,windowsHide:true,stdio:['ignore',logs,logs]});fs.closeSync(logs);
  const connect=async expected=>waitFor(async()=>{
    const version=await fetch(`http://127.0.0.1:${port}/json/version`).then(r=>r.json());
    const next=await chromium.connectOverCDP(version.webSocketDebuggerUrl);
    const pages=next.contexts().flatMap(context=>context.pages()),match=pages.find(p=>expected.test(p.url()));
    const previous=browser;browser=next;page=match||pages[0];if(previous&&previous!==next)await previous.close().catch(()=>{});
    await observeOwnedPid(next);if(!match)return false;page.setDefaultTimeout(20000);page.on('pageerror',e=>failures.push(e.message));return true;
  });
  await connect(/renderer\/index.html/);
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  const task=await page.evaluate(async()=>{
    let task=await nativeDesktopAPI.moneyMigrationCreate();
    if(task.totalIssues)task=await nativeDesktopAPI.moneyMigrationSave({taskId:task.taskId,taskRevision:task.taskRevision,resolutions:Object.fromEntries(task.issues.filter(i=>i.resolutionKey).map(i=>[i.resolutionKey,'NGN']))});
    return nativeDesktopAPI.moneyMigrationPrepare({taskId:task.taskId,taskRevision:task.taskRevision});
  });
  assert(task.candidateReady);
  assert.equal(task.compatibilityPreparation.policyVersion,1);assert.match(task.compatibilityPreparation.summaryHash,/^[a-f0-9]{64}$/);
  const preparationManifest=JSON.parse(fs.readFileSync(path.join(f.root,'money-migration-tasks',task.taskId,'manifest.json'),'utf8'));
  assert(!preparationManifest.reconciliationConfirmation?.confirmed,'System preparation must not invent an administrator reconciliation approval');
  await page.evaluate(task=>nativeDesktopAPI.moneyMigrationHandoff({taskId:task.taskId,taskRevision:task.taskRevision}),task);
  await waitFor(()=>child.exitCode!==null);await browser.close().catch(()=>{});browser=null;
  await connect(/money-maintenance.html/);
  await page.locator('#login input[name=username]').fill('admin');await page.locator('#login input[name=password]').fill('admin123');await page.locator('#login button').click();await page.locator('#workspace').waitFor({state:'visible'});
  const maintenancePid=await observeOwnedPid(browser);
  await page.locator('#confirmed').check();await page.getByRole('button',{name:'确认升级并启用',exact:true}).click();
  await waitFor(()=>f.readTable('money_migration_control')[0]?.stage==='active');
  await waitFor(()=>!processExists(maintenancePid));await browser.close().catch(()=>{});browser=null;
  await connect(/renderer\/index.html/);
  await page.locator('#loginUsername').fill('admin');await page.locator('#loginPassword').fill('admin123');await page.locator('#loginForm button[type=submit]').click();await page.locator('#loginOverlay').waitFor({state:'detached'});
  assert.equal(await page.evaluate(()=>state.data.settings.amountFormatVersion),2);
  const activation=f.readTable('audit_log').filter(row=>row.action==='金额格式升级启用').at(-1);
  assert(activation,'Activation must have its own business audit');const activationDetail=JSON.parse(activation.payload_json).detail;
  assert.equal(activationDetail.compatibilityPreparation.policyVersion,1);assert.equal(activationDetail.compatibilityPreparation.summaryHash,task.compatibilityPreparation.summaryHash);
  await page.screenshot({path:path.join(f.root,'handoff-new-version.png')});
  assert(!fs.existsSync(path.join(f.root,'money-maintenance-session.json')));
  assert.deepEqual(failures,[]);
})().catch(async error=>{testFailure=error.stack;console.error(error.stack);process.exitCode=1;if(page)console.error(await page.locator('body').innerText().catch(()=>''));if(f)console.error('Evidence:',f.root);})
.finally(async()=>{
  const lifecycle={kind:'actual-money-maintenance-relaunch-cleanup',engine:nativeMode?'native':'builtin',ownedPids,error:testFailure,passed:false};
  try{await closeCurrentApplication();lifecycle.closed=true;}catch(error){
    lifecycle.closeError=error.stack;process.exitCode=1;
    forceCleanupOwnedRoots(lifecycle);
  }
  await browser?.close().catch(()=>{});
  if(child&&child.exitCode===null){child.kill('SIGKILL');lifecycle.originalChildForced=true;process.exitCode=1;}
  lifecycle.remainingPids=ownedPids.filter(processExists);
  lifecycle.passed=!testFailure&&!lifecycle.closeError&&!lifecycle.originalChildForced&&!lifecycle.remainingPids.length&&failures.length===0;
  const lifecycleFile=f?path.join(f.root,'handoff-lifecycle.json'):path.join(watchdogRoot,'result.json');
  fs.writeFileSync(lifecycleFile,JSON.stringify(lifecycle,null,2)+'\n');fs.writeSync(1,'MONEY_HANDOFF_LIFECYCLE_RESULT '+lifecycleFile+'\n');
  if(lifecycle.passed)console.log('MONEY_MAINTENANCE_HANDOFF_PASS',f.root);else process.exitCode=1;
  clearTimeout(completionTimer);
});
