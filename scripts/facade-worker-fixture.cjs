'use strict';
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),assert=require('node:assert/strict'),fixture=require('./store-source-fixture.cjs');
async function createFixture({engine='builtin',money2=true,adapterModule=path.join(__dirname,'observed-worker-adapter.cjs'),initialControl={}}={}){
 const repository=fixture.repository,directory=fixture.fixtureDirectory('worker-'+engine),dataRoot=path.join(directory,'data');fs.mkdirSync(dataRoot);
 Object.assign(process.env,{BUSINESS_MANAGER_USER_DATA:dataRoot,BUSINESS_MANAGER_ALLOW_TEST_FIXTURES:'1',BUSINESS_MANAGER_NEW_LEDGER_V2:money2?'1':'0',BUSINESS_MANAGER_DISABLE_NATIVE_SQLITE:'0',BUSINESS_MANAGER_FORCE_BUILTIN_SQLITE:engine==='builtin'?'1':'0',BUSINESS_MANAGER_DISABLE_AI_AUTOMATION:'1'});delete process.env.BUSINESS_MANAGER_PACKAGE_PROBE;
 const release=path.join(directory,'release.json');fs.writeFileSync(release,JSON.stringify({dataContract:require(path.join(repository,'src/shared/update-data-contract.js')).contractForMode(money2?'v2':'bridge')}));process.env.BUSINESS_MANAGER_RELEASE_CONFIG=release;
 const sourcePath=path.join(repository,'src/store.js'),sourceSha256=fixture.hash(fs.readFileSync(sourcePath)),backupLog=path.join(directory,'backup-events.jsonl'),controlFile=path.join(directory,'control.json');fs.writeFileSync(backupLog,'');fs.writeFileSync(controlFile,JSON.stringify(initialControl));
 const app={isPackaged:false,getVersion:()=> '0.0.0-test',getAppPath:()=>repository,getPath:name=>name==='userData'?dataRoot:directory},originalLoad=Module._load,pools=[],requests=[],progress=[];
 Module._load=function(name,parent,...rest){
  if(name==='electron')return {app};const actual=originalLoad.call(this,name,parent,...rest);
  if(name==='./worker-pool'&&parent?.filename===path.join(repository,'src/store/desktop-store.js'))return {...actual,createStoreWorkerPool(options){
   const pool=actual.createStoreWorkerPool({...options,adapterModule,environment:{...options.environment,reviewControlFile:controlFile,reviewBackupLog:backupLog}}),request=pool.request.bind(pool);
   pool.request=(method,args,options={})=>{requests.push({method,action:typeof args[0]==='string'?args[0]:undefined,preview:args[2]?.preview===true,timeoutMs:options.timeoutMs??pool.configuration.requestTimeoutMs,background:options.background===true,progressForwarded:typeof options.onProgress==='function'});return request(method,args,options);};pools.push(pool);return pool;
  }};
  return actual;
 };
 const store=require(path.join(repository,'src/store/desktop-store.js')),file=path.join(dataRoot,'business-manager.sqlite'),DatabaseSync=require('node:sqlite').DatabaseSync,actor={actor:'admin',actorUsername:'admin',actorId:1};
 const context=()=>({system:true,actorKey:'focused-fixture',sessionGeneration:'private-fixture',assertCurrent(){},onProgress:value=>progress.push(value)});
 const invokeWithProgress=(onProgress,method,...args)=>store.withStoreRequestContext({...context(),onProgress:value=>{progress.push(value);onProgress(value);}},()=>store[method](...args));
 const invoke=(method,...args)=>store.withStoreRequestContext(context(),()=>store[method](...args)),mutate=(action,payload)=>invoke('mutateActionInDatabase',action,{...payload,...actor});
 const rows=(sql,params=[])=>{const db=new DatabaseSync(file,{readOnly:true});try{return db.prepare(sql).all(...params).map(row=>({...row}));}finally{db.close();}};
 const books=(tables=['customer_fund_source','customer_fund_opening','customer_fund_movement','finance_transaction','customer_receipt','audit_log','business_no_counter','local_mutation_receipt','dashboard_revision','customer'])=>Object.fromEntries(tables.map(table=>{const values=rows('SELECT * FROM '+table+' ORDER BY rowid');return [table,{count:values.length,sha256:fixture.hash(JSON.stringify(values))}];}));
 const backupEvents=()=>fs.readFileSync(backupLog,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
 async function close(){try{await store.closeStoreWorkers({timeoutMs:15000});}finally{Module._load=originalLoad;}}
 try{store.configureDesktopStore({onRuntimeState(){}});await store.startStoreWorkers();const runtime=await invoke('queryRuntimeState');assert.equal(runtime.settings.amountFormatVersion ?? 1,money2?2:1);const events=backupEvents();assert(events.some(row=>row.phase==='worker-initialized'&&row.role==='writer'&&row.driver===(engine==='native'?'better-sqlite3':'node:sqlite')),'Actual worker driver must match the requested engine.');return {directory,dataRoot,file,engine,store,actor,pools,requests,progress,invoke,invokeWithProgress,mutate,rows,books,backupEvents,controlFile,sourcePath,sourceSha256,runtime,close,assertSourcePreserved(){assert.equal(fixture.hash(fs.readFileSync(sourcePath)),sourceSha256);}};}
 catch(error){await close();throw error;}
}
module.exports={createFixture};
