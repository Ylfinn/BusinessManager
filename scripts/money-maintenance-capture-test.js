'use strict';

// Focused schema-18 capture regression. Real application code, private fixtures,
// and a separate supervisor event loop; these deadlines are test watchdogs,
// never replacements for production performance or release acceptance budgets.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn,spawnSync}=require('node:child_process');
const CASE_TIMEOUT_MS=60000,SUITE_TIMEOUT_MS=180000,TERMINATION_GRACE_MS=5000,MAX_LOG_BYTES=1024*1024;
const EVIDENCE_PREFIX='business-manager-maintenance-capture-';
const SOURCE_FILES=['src/money-maintenance-controller.js','src/store.js','src/store/money-replacement.js',
  'src/store/money-migration-tasks.js','src/store/money-migration-task-files.js','src/store/backup-native.js',
  'src/store/backup-stream.js','src/store/shutdown-checkpoint.js','src/store/database-maintenance-lease.js',
  'src/store/maintenance-sqlite.js','src/store/money-replacement-validation.js','src/store/money-maintenance.js',
  'src/store/money-candidate.js','src/store/money-candidate-worker.js','src/store/pricing-upgrade.js',
  'src/store/business-backup.js','src/store/table-inventory.json','src/shared/update-data-contract.js',
  'src/shared/money-contract.js','src/money-launcher-client.js','launcher-src/launcher.js',
  'database/schema.sql','database/schema-v2.sql','scripts/fixtures/money-v2-runtime.cjs','scripts/test-paths.js'];
const COMMON_CHECKS=['engine','schema18-source','persisted-mode','capture-mode','exclusive-lease','source-stable','fixture-cleanup'];
function casesFor(native){return ['object-normal','file-normal','object-newer-payment','file-newer-payment',
  ...(native?['file-after-capture-wal','file-during-checkpoint-primary']:[])];}
function requiredChecks(name){return [...COMMON_CHECKS,...(name.endsWith('-normal')
  ?['same-source-hash','health-pending','active','schema19','original-fields','original-money']
  :['installation-rejected','no-replacement','newer-state-preserved',
    name.endsWith('-newer-payment')?'strict-source-hash':name==='file-after-capture-wal'?'nonempty-wal-rejected':'primary-change-fence'])];}
function repositoryRoot(){
  for(const start of [__dirname,process.cwd()]){let current=path.resolve(start);for(;;){
    if(fs.existsSync(path.join(current,'src/store.js'))&&fs.existsSync(path.join(current,'scripts/fixtures/money-v2-runtime.cjs')))return current;
    const parent=path.dirname(current);if(parent===current)break;current=parent;
  }}throw new Error('Run this regression inside its BusinessManager repository.');
}
function sourceHashes(repository){return {...Object.fromEntries(SOURCE_FILES.map(name=>[name,
  crypto.createHash('sha256').update(fs.readFileSync(path.join(repository,name))).digest('hex')])),
  testScript:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex')};}
function ownedTemporaryDirectory(directory,prefix){
  const resolved=fs.realpathSync(path.resolve(directory)),relative=path.relative(fs.realpathSync(os.tmpdir()),resolved);
  assert(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative),'Only owned temporary directories are allowed.');
  assert(relative.split(path.sep)[0].startsWith(prefix),'Unexpected temporary fixture prefix.');return resolved;
}
function sidecars(file){return Object.fromEntries(['-wal','-shm','-journal'].map(suffix=>[suffix,
  fs.existsSync(file+suffix)?fs.statSync(file+suffix).size:null]));}
function liveState(file){
  const hasWal=fs.existsSync(file+'-wal')&&fs.statSync(file+'-wal').size>0;
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(hasWal?file:require('node:url').pathToFileURL(file).href+'?immutable=1',{readOnly:true});
  try{const row=db.prepare('SELECT paid_amount,payload_json FROM sales_order ORDER BY id LIMIT 1').get();
    return {paidMinor:row.paid_amount,note:JSON.parse(row.payload_json).captureRegressionNote||null,
      revision:db.prepare('SELECT revision FROM dashboard_revision WHERE id=1').get().revision};
  }finally{db.close();}
}
function sanitizedEnvironment(native){
  const environment={...process.env};
  for(const name of ['BUSINESS_MANAGER_RELEASE_CONFIG','BUSINESS_MANAGER_USER_DATA','BUSINESS_MANAGER_UPDATE_ROOT',
    'BUSINESS_MANAGER_UPDATE_PENDING','BUSINESS_MANAGER_CAPTURE_MODE_PROBE','BUSINESS_MANAGER_REVIEW_SOURCE_ROOT',
    'BUSINESS_MANAGER_REPOSITORY','BUSINESS_MANAGER_TEST_REPO'])delete environment[name];
  if(native||process.versions.electron)environment.ELECTRON_RUN_AS_NODE='1';else delete environment.ELECTRON_RUN_AS_NODE;
  return environment;
}
function stopOwnedProcess(child){
  if(!Number.isSafeInteger(child.pid)||child.pid<=0||child.exitCode!==null||child.signalCode!==null)return {attempted:false};
  if(process.platform==='win32'){
    const result=spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],
      {windowsHide:true,encoding:'utf8',timeout:5000,maxBuffer:8192});
    return {attempted:true,code:result.status,error:result.error?.message||null};
  }
  try{process.kill(-child.pid,'SIGKILL');return {attempted:true,code:0};}
  catch(error){return {attempted:true,error:error.message};}
}
function validatePassedCase(report,name,native,expectedSources){
  assert.equal(report.caseName,name);assert.equal(report.native,native);
  assert.equal(report.passed,true);assert.equal(report.assertionsComplete,true);
  assert(Array.isArray(report.checks)&&report.checks.length>0);
  for(const required of requiredChecks(name))assert(report.checks.includes(required),'Missing completed assertion: '+required);
  assert.deepEqual(report.sourceHashesBefore,expectedSources);assert.deepEqual(report.sourceHashesAfter,expectedSources);
  assert.equal(report.sourceStable,true);assert.equal(report.acceptanceEvidence,false);
}
function runCaseProcess({repository,caseName,native,evidenceRoot,expectedSources,signal,
  caseTimeoutMs=CASE_TIMEOUT_MS,script=__filename,executable=null}){
  ownedTemporaryDirectory(evidenceRoot,EVIDENCE_PREFIX);
  executable||=native?require(path.join(repository,'vendor/test-runner/node_modules/electron')):process.execPath;
  const reportPath=path.join(evidenceRoot,caseName+'.json'),logPath=path.join(evidenceRoot,caseName+'.log');
  assert(!fs.existsSync(reportPath)&&!fs.existsSync(logPath),'Never overwrite previous case evidence.');
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,[script,'--capture-child','--case='+caseName,'--evidence='+evidenceRoot,...(native?['--native']:[])],
      {cwd:repository,env:sanitizedEnvironment(native),windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe','ipc']});
    let settled=false,message=null,output=[],loggedBytes=0,bytes=0,failure=null,termination=null,graceTimer;
    const finish=(error,result)=>{
      if(settled)return;settled=true;clearTimeout(timer);clearTimeout(graceTimer);signal?.removeEventListener('abort',abort);
      try{fs.writeFileSync(logPath,Buffer.concat(output,loggedBytes),{flag:'wx',mode:0o600});}catch(loggingError){error||=loggingError;}
      error?reject(Object.assign(error,{caseName,reportPath,termination})):resolve(result);
    };
    const stop=reason=>{
      if(failure||settled)return;failure=reason;termination=stopOwnedProcess(child);
      graceTimer=setTimeout(()=>{
        child.stdout.destroy();child.stderr.destroy();if(child.connected)child.disconnect();child.unref();
        finish(Object.assign(failure,{terminationUnconfirmed:true}));
      },TERMINATION_GRACE_MS);
    };
    const abort=()=>stop(signal.reason instanceof Error?signal.reason:new Error('Capture suite watchdog expired.'));
    const timer=setTimeout(()=>stop(Object.assign(new Error('Capture case watchdog expired.'),{code:'MONEY_CAPTURE_CASE_TIMEOUT'})),caseTimeoutMs);
    const capture=chunk=>{bytes+=chunk.length;const retained=chunk.subarray(0,Math.max(0,MAX_LOG_BYTES-loggedBytes));
      if(retained.length){output.push(retained);loggedBytes+=retained.length;}
      if(bytes>MAX_LOG_BYTES)stop(Object.assign(new Error('Capture child exceeded the bounded log size.'),{code:'MONEY_CAPTURE_LOG_LIMIT'}));};
    child.stdout.on('data',capture);child.stderr.on('data',capture);
    child.on('message',value=>{
      if(message||!value||value.type!=='capture-case-complete'||value.caseName!==caseName||value.assertionsComplete!==true||!Number.isSafeInteger(value.checkCount)||value.checkCount<=0){
        stop(Object.assign(new Error('Capture child returned invalid or duplicate completion evidence.'),{code:'MONEY_CAPTURE_COMPLETION_INVALID'}));return;
      }message=value;
    });
    child.once('error',error=>finish(error));
    child.once('close',(code,childSignal)=>{
      if(settled)return;if(failure){finish(failure);return;}
      try{
        assert.equal(code,0,'Capture child failed or did not terminate normally: '+String(childSignal));
        assert(message,'Exit 0 without completed assertions must fail.');
        assert(fs.statSync(reportPath).size<=256*1024,'Capture case report exceeds the bounded evidence size.');
        const report=JSON.parse(fs.readFileSync(reportPath,'utf8'));
        validatePassedCase(report,caseName,native,expectedSources);assert.equal(message.checkCount,report.checks.length);
        finish(null,report);
      }catch(error){finish(error);}
    });
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  });
}

async function runWorker({repository,caseName,native,evidenceRoot}){
  evidenceRoot=ownedTemporaryDirectory(evidenceRoot,EVIDENCE_PREFIX);assert(casesFor(native).includes(caseName));
  if(native)assert(process.versions.electron,'Native fixture must use the project Electron in Node mode.');
  const checks=[],record={caseName,native,acceptanceEvidence:false,startedAt:new Date().toISOString(),
    sourceHashesBefore:sourceHashes(repository),checks,assertionsComplete:false,passed:false};
  const check=(name,action)=>{action();checks.push(name);};let fixture,controller;
  try{
    const config=path.join(evidenceRoot,caseName+'-release.json');
    fs.writeFileSync(config,JSON.stringify({dataContract:require(path.join(repository,'src/shared/update-data-contract')).contractForMode('v2'),
      cloud:{required:false,apiBaseUrl:'',dashboardEnabled:false},updates:{enabled:false}}),{flag:'wx',mode:0o600});
    process.env.BUSINESS_MANAGER_RELEASE_CONFIG=config;
    fixture=await require(path.join(repository,'scripts/fixtures/money-v2-runtime.cjs')).createMoneyV2RuntimeFixture({currency:'USD',native,schemaVersion:18});
    record.fixtureRoot=ownedTemporaryDirectory(fixture.root,'business-manager-money-v2-runtime-');
    const store=fixture.store,actor={actor:'admin',actorId:1},action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
    check('engine',()=>assert.equal(store.databaseEngineStatus().active,native?'native':'sqljs'));
    const category=await action('desktop-goods-category-save',{name:'Capture regression'});
    await action('desktop-sales-rep-save',{name:'Capture rep',baseSalary:'120.35',commissionRate:0.05});
    await action('desktop-customer-save',{name:'Capture buyer',salesRep:'Capture rep',returnBalance:'0',commissionBalance:'0'});
    const goods=await action('desktop-goods-save',{categoryId:category.id,name:'Capture item',size:'8',color:'NATURE',originalPrice:'12.34',stock:100,customerCommissionRate:0.05});
    const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Capture buyer',items:[{goodsId:goods.id,quantity:3}]})).order;
    await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'12.34',collection:true});
    const fileMode=caseName.startsWith('file-'),newPayment=caseName.endsWith('-newer-payment'),walRace=caseName==='file-after-capture-wal',checkpointRace=caseName==='file-during-checkpoint-primary';
    const source=await store.captureMoneyMigrationSource({fileMode});
    check('schema18-source',()=>assert.equal(source.sourceSchemaVersion,18));
    const originals=Object.fromEntries(['sales_order','sales_order_item','order_payment','customer','goods','business_no_counter','customer_commission_ledger'].map(table=>[table,fixture.readTable(table)]));
    const tasksRoot=path.join(fixture.root,'money-migration-tasks'),tasks=require(path.join(repository,'src/store/money-migration-tasks')).createMoneyMigrationTasks(tasksRoot);
    let task=await tasks.create(source,{actorId:1,assertContext:()=>{}});task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext:()=>{}});
    assert(task.candidateReady);assert.equal(task.targetSchemaVersion,19);
    const directory=path.join(tasksRoot,task.taskId),manifest=JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8'));
    check('persisted-mode',()=>assert.equal(manifest.version,fileMode?2:1));
    if(newPayment)await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'1.00',collection:true});
    let captured=null,checkpointCalls=0,checkpointInjected=false;
    const originalCapture=store.captureMoneyMigrationSource,originalCheckpoint=store.checkpointDatabaseForShutdown;
    const physicalNote=note=>{
      const Backend=require(path.join(repository,'vendor/native-sqlite/node_modules/better-sqlite3')),writer=new Backend(fixture.file);
      try{writer.exec('BEGIN IMMEDIATE');writer.prepare("UPDATE sales_order SET payload_json=json_set(payload_json,'$.captureRegressionNote',?) WHERE id=?").run(note,order.id);
        writer.prepare('UPDATE dashboard_revision SET revision=revision+1 WHERE id=1').run();writer.exec('COMMIT');}finally{writer.close();}
    };
    store.checkpointDatabaseForShutdown=async options=>{
      checkpointCalls++;
      if(checkpointRace&&captured&&!checkpointInjected){checkpointInjected=true;physicalNote('keep-checkpoint-change');}
      return originalCheckpoint(options);
    };
    store.captureMoneyMigrationSource=async options=>{
      const fresh=await originalCapture(options);captured={fileMode:options.fileMode,lease:Boolean(options.maintenanceLease),hash:fresh.sourceDatabaseHash,revision:fresh.sourceRevision};
      if(walRace){
        const Backend=require(path.join(repository,'vendor/native-sqlite/node_modules/better-sqlite3')),reader=new Backend(fixture.file,{readonly:true});
        try{reader.exec('BEGIN');reader.prepare('SELECT paid_amount FROM sales_order WHERE id=?').get(order.id);physicalNote('keep-capture-change');}finally{reader.close();}
        assert(sidecars(fixture.file)['-wal']>0,'The WAL probe must leave a real committed nonempty WAL.');
      }return fresh;
    };
    const launcher=require(path.join(repository,'src/money-launcher-client')).createMoneyLauncherClient({executable:process.execPath,script:path.join(repository,'launcher-src/launcher.js'),development:true});
    controller=await require(path.join(repository,'src/money-maintenance-controller')).createMoneyMaintenanceController({tasksRoot,databasePath:fixture.file,taskId:task.taskId,store,acknowledge:launcher.acknowledge,checkLauncher:launcher.check});
    await controller.login({username:'admin',password:'admin123'});let installed,error;
    try{installed=await controller.install();}catch(failure){error=failure;}
    check('capture-mode',()=>assert.equal(captured?.fileMode,fileMode));check('exclusive-lease',()=>assert.equal(captured.lease,true));
    record.sourceRevision=source.sourceRevision;record.capture=captured;record.checkpointCalls=checkpointCalls;record.errorCode=error?.code||null;
    if(caseName.endsWith('-normal')){
      check('same-source-hash',()=>assert.equal(captured.hash,source.sourceDatabaseHash));
      check('health-pending',()=>{assert.ifError(error);assert.equal(installed.stage,'health-pending');});
      const activated=await controller.activate();check('active',()=>assert.equal(activated.stage,'active'));
      controller.close();controller=null;const state=await store.loadState();
      check('schema19',()=>assert.equal(state.settings.databaseSchemaVersion,19));
      check('original-fields',()=>{for(const [table,before]of Object.entries(originals)){
        const after=fixture.readTable(table).map((row,index)=>Object.fromEntries(Object.keys(before[index]||row).map(key=>[key,row[key]])));
        assert.deepEqual(after,before,table+' must retain every previous field.');}});
      check('original-money',()=>{const row=fixture.readTable('sales_order')[0];assert.equal(row.order_amount,1234*3);assert.equal(row.paid_amount,1234);});
    }else{
      check('installation-rejected',()=>assert(error,'A changed source must reject installation.'));
      check('no-replacement',()=>assert.equal(fs.existsSync(path.join(directory,'replacement.json')),false));
      record.preserved=liveState(fixture.file);
      check('newer-state-preserved',()=>{assert.equal(record.preserved.revision,source.sourceRevision+1);
        assert.equal(record.preserved.paidMinor,newPayment?1334:1234);
        if(walRace)assert.equal(record.preserved.note,'keep-capture-change');if(checkpointRace)assert.equal(record.preserved.note,'keep-checkpoint-change');});
      if(newPayment)check('strict-source-hash',()=>{assert.equal(error.code,'MONEY_MIGRATION_SOURCE_CHANGED');assert.notEqual(captured.hash,source.sourceDatabaseHash);});
      if(walRace)check('nonempty-wal-rejected',()=>{assert.equal(error.code,'MONEY_MIGRATION_TASK_INVALID');assert.equal(checkpointCalls,1);assert(sidecars(fixture.file)['-wal']>0);});
      if(checkpointRace)check('primary-change-fence',()=>{assert.equal(error.code,'MONEY_MIGRATION_TASK_INVALID');assert.match(error.message,/捕获落盘/);assert.equal(checkpointCalls,2);});
    }
    controller?.close();controller=null;
    // Only this case's newly created fixture is removed. Failed cases are retained.
    const owned=ownedTemporaryDirectory(fixture.root,'business-manager-money-v2-runtime-');
    require(path.join(repository,'scripts/test-paths')).removeDir(owned,{attempts:8,delayMs:100});
    check('fixture-cleanup',()=>assert.equal(fs.existsSync(owned),false));
    record.sourceHashesAfter=sourceHashes(repository);check('source-stable',()=>assert.deepEqual(record.sourceHashesAfter,record.sourceHashesBefore));
    record.sourceStable=true;record.passed=true;record.assertionsComplete=true;
  }catch(error){record.failure={message:error.message,code:error.code,stack:error.stack};process.exitCode=1;}
  finally{
    try{controller?.close();}catch(error){record.passed=false;record.assertionsComplete=false;record.failure={message:error.message,stack:error.stack};process.exitCode=1;}
    record.sourceHashesAfter||=sourceHashes(repository);record.finishedAt=new Date().toISOString();
    fs.writeFileSync(path.join(evidenceRoot,caseName+'.json'),JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600});
  }
  if(!record.passed){console.error(record.failure?.stack||'Capture assertions failed.');if(process.connected)process.disconnect();return;}
  assert(process.send&&process.connected,'Case completion requires the supervisor channel.');
  await new Promise((resolve,reject)=>process.send({type:'capture-case-complete',caseName,assertionsComplete:true,checkCount:checks.length},error=>error?reject(error):resolve()));
  console.log('CAPTURE_CASE_PASS '+caseName);if(process.connected)process.disconnect();
}
async function runSuite(repository,native){
  const evidenceRoot=fs.mkdtempSync(path.join(os.tmpdir(),EVIDENCE_PREFIX)),before=sourceHashes(repository),aborter=new AbortController();
  const record={kind:'money-maintenance-capture-regression',native,evidenceRoot,startedAt:new Date().toISOString(),sourceHashesBefore:before,cases:[],passed:false,
    acceptanceEvidence:false,watchdogs:{caseMs:CASE_TIMEOUT_MS,suiteMs:SUITE_TIMEOUT_MS},hashingIsNotReadCoverage:true};
  const timer=setTimeout(()=>aborter.abort(Object.assign(new Error('Capture suite watchdog expired.'),{code:'MONEY_CAPTURE_SUITE_TIMEOUT'})),SUITE_TIMEOUT_MS);
  try{
    for(const caseName of casesFor(native)){
      if(aborter.signal.aborted)throw aborter.signal.reason;
      const result=await runCaseProcess({repository,caseName,native,evidenceRoot,expectedSources:before,signal:aborter.signal});
      record.cases.push({caseName,passed:true,checkCount:result.checks.length,report:caseName+'.json'});console.log('CAPTURE_CASE_VERIFIED '+caseName);
    }
    record.sourceHashesAfter=sourceHashes(repository);assert.deepEqual(record.sourceHashesAfter,before);
    assert.equal(record.cases.length,casesFor(native).length);record.passed=true;
  }catch(error){record.failure={message:error.message,code:error.code,caseName:error.caseName,termination:error.termination};process.exitCode=1;}
  finally{clearTimeout(timer);record.sourceHashesAfter||=sourceHashes(repository);record.finishedAt=new Date().toISOString();
    fs.writeFileSync(path.join(evidenceRoot,'suite.json'),JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600});}
  console.log(JSON.stringify({evidenceRoot,native,passed:record.passed,cases:record.cases.length,acceptanceEvidence:false}));
  if(record.passed)console.log('MONEY_MAINTENANCE_CAPTURE_TEST_PASS '+(native?'native':'sqljs'));
}
module.exports={runCaseProcess,sourceHashes,casesFor,requiredChecks,EVIDENCE_PREFIX};
if(require.main===module)(async()=>{
  const args=process.argv.slice(2),native=args.includes('--native'),child=args.includes('--capture-child'),repository=repositoryRoot();
  const allowed=child?arg=>arg==='--native'||arg==='--capture-child'||/^--(case|evidence)=.+$/.test(arg):arg=>arg==='--native';
  assert(args.every(allowed),'Unknown focused-regression argument.');
  if(child){const value=name=>args.find(arg=>arg.startsWith('--'+name+'='))?.slice(name.length+3);
    await runWorker({repository,caseName:value('case'),native,evidenceRoot:value('evidence')});
  }else await runSuite(repository,native);
})().catch(error=>{console.error(error.stack);process.exitCode=1;if(process.connected)process.disconnect();});
