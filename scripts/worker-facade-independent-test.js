'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),Module=require('node:module');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const result=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(result.status??1);}
const repository=path.resolve(__dirname,'..'),root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-facade-review-')),dataRoot=path.join(root,'data');fs.mkdirSync(dataRoot);
process.env.BUSINESS_MANAGER_USER_DATA=dataRoot;process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES='1';process.env.BUSINESS_MANAGER_NEW_LEDGER_V2='1';process.env.BUSINESS_MANAGER_DISABLE_AI_AUTOMATION='1';
if(process.argv.includes('--builtin'))process.env.BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE='1';
const config=path.join(root,'release.json');fs.writeFileSync(config,JSON.stringify({dataContract:require('../src/shared/update-data-contract').contractForMode('v2')}));process.env.BUSINESS_MANAGER_RELEASE_CONFIG=config;
const {DatabaseSync}=require('node:sqlite');
const outputDirectory=require('./test-evidence-path').validationPath('business');fs.mkdirSync(outputDirectory,{recursive:true});
const evidencePath=path.join(outputDirectory,`worker-facade-${native?'native':'builtin'}-${Date.now().toString(36)}.json`);
const inspected=['src/store/desktop-store.js','src/store/operation-journal.js','src/store/worker-adapter.js','src/store/worker-pool.js','src/store/worker-runtime.js','src/store/worker-control.js','src/store/rpc-protocol.js','src/store/maintenance-sqlite.js','src/store/sqlite-driver.js','src/store/runtime-environment.js','src/store.js','src/main.js'];
const hashes=()=>Object.fromEntries(inspected.map(file=>[file,crypto.createHash('sha256').update(fs.readFileSync(path.join(repository,file))).digest('hex')]));
const evidence={startedAt:new Date().toISOString(),kind:'independent-real-store-facade-fault-timing',root,beforeHashes:hashes(),observations:[]};
const controlPath=path.join(root,'fault.json'),markerPath=path.join(root,'fault-marker.json');
const pools=[];
const app={isPackaged:false,getVersion:()=> '0.0.0-independent',getAppPath:()=>repository,getPath:name=>name==='userData'?dataRoot:name==='temp'?root:name==='appData'?root:os.homedir()};
const oldLoad=Module._load;
Module._load=function(name,parent,...rest){
  if(name==='electron')return {app};
  const loaded=oldLoad.call(this,name,parent,...rest);
  if(name==='./worker-pool' && parent?.filename===path.join(repository,'src/store/desktop-store.js'))return {...loaded,createStoreWorkerPool(options){
    const pool=loaded.createStoreWorkerPool({...options,adapterModule:path.join(repository,'scripts/fixtures/independent-store-fault-adapter.cjs'),environment:{...options.environment,reviewControlDirectory:root}});
    const request=pool.request.bind(pool);
    pool.request=(method,args,options={})=>{
      let fault;if(fs.existsSync(controlPath))fault=JSON.parse(fs.readFileSync(controlPath,'utf8'));
      return request(method,args,{...options,...(fault?.method===method && fault.mode==='delay-after-commit'?{timeoutMs:10000}:{})});
    };
    pools.push(pool);return pool;
  }};
  return loaded;
};
const store=require('../src/store/desktop-store');
let valid=true,sessionGeneration='independent-session-1';
const actor={actor:'admin',actorUsername:'admin',actorId:1};
const context=()=>({system:true,actorKey:'independent-facade',sessionGeneration,assertCurrent(){if(!valid)throw Object.assign(Error('Review session revoked'),{code:'SESSION_EXPIRED',status:401});}});
const invoke=(method,...args)=>store.withStoreRequestContext(context(),()=>store[method](...args));
const mutate=(action,payload)=>invoke('mutateActionInDatabase',action,{...payload,...actor});
const journal=()=>require('../src/store/operation-journal').createOperationJournal(dataRoot);
function sqlRows(sql,params=[]){const db=new DatabaseSync(path.join(dataRoot,'business-manager.sqlite'),{readOnly:true});try{return db.prepare(sql).all(...params).map(row=>({...row}));}finally{db.close();}}
function totals(){return {cash:sqlRows('SELECT COALESCE(SUM(cash_amount),0) AS amount FROM order_payment')[0].amount,payments:sqlRows('SELECT COUNT(*) AS count FROM order_payment')[0].count,receipts:sqlRows('SELECT COUNT(*) AS count FROM local_mutation_receipt')[0].count,revision:sqlRows("SELECT value FROM app_meta WHERE key='mutation_revision'")[0].value};}
function fault(mode,method='mutateOrderPaymentInDatabase'){if(fs.existsSync(markerPath))fs.unlinkSync(markerPath);fs.writeFileSync(controlPath,JSON.stringify({mode,method}));}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function save(){evidence.afterHashes=hashes();fs.writeFileSync(evidencePath,JSON.stringify(evidence,null,2)+'\n');}
(async()=>{
  try{
    const recovered=[];store.configureDesktopStore({onRuntimeState(){},onRecoveredOperations:rows=>recovered.push(...rows)});
    await store.startStoreWorkers();
    const initial=await invoke('queryRuntimeState'),currency=initial.configs.find(row=>row.code==='currency_code');
    await mutate('desktop-system-record-save',{...currency,entity:'configs',value:'USD'});
    const setup=await invoke('mutateCustomerCommissionInDatabase','desktop-commission-preset-apply',{mode:'disabled',...actor});
    await invoke('mutateCustomerCommissionInDatabase','desktop-commission-setup-confirm',{versionId:setup.versionId,confirmed:true,...actor});
    const category=await mutate('desktop-goods-category-save',{name:'Facade category'});
    await mutate('desktop-sales-rep-save',{name:'Facade Rep',baseSalary:'0',commissionRate:0});
    await mutate('desktop-customer-save',{name:'Facade Buyer',salesRep:'Facade Rep'});
    const goods=await mutate('desktop-goods-save',{categoryId:category.id,name:'Facade item',size:'8',color:'NATURE',originalPrice:'10.00',stock:100});
    const order=(await invoke('mutateDesktopOrderCreateInDatabase',{customer:'Facade Buyer',items:[{goodsId:goods.id,quantity:10}],...actor})).order;
    const pay=amount=>invoke('mutateOrderPaymentInDatabase',{orderNo:order.orderNo,cashAmount:amount,collection:true,...actor});
    fault('delay-after-commit');const delayedPromise=pay('10.00');delayedPromise.catch(()=>{});
    for(let attempt=0;!fs.existsSync(markerPath)&&attempt<400;attempt++)await pause(5);
    if(!fs.existsSync(markerPath))await delayedPromise;
    assert(fs.existsSync(markerPath),'The real collection must commit before injecting a lost response');
    const pending=[...pools.at(-1).pending.values()].find(entry=>entry.method==='mutateOrderPaymentInDatabase');
    assert(pending);pools.at(-1).cancel(pending,'DB_RPC_TIMEOUT');
    const delayed=await delayedPromise;assert.equal(delayed.paymentRecord.cashAmount,1000);
    assert.equal(totals().cash,1000);assert.equal(totals().payments,1);assert.equal(journal().pending().length,0);assert(recovered.some(row=>row.committed));
    evidence.observations.push({stage:'lost-reply-recovered-without-replay',totals:totals(),marker:JSON.parse(fs.readFileSync(markerPath,'utf8')),poolCount:pools.length});save();
    fault('crash-after-commit');await pay('20.00');assert.equal(totals().cash,3000);assert.equal(totals().payments,2);assert.equal(journal().pending().length,0);
    evidence.observations.push({stage:'writer-exit-after-commit-recovered',totals:totals(),poolCount:pools.length});save();
    const beforeCancel=totals();fault('pause-before-commit');const cancelled=pay('10.00');const rejecting=assert.rejects(cancelled,error=>error.outcome==='not-committed');
    for(let attempt=0;!fs.existsSync(markerPath)&&attempt<400;attempt++)await pause(5);
    assert(fs.existsSync(markerPath),'Real writer must reach the synchronous pre-commit barrier');
    valid=false;store.invalidateStoreRequests(sessionGeneration);await rejecting;assert.deepEqual(totals(),beforeCancel);assert.equal(journal().pending().length,0);
    evidence.observations.push({stage:'synchronous-session-cancel-before-commit',totals:totals(),marker:JSON.parse(fs.readFileSync(markerPath,'utf8'))});save();
    valid=true;sessionGeneration='independent-session-2';
    await store.closeStoreWorkers();await assert.rejects(pay('10.00'),error=>error.code==='DATABASE_MAINTENANCE_BUSY'&&error.outcome==='not-committed');assert.deepEqual(totals(),beforeCancel);
    const lease=require('../src/store/database-maintenance-lease').acquireDatabaseLease(path.join(dataRoot,'business-manager.sqlite'),{exclusive:true});lease.close();
    evidence.observations.push({stage:'closed-facade-does-not-fall-back-to-main'});await store.startStoreWorkers();
    // A post-commit reader failure must never be reported as an uncommitted
    // collection. The SQL receipt, not the refresh result, is commit truth.
    fault('crash-reader-refresh','queryRuntimeState');let refreshError,refreshResult;
    try{refreshResult=await pay('5.00');}catch(error){refreshError={code:error.code,message:error.message,outcome:error.outcome,operationId:error.operationId};}
    assert.equal(totals().cash,3500);assert.equal(totals().payments,3);
    evidence.observations.push({stage:'post-commit-runtime-refresh-failure',error:refreshError,resultReceived:Boolean(refreshResult),totals:totals(),pendingTickets:journal().pending().length});save();
    if(refreshError)assert.equal(refreshError.outcome,'committed','A failed runtime refresh must not relabel a committed payment as not-committed');
    // Windows can reject unlink while another local process has the ticket
    // open without delete sharing. Fail exactly that cleanup, after the actual
    // SQLite commit, and preserve the real admission ticket for reconciliation.
    const originalUnlink=fs.unlinkSync;let cleanupError,cleanupResult,cleanupFaults=0;
    fs.unlinkSync=function(filename,...args){
      if(path.dirname(String(filename))===path.join(dataRoot,'.database-operations')&&String(filename).endsWith('.json')&&cleanupFaults++===0){
        throw Object.assign(Error('Independent injected ticket deletion sharing violation'),{code:'EBUSY',syscall:'unlink',path:String(filename)});
      }
      return originalUnlink.call(this,filename,...args);
    };
    try{cleanupResult=await pay('1.00');}catch(error){cleanupError={code:error.code,message:error.message,outcome:error.outcome,operationId:error.operationId};}
    finally{fs.unlinkSync=originalUnlink;}
    assert.equal(cleanupFaults,1);assert.equal(totals().cash,3600);assert.equal(totals().payments,4);
    evidence.observations.push({stage:'post-commit-ticket-cleanup-failure',error:cleanupError,resultReceived:Boolean(cleanupResult),totals:totals(),pendingTickets:journal().pending().length});save();
    if(cleanupError)assert.equal(cleanupError.outcome,'committed','Failed admission-ticket cleanup must preserve the committed payment outcome');
    await store.closeStoreWorkers();await store.startStoreWorkers();
    assert.equal(totals().cash,3600);assert.equal(totals().payments,4);assert.equal(journal().pending().length,0);
    await store.closeStoreWorkers();
    const badTicket={id:crypto.randomUUID(),method:'mutateOrderPaymentInDatabase',actorKey:'independent-facade',generation:'previous-unresolved-generation',fingerprint:'a'.repeat(64),appVersion:'review'};
    journal().prepare(badTicket);
    await assert.rejects(store.startStoreWorkers(),error=>error.code==='DB_LEDGER_GENERATION_CHANGED');
    let repeatedStartError;try{await store.startStoreWorkers();}catch(error){repeatedStartError={code:error.code,message:error.message};}
    assert(['DB_LEDGER_GENERATION_CHANGED','DB_WRITER_RECOVERY_REQUIRED'].includes(repeatedStartError?.code),'A retry must remain fenced by unresolved foreign-generation tickets');
    const blockedTotals=totals();let blockedWriteError;
    await assert.rejects(pay('10.00'),error=>{blockedWriteError={code:error.code,outcome:error.outcome};return error.code==='DATABASE_MAINTENANCE_BUSY'&&error.outcome==='not-committed';});
    assert.deepEqual(totals(),blockedTotals,'An unresolved startup ticket must block ordinary financial writes');
    assert.deepEqual(journal().pending().map(ticket=>ticket.id),[badTicket.id],'The unresolved ticket must remain for maintenance reconciliation');
    evidence.observations.push({stage:'foreign-generation-ticket-repeated-start',error:repeatedStartError,blockedWriteError,totals:totals(),workerStatus:store.storeWorkerStatus(),pending:journal().pending().length});save();
    evidence.passed=true;
  }catch(error){evidence.passed=false;evidence.error={code:error.code,message:error.message,stack:error.stack};throw error;}
  finally{await store.closeStoreWorkers({timeoutMs:15000}).catch(error=>{evidence.closeError={code:error.code,message:error.message};});Module._load=oldLoad;evidence.completedAt=new Date().toISOString();save();console.log('Evidence:',evidencePath,root);}
  console.log('WORKER_FACADE_INDEPENDENT_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
