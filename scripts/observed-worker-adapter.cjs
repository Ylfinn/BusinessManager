'use strict';
// Current production source is delegated unchanged; observations and bounded fault/delay controls are fixture-only.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),fixture=require('./store-source-fixture.cjs');
const driverPath=path.join(fixture.repository,'src/store/sqlite-driver.js'),originalLoad=Module._load,proxies=new WeakMap(),owners=new WeakMap();let fixtureEnvironment;
const control=()=>fixtureEnvironment?.reviewControlFile?JSON.parse(fs.readFileSync(fixtureEnvironment.reviewControlFile,'utf8')):{};
function append(value){if(fixtureEnvironment?.reviewBackupLog)fs.appendFileSync(fixtureEnvironment.reviewBackupLog,JSON.stringify(value)+'\n');}
function selected(file){return ['customer-funds','history-repair'].includes(path.basename(path.dirname(file)));}
async function pauseBackup(readonly){const config=control();if(readonly&&config.backupDelayMs)await new Promise(resolve=>setTimeout(resolve,config.backupDelayMs));}
Module._load=function(name,parent,isMain){
 let target;try{target=Module._resolveFilename(name,parent,isMain);}catch{return originalLoad.call(this,name,parent,isMain);}
 const actual=originalLoad.call(this,name,parent,isMain);
 if(target==='node:sqlite')return {...actual,async backup(source,file,...options){
  if(!selected(file))return actual.backup(source,file,...options);
  const owner=owners.get(source),readonly=owner?.readonly===true;append({phase:'backup-enter',api:'node:sqlite.backup',file,readonly,inTransaction:source.isTransaction??owner?.instance.inTransaction??false,driver:'node:sqlite',constructorName:source.constructor.name,ownerObserved:!!owner,at:Date.now()});await pauseBackup(readonly);
  try{const result=await actual.backup(source,file,...options);append({phase:'backup-return',api:'node:sqlite.backup',file,result:result??null,fileExists:fs.existsSync(file),driver:'node:sqlite',at:Date.now()});return result;}catch(error){append({phase:'backup-error',api:'node:sqlite.backup',file,code:error.code,message:error.message,driver:'node:sqlite',at:Date.now()});throw error;}
 }};
 if(target!==driverPath)return actual;
 return {...actual,getNativeDatabase(...args){
  const Database=actual.getNativeDatabase(...args);if(!Database)return Database;
  if(!proxies.has(Database)){
   const backup=Database.prototype.backup,prepare=Database.prototype.prepare;
   Database.prototype.backup=async function(file,options){
    if(!selected(file))return backup.call(this,file,options);
    const driver=actual.nativeDriverStatus().driver,readonly=this.readonly===true;
    // Builtin SDK backup itself is observed separately; avoid adding the delay twice.
    if(driver==='node:sqlite')return backup.call(this,file,options);
    append({phase:'backup-enter',api:'better-sqlite3.backup',file,readonly,inTransaction:this.inTransaction,driver,constructorName:this.constructor.name,at:Date.now()});await pauseBackup(readonly);
    try{const result=await backup.call(this,file,options);append({phase:'backup-return',api:'better-sqlite3.backup',file,result:result??null,fileExists:fs.existsSync(file),driver,at:Date.now()});return result;}catch(error){append({phase:'backup-error',api:'better-sqlite3.backup',file,code:error.code,message:error.message,driver,at:Date.now()});throw error;}
   };
   Database.prototype.prepare=function(sql,...rest){
    const statement=prepare.call(this,sql,...rest);if(!String(sql).includes("UPDATE historical_repair SET status='applied'"))return statement;
    return new Proxy(statement,{get(target,key){const value=Reflect.get(target,key,target);if(typeof value!=='function')return value;return function(...args){if(key==='run'&&control().failRepairAfterStaging===true){append({phase:'repair-staged-fault'});throw Object.assign(new Error('Controlled repair failure after relation and audit staging'),{code:'TEST_REPAIR_STAGED_FAILURE'});}return value.apply(target,args);};}});
   };
   proxies.set(Database,new Proxy(Database,{construct(target,args,newTarget){const instance=Reflect.construct(target,args,newTarget),record={instance,readonly:instance.readonly===true};owners.set(instance,record);if(instance.db)owners.set(instance.db,record);return instance;}}));
  }
  return proxies.get(Database);
 }};
};
const actual=require(path.join(fixture.repository,'src/store/worker-adapter.js'));
module.exports={async createStoreWorkerAdapter(options){fixtureEnvironment=options.environment;const adapter=await actual.createStoreWorkerAdapter(options);return {...adapter,async initialize(){const result=await adapter.initialize();append({phase:'worker-initialized',role:options.role,driver:require(driverPath).nativeDriverStatus().driver});return result;},async execute(request){const config=control(),selected=config.pauseBeforeExecuteMode==='preview'&&request.method==='mutateCustomerFundsInDatabase'&&request.args[2]?.preview===true||config.pauseBeforeExecuteMode==='ordinary'&&request.method==='mutateActionInDatabase'&&request.args[0]==='desktop-customer-save';if(selected){append({phase:'controlled-before-execute-pause',method:request.method,mode:config.pauseBeforeExecuteMode});await new Promise(resolve=>setTimeout(resolve,config.pauseBeforeExecuteMs||6200));}const delegated=typeof request.reportProgress==='function'?{...request,reportProgress(value){append({phase:'source-progress',value});request.reportProgress(value);}}:request;return adapter.execute(delegated);}};}};
