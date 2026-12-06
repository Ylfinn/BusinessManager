'use strict';
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const electron=require('electron'),{app,dialog,shell}=electron;
const repository=path.resolve(__dirname,'../..'),root=process.env.BUSINESS_MANAGER_PARENT_REVIEW_ROOT;
if(!root||!path.isAbsolute(root))throw Error('Independent integration root required');
for(const [key,leaf] of Object.entries({appData:'roaming',userData:'electron',sessionData:'chrome',temp:'temp',documents:'documents',desktop:'desktop',downloads:'downloads',crashDumps:'crashes',logs:'logs'})) {
  const target=path.join(root,leaf);fs.mkdirSync(target,{recursive:true});app.setPath(key,target);
}
app.setAppPath(repository);app.disableHardwareAcceleration();
const review=globalThis.__parentIntegrationReview={previews:[],operations:[],importCalls:0,importReturns:0,progress:[],relaunches:0,holdQuit:false,failPreviewCleanup:0,failReceiptCleanup:false,failReload:false};
review.setExportDirectory=value=>{process.env.BUSINESS_MANAGER_EXPORT_DIR=value;};
const realQuit=app.quit.bind(app);review.finish=()=>{review.holdQuit=false;realQuit();};
app.quit=()=>review.holdQuit?undefined:realQuit();app.relaunch=()=>{review.relaunches++;};shell.openPath=async()=>'';
dialog.showOpenDialog=async()=>{
  review.dialogEntered=true;
  if(review.holdDialog)await new Promise(resolve=>{review.releaseDialog=resolve;});
  review.dialogEntered=false;return review.nextPath?{canceled:false,filePaths:[review.nextPath]}:{canceled:true,filePaths:[]};
};
dialog.showMessageBox=async()=>({response:0,checkboxChecked:false});
global.fetch=async()=>{throw Error('Independent IPC review blocks outbound fetch');};
app.on('browser-window-created',(_event,window)=>{window.on('show',()=>window.hide());});
app.on('web-contents-created',(_event,contents)=>contents.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:/^https?:/i.test(details.url)})));
const unlink=fs.unlinkSync;
fs.unlinkSync=function(file,...args){
  if(review.failReceiptCleanup&&path.dirname(String(file))===path.join(process.env.BUSINESS_MANAGER_USER_DATA,'.database-operations'))throw Object.assign(Error('Independent receipt cleanup lock'),{code:'EBUSY'});
  return unlink.call(this,file,...args);
};
const load=Module._load;
Module._load=function(name,parent,...args) {
  const owner=parent?.filename;
  if(owner===path.join(repository,'src/main.js')&&name==='./mobile-server') {
    const status=()=>({running:false,urls:[],port:null,clients:[]});
    return {createMobileServer:()=>({status,start:async()=>status(),stop:async()=>{},invalidateActorSessions(){},invalidateAllSessions(){review.mobileInvalidations=(review.mobileInvalidations||0)+1;}})};
  }
  const loaded=load.call(this,name,parent,...args);
  if(owner===path.join(repository,'src/store/desktop-store.js')&&name==='./worker-pool')return {...loaded,createStoreWorkerPool(options){
    return loaded.createStoreWorkerPool({...options,adapterModule:path.join(__dirname,'independent-parent-integration-adapter.cjs'),environment:{...options.environment,reviewControlDirectory:root}});
  }};
  if(owner===path.join(repository,'src/store/maintenance-worker.js')&&name==='node:worker_threads') {
    const Real=loaded.Worker;
    return {...loaded,Worker:class extends Real{constructor(file,options){
      review.operations.push(options.workerData.operation);super(path.join(__dirname,'independent-import-maintenance-worker.cjs'),options);
    }}};
  }
  if(owner===path.join(repository,'src/store/money-migration-tasks.js')&&name==='node:worker_threads') {
    const Real=loaded.Worker;
    return {...loaded,Worker:class extends Real{constructor(file,options){
      (review.migrationSources||=[]).push({operation:options.workerData.operation,kind:options.workerData.source?.backup?.kind,
        hasDatabaseBytes:Object.hasOwn(options.workerData.source||{},'sourceDatabaseBytes')});super(file,options);
    }}};
  }
  if(owner===path.join(repository,'src/main.js')&&name==='./store/desktop-store') {
    review.store=loaded;review.driver=()=>require('../../src/store/sqlite-driver').nativeDriverStatus();
    const proxy={...loaded,
      async prepareBusinessBackupFile(...values){const result=await loaded.prepareBusinessBackupFile(...values);review.previews.push(result);return result;},
      async importBusinessBackupFile(...values){
        review.importCalls++;const result=await loaded.importBusinessBackupFile(...values);review.importReturns++;review.lastImport=result;
        if(review.armReadFaultAfterImport){const persistent=review.armReadFaultAfterImport==='persistent';review.armReadFaultAfterImport=false;fs.writeFileSync(path.join(root,'read-fault.json'),JSON.stringify({method:'queryRuntimeState',persistent}));}
        return result;
      },
      disposeBusinessBackupWork(value){if(review.failPreviewCleanup>0){review.failPreviewCleanup--;throw Object.assign(Error('Independent import preview cleanup lock'),{code:'EBUSY'});}return loaded.disposeBusinessBackupWork(value);}
    };
    return proxy;
  }
  return loaded;
};
require('../../src/main');
