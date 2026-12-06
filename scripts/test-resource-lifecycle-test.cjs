'use strict';
// Exercise resource acquisition and final reports with actual test source.
// Browser/process endpoints are controlled; this does not certify GUI shutdown.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const helperPath = path.join(__dirname, 'test-paths.js');
const helper = require(helperPath);
const checks = [];
const failure = code => Object.assign(new Error(code), {code});
const outcome = work => Promise.resolve(work).then(value=>({passed:true,value}),error=>({passed:false,error}));
async function check(name, work) { await work(); checks.push(name); }

async function reportControls() {
  await check('nested close errors survive the outer finalizer',async()=>{
    const primary=failure('BODY'),inner=failure('PAGE'),outer=failure('BROWSER');
    const diagnostics={};
    await outcome(helper.finalizeTestResources({error:primary,diagnostics,close:[()=>{throw inner;}]}));
    const result=await outcome(helper.finalizeTestResources({error:primary,diagnostics,close:[()=>{throw outer;}]}));
    assert.equal(result.error,primary);assert.deepEqual(primary.closeErrors,[inner,outer]);assert.deepEqual(diagnostics.closeErrors,[inner,outer]);
  });
  await check('primitive primary retains secondary diagnostics outside the thrown value',async()=>{
    const diagnostics={},closeError=failure('CLOSE'),reportError=failure('REPORT');
    const result=await outcome(helper.finalizeTestResources({error:undefined,failed:true,diagnostics,
      close:[()=>{throw closeError;}],saveEvidence:()=>{throw reportError;}}));
    assert.equal(result.passed,false);assert.equal(result.error,undefined);
    assert.deepEqual(diagnostics.closeErrors,[closeError]);assert.deepEqual(diagnostics.evidenceErrors,[reportError]);
  });
  await check('report commits before fixture deletion',async()=>{
    const events=[];
    await helper.finalizeTestResources({close:[()=>events.push('close')],saveEvidence:()=>events.push('report'),cleanup:()=>events.push('delete')});
    assert.deepEqual(events,['close','report','delete']);
  });
  for(const primary of [failure('BODY'),null,undefined]) await check('body error survives report failure '+String(primary),async()=>{
    const evidence={passed:true},secondary=failure('SAVE');let deleted=false;
    const result=await outcome(helper.finalizeTestResources({error:primary,failed:true,evidence,
      close:[()=>{throw failure('CLOSE');}],saveEvidence:()=>{throw secondary;},cleanup:()=>{deleted=true;}}));
    assert.equal(result.passed,false);assert.equal(result.error,primary);assert.equal(evidence.passed,false);assert.equal(deleted,false);
    assert.equal(evidence.closeErrors[0].code,'CLOSE');
    if(primary instanceof Error)assert.equal(primary.evidenceErrors[0],secondary);
  });
  await check('report failure marks failure and preserves fixtures',async()=>{
    const evidence={passed:true};const error=failure('REPORT');let removed=false;
    const result=await outcome(helper.finalizeTestResources({evidence,saveEvidence:()=>{throw error;},cleanup:()=>{removed=true;}}));
    assert.equal(result.error,error);assert.equal(evidence.passed,false);assert.equal(removed,false);
  });
  await check('cleanup failure refreshes report and preserves cleanup error',async()=>{
    const evidence={passed:true},saved=[],error=failure('DELETE'),reportError=failure('REPORT_RETRY');
    const result=await outcome(helper.finalizeTestResources({evidence,cleanup:()=>{throw error;},saveEvidence:()=>{
      saved.push(evidence.passed);if(saved.length===2)throw reportError;
    }}));
    assert.equal(result.error,error);assert.deepEqual(saved,[true,false]);assert.equal(error.evidenceErrors[0],reportError);
  });
}

function controlledHelper(platform, killResult, child, callbacks) {
  const module={exports:{}};
  const nativeRequire=createRequire(helperPath);
  vm.runInNewContext(fs.readFileSync(helperPath,'utf8'),{
    module,exports:module.exports,__dirname:__dirname,process:{platform,env:{},pid:1},SharedArrayBuffer,Atomics,
    require:name=>name==='child_process'?{spawnSync:()=>{
      callbacks.push('taskkill');if(killResult.status===0)queueMicrotask(()=>child.emit('exit',1));return killResult;
    }}:nativeRequire(name),setTimeout,clearTimeout
  });
  return module.exports;
}
async function processControls() {
  for(const platform of ['win32','linux'])for(const ok of [true,false])await check('process stop requires acknowledgment '+platform+' '+ok,async()=>{
    const child=new EventEmitter(),calls=[];child.pid=123;child.exitCode=null;child.signalCode=null;
    child.kill=()=>{calls.push('kill');if(ok)queueMicrotask(()=>child.emit('exit',null,'SIGTERM'));return ok;};
    const controlled=controlledHelper(platform,{status:ok?0:1},child,calls);
    const result=await outcome(controlled.stopTestProcessTree(child));
    assert.equal(result.passed,ok);if(!ok)assert.equal(result.error.code,'TEST_PROCESS_STOP');
    assert.deepEqual(calls,[platform==='win32'?'taskkill':'kill']);assert.equal(child.listenerCount('exit'),0);
  });
}

async function browserStartupControls() {
  for(const file of ['site-ui-test.js','cloud-dashboard-ui-test.js'])for(const failedStage of ['launch','context','page']){
    if(file==='site-ui-test.js'&&failedStage==='context')continue;
    await check(file+' cleans partially acquired resources on '+failedStage+' failure',async()=>{
      const source=fs.readFileSync(path.join(__dirname,file),'utf8');
      const begin=file==='cloud-dashboard-ui-test.js'
        ?source.indexOf('(async () => {',source.indexOf('if (require.main')):source.lastIndexOf('\n(async () => {')+1;
      let main=source.slice(begin).split('\nmodule.exports =')[0];
      main=main.replace(/const \{ dashboardSnapshotQuery \} = await import\([^\n]+\);/,'const dashboardSnapshotQuery = {};');
      const events=[],errors=[],exits=[],primary=failure(failedStage),contextError=failure('context-close');
      const context={newPage:async()=>{events.push('page');throw primary;},close:async()=>{events.push('context-close');throw contextError;}};
      const browser={newContext:async()=>{events.push('context');if(failedStage==='context')throw primary;return context;},
        newPage:async()=>{events.push('page');throw primary;},close:async()=>events.push('browser-close')};
      const server={listening:false,once(){},off(){},listen(_port,_address,done){events.push('listen');this.listening=true;done();},
        address:()=>({port:1234}),close(done){events.push('server-close');this.listening=false;done();},closeAllConnections(){}};
      const harness={server};
      await vm.runInNewContext(main,{path,distDir:'/controlled',fs:{existsSync:()=>true},
        resourceDiagnostics: {},
        screenshotDir:null,ogOutput:null,viewports:[],VIEWPORTS:[],createServer:()=>harness,createHarness:()=>harness,
        browserExecutable:()=>'/controlled',chromium:{launch:async()=>{events.push('launch');if(failedStage==='launch')throw primary;return browser;}},
        ...helper,collectConsoleErrors(){},assert:(value,message)=>assert(value,message),
        console:{log:(...values)=>events.push('PASS:'+values.join(' ')),error:error=>errors.push(error)},
        process:{argv:[],env:{},exit:code=>exits.push(code)}
      },{filename:file});
      assert.deepEqual(exits,[1]);assert.equal(errors[0],primary);
      assert(events.includes('server-close'));assert(!events.some(value=>value.startsWith('PASS:')));
      if(failedStage!=='launch')assert(events.includes('browser-close'));
      if(file==='cloud-dashboard-ui-test.js'&&failedStage==='page'){
        assert(events.indexOf('context-close')<events.indexOf('browser-close'));assert.equal(primary.closeErrors[0],contextError);
      }
    });
  }
}

function actualFunction(file, name) {
  const source=fs.readFileSync(path.join(__dirname,file),'utf8');
  const start=source.indexOf('async function '+name+'(');assert(start>=0);
  const nextFunction=source.indexOf('\nasync function ',start+1),main=source.indexOf('\n(async () => {',start+1);
  const end=Math.min(...[nextFunction,main].filter(index=>index>=0));
  return source.slice(start,end);
}
async function nestedControls() {
  await check('actual maintenance timeout stays failed after a late body completion during close',async()=>{
    const source=fs.readFileSync(path.join(__dirname,'fixture-save-maintenance-test.js'),'utf8');
    const start=source.indexOf('Promise.race([run,');assert(start>=0);
    const report={passed:false},saved=[],processDouble={exitCode:0};let finishRun;
    const run=new Promise(resolve=>{finishRun=()=>{report.passed=true;resolve();};});
    const context={report,run,timer:undefined,process:processDouble,path,root:'/controlled',Module:{_load:null},load(){},
      facade:{async closeStoreWorkers(){finishRun();await run;}},
      setTimeout:callback=>setTimeout(callback,1),clearTimeout,
      fs:{writeFileSync(_file,body){saved.push(JSON.parse(body));}},console:{log(){}}};
    await vm.runInNewContext(source.slice(start),context,{filename:'fixture-save-maintenance-test.js'});
    assert.equal(processDouble.exitCode,1);assert.equal(saved.length,1);assert.equal(saved[0].closed,true);
    assert(saved[0].error.message.includes('watchdog expired'));assert.equal(saved[0].passed,false);
  });
  await check('actual PDF inspection preserves read and destroy errors',async()=>{
    const primary=failure('PDF_READ'),secondary=failure('PDF_DESTROY'),diagnostics={};
    const context={Buffer,Uint8Array,...helper,resourceDiagnostics:diagnostics};vm.createContext(context);
    vm.runInContext(actualFunction('print-preview-test.js','inspectPdf'),context);
    const result=await outcome(context.inspectPdf({getDocument:()=>({promise:Promise.resolve({getPage:async()=>{throw primary;},destroy:async()=>{throw secondary;}})})},''));
    assert.equal(result.error,primary);assert.equal(primary.closeErrors[0],secondary);
  });
  await check('actual high contrast restore preserves test and restore errors',async()=>{
    const primary=failure('VIEWPORT'),secondary=failure('RESTORE'),diagnostics={};
    const context={...helper,resourceDiagnostics:diagnostics};vm.createContext(context);
    vm.runInContext(actualFunction('display-matrix-test.js','assertForcedColorsNavigation'),context);
    const result=await outcome(context.assertForcedColorsNavigation({emulateMedia:async options=>{if(options.forcedColors==='none')throw secondary;},setViewportSize:async()=>{throw primary;}},null));
    assert.equal(result.error,primary);assert.equal(diagnostics.closeErrors[0],secondary);
  });
  await check('actual onboarding failure restores environment and preserves fixture',async()=>{
    const primary=failure('LOAD'),events=[],originalLoad=()=>{},Module={_load:originalLoad};
    const require=()=>{};require.resolve=()=>{throw primary;};
    const context={...helper,resourceDiagnostics:{},uniqueTestDir:()=>'/controlled',removeDir:()=>events.push('remove'),
      fs:{mkdirSync(){}},process:{env:{APPDATA:'original'}},Module,require};vm.createContext(context);
    vm.runInContext(actualFunction('onboarding-test.js','runOnboardingMigrationAssertions'),context);
    const result=await outcome(context.runOnboardingMigrationAssertions());assert.equal(result.error,primary);
    assert.equal(Module._load,originalLoad);assert.equal(context.process.env.APPDATA,'original');assert.equal(events.length,1);
    assert.equal(context.process.env.BUSINESS_MANAGER_USER_DATA,undefined);
  });
  for(const name of ['seedPeriodExportHistory','seedFinanceExportLimit','seedExistingNegativeFinanceAccount','removeFinanceTestAccount','inspectOrderPaymentTenders']) {
    const source=fs.readFileSync(path.join(__dirname,'finance-ledger-test.js'),'utf8');
    assert(source.includes('async function '+name+'('));
    await check('actual native finance helper preserves SQL and close errors '+name,async()=>{
      const primary=failure('SQL'),secondary=failure('DB_CLOSE');
      class Database {prepare(){throw primary;}pragma(){throw primary;}close(){throw secondary;}}
      const localRequire=name=>name==='controlled-native'?Database:helper;
      const context={sqlitePath:'/controlled',nativeSqliteModule:'controlled-native',process:{cwd:()=>'/controlled',getBuiltinModule:()=>({createRequire:()=>localRequire})},...helper};
      vm.createContext(context);vm.runInContext(actualFunction('finance-ledger-test.js',name),context);
      const result=await outcome(context[name]({evaluate:async(fn,options)=>fn(null,options)},1,2));
      assert.equal(result.error,primary);assert.equal(primary.closeErrors[0],secondary);
      assert(primary.message.includes('DB_CLOSE') && primary.stack.includes('DB_CLOSE'), 'Close diagnostics must survive message/stack-only evaluation transport.');
    });
  }
}

const deadline=setTimeout(()=>{console.error('RESOURCE_LIFECYCLE_HARNESS_TIMEOUT');process.exit(1);},10000);
(async()=>{
  await reportControls();await processControls();await browserStartupControls();await nestedControls();
  console.log('TEST_RESOURCE_LIFECYCLE_PASS',checks.length,'controlled cases');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>clearTimeout(deadline));
