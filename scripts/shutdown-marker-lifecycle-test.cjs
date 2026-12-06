'use strict';
// Permanent regression adapted from independently authored exact-source controls.
// Main, filesystem, workers and UI are modeled; this is not GUI acceptance.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const repository = path.resolve(__dirname, '..');
const helper = require('./store-source-fixture.cjs');
const stability = helper.captureStability(['src/main.js','src/lifecycle-registry.js','src/session-marker.js'],[__filename]);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const inputPaths = {
  adopted:path.join(repository,'src/main.js'),
  lifecycle:path.join(repository,'src/lifecycle-registry.js'), marker:path.join(repository,'src/session-marker.js')
};
const bytes = Object.fromEntries(Object.entries(inputPaths).map(([key,file]) => [key,fs.readFileSync(file)]));
function mainFragments(input) {
  const code=input.toString('utf8'), start=code.indexOf('async function shutdownApplication(reason = '),
    end=code.indexOf('app.on("before-quit",',start), handoffStart=code.indexOf('        setImmediate(async()=>{try{\n');
  // Original Windows text has CRLF. Keep exact source slicing, not normalized text.
  const hs=handoffStart >= 0 ? handoffStart : code.indexOf('        setImmediate(async()=>{try{\r\n');
  const he=code.indexOf('        return {restarting:true};',hs);
  assert(start>=0&&end>start&&hs>=0&&he>hs);
  return {shutdown:code.slice(start,end),handoff:code.slice(hs,he)};
}
const report={name:'shutdown-marker-lifecycle',independent:false,directory:helper.fixtureDirectory('shutdown-marker-lifecycle'),startedAt:new Date().toISOString(),
  qualification:'Exact Main shutdown/recovery and handoff fragments plus complete lifecycle/session-marker helpers in an isolated VM. Clocks, fs, DB workers, Electron and UI are mocks. No actual Windows rename, GUI, DB, worker schedule, network, process-control, benchmark or release validation.',
  inputs:Object.entries(inputPaths).map(([key,file])=>({key,path:file,sha256:hash(bytes[key]),wholeFileReviewed:['lifecycle','marker'].includes(key)})),cases:[]};
async function scenario(variant,mode) {
  const fragments=mainFragments(bytes[variant]);
  const timers=new Map(),events=[],files=new Map();let timerId=0,cleanFailure=false;
  const timer=(callback,delay)=>{const handle={id:++timerId,unref(){}};timers.set(handle,{callback,delay});return handle;};
  const clear=handle=>timers.delete(handle);
  const context={Date,Buffer,process:{pid:7777},setTimeout:timer,setInterval:timer,clearTimeout:clear,clearInterval:clear,
    acceptingStateWrites:true,exitIntent:'user-quit',applicationShutdownComplete:false,cloudDashboardCredentialWatchTimer:null,
    diagnostics:{write(_level,label,data){events.push({type:'diagnostic',label,data});}},
    cancelAllAiRequests(){events.push({type:'cancel-ai'});},aiAttachments:{close(){events.push({type:'attachments-close'});}},
    stopCloudDashboardRuntime:async()=>events.push({type:'dashboard-stop'}),mobileServer:{stop:async()=>events.push({type:'mobile-stop'})},stateWriteQueue:Promise.resolve(),
    checkpointDatabaseForShutdown:async()=>({ok:!['checkpoint-error','checkpoint-reconnect-error','checkpoint-active-marker-error'].includes(mode),issues:['CHECKPOINT_CONTROL']}),
    activeSessionMarker:{sessionId:'control',status:'active'},
    app:{getPath:()=>'/mock',getVersion:()=>'model',relaunch(){events.push({type:'relaunch'});if(mode==='relaunch-error')throw Object.assign(new Error('RELAUNCH_CONTROL'),{code:'RELAUNCH_CONTROL'});},exit(code){events.push({type:'exit',code});}},
    desktopStore:{startStoreWorkers:async()=>{events.push({type:'workers-start'});if(mode==='checkpoint-reconnect-error')throw new Error('RECONNECT_CONTROL');},
      refreshRuntimeState:async()=>events.push({type:'workers-refresh'}),closeStoreWorkers:async()=>events.push({type:'workers-close'})},
    recordOperationalFailure(_owner,label,error){events.push({type:'failure',label,code:error.code,message:error.message});},
    ensureMobileServerStarted:async()=>events.push({type:'mobile-restart'}),ensureCloudDashboardRuntime:async()=>events.push({type:'dashboard-restart'}),
    updateService:{cancelInstall(error){events.push({type:'update-cancel',message:error.message});}},
    showMainWindow:()=>({isDestroyed:()=>false,webContents:{isDestroyed:()=>false,isLoadingMainFrame:()=>false,send(channel,value){context.lastUi={channel,...value};}}}),
    dialog:{showMessageBox:async()=>{throw new Error('Unexpected fallback dialog');}},guard:{assertContext(){}},payload:{taskId:'control'},
    moneyMaintenanceMarker:()=>'/mock/handoff',normalRelaunchArgs:()=>[],setImmediate(callback){context.handoffCallback=callback;}};
  const markerFs={mkdirSync(){},writeFileSync(file,text){files.set(file,JSON.parse(text));},renameSync(file,target){
    const row=files.get(file);assert(row);events.push({type:'marker',status:row.status});
    if(mode==='clean-marker-error'&&row.status==='clean'&&!cleanFailure){cleanFailure=true;throw Object.assign(new Error('CLEAN_RENAME_CONTROL'),{code:'EBUSY'});}
    if(mode==='checkpoint-active-marker-error'&&row.status==='active')throw Object.assign(new Error('ACTIVE_RENAME_CONTROL'),{code:'EBUSY'});
    files.delete(file);context.lastMarker=row;
  }};
  context.require=name=>{
    if(name==='crypto')return{randomBytes:size=>Buffer.alloc(size,1)};
    if(name==='fs')return markerFs;
    if(name==='path')return path;
    if(name==='./update-compatibility')return{writeJsonAtomic(){events.push({type:'handoff-marker'});if(mode==='handoff-marker-error')throw Object.assign(new Error('HANDOFF_CONTROL'),{code:'EBUSY'});}};
    throw new Error('Unexpected import '+name);
  };
  vm.createContext(context);
  vm.runInContext('this.lifecycleModule={exports:{}}; (function(module){'+bytes.lifecycle.toString('utf8')+'})(lifecycleModule); this.markerModule={exports:{}}; (function(module){'+bytes.marker.toString('utf8')+'})(markerModule);',context);
  Object.assign(context,context.markerModule.exports);context.lifecycle=context.lifecycleModule.exports.createLifecycleRegistry();
  context.lifecycle.setInterval(()=>{},60000,'backup');context.lifecycle.setInterval(()=>{},60000,'cleanup');
  context.lifecycle.registerCleanup('resource',async()=>{events.push({type:'cleanup'});if(mode==='cleanup-error')throw new Error('CLEANUP_CONTROL');});
  vm.runInContext(fragments.shutdown+'\n'+fragments.handoff,context);
  let error;
  if(['handoff-marker-error','relaunch-error','handoff-success'].includes(mode))await context.handoffCallback();
  else try{await context.shutdownApplication('user-quit');}catch(e){error={message:e.message,code:e.code};await context.restoreAfterShutdownFailure(e,'user-quit');}
  const after={writes:context.acceptingStateWrites,lifecycle:context.lifecycle.stats(),timers:timers.size,marker:context.lastMarker?.status,ui:context.lastUi,
    startedWorkers:events.filter(e=>e.type==='workers-start').length,shutdownComplete:context.applicationShutdownComplete};
  context.lifecycle.setTimeout(()=>{},1000,'future');const futureTimerSurvives=timers.size>after.timers;
  const late=['handoff-marker-error','relaunch-error'].includes(mode);
  if(mode==='checkpoint-error'||mode==='clean-marker-error'){
    assert.equal(after.writes,true);
    const oldBug=variant==='frozen'&&mode==='clean-marker-error';
    assert.equal(after.lifecycle.disposed,oldBug);assert.equal(futureTimerSurvives,!oldBug);assert.equal(after.ui.databaseReady,true);
  } else if(late){
    assert.equal(after.lifecycle.disposed,true);assert.equal(futureTimerSurvives,false);
    assert.equal(after.writes,variant==='frozen');assert.equal(after.startedWorkers,variant==='frozen'?1:0);
    assert.equal(after.ui.restartRequired,variant==='adopted');
  } else if(['checkpoint-reconnect-error','checkpoint-active-marker-error'].includes(mode)){
    assert.equal(after.writes,false);assert.equal(after.ui.databaseReady,false);assert.equal(after.ui.restartRequired,true);
  } else {assert.equal(after.writes,false);assert.equal(after.lifecycle.disposed,true);assert.equal(after.marker,'clean');}
  if(mode==='handoff-success')assert(events.some(e=>e.type==='exit'&&e.code===0));
  return{variant,mode,fragmentSha256:{shutdown:hash(Buffer.from(fragments.shutdown)),handoff:hash(Buffer.from(fragments.handoff))},after,futureTimerSurvives,events,error,passed:true};
}
(async()=>{
  for(const variant of ['adopted'])for(const mode of ['checkpoint-error','clean-marker-error','checkpoint-reconnect-error','checkpoint-active-marker-error','handoff-marker-error','relaunch-error','success','cleanup-error','handoff-success']){
    report.cases.push(await scenario(variant,mode));
  }
  report.completedAt=new Date().toISOString();report.passed=true;report.harnessSha256=hash(fs.readFileSync(__filename));
  report.assertionsCompleted=true; await helper.finalize(report,null,async()=>{},stability);
  console.log(JSON.stringify({passed:true,cases:report.cases.length,adoptedMainSha256:hash(bytes.adopted)}));
})().catch(e=>helper.finalize(report,e,async()=>{},stability));
