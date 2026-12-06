'use strict';
// Exercise the real test-script lifecycle with bounded synthetic handlers.
// The assertion supervisor never depends on the subject's deadline helper.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {withTimeout}=require('./test-paths');
const repository=path.resolve(__dirname,'..');
const baseline=process.argv.find(value=>value.startsWith('--baseline='))?.slice(11);
const source=file=>fs.readFileSync(baseline?path.join(path.resolve(baseline),file.replaceAll('/','_')):path.join(repository,file),'utf8');
const report={kind:'verification-lifecycle-regression',baseline:Boolean(baseline),acceptance:false,checks:[]};
async function check(name,run){
  let timer;
  try{await Promise.race([Promise.resolve().then(run),new Promise((_resolve,reject)=>{
    timer=setTimeout(()=>reject(Object.assign(new Error('Lifecycle probe did not complete its assertions.'),{code:'LIFECYCLE_PROBE_INCOMPLETE'})),1000);
  })]);report.checks.push({name,passed:true});}
  catch(error){report.checks.push({name,passed:false,error:error.message});}
  finally{clearTimeout(timer);}
}
function uploadProbe(mode){
  const code=source('scripts/audit-upload-regression-test.js');
  const first=code.indexOf('for(const operation of ["chunk","complete"])for(const stage of ["marker","payload"]) {');
  const end=code.indexOf('// Empty markers have identical ETags.',first);
  assert(first>=0&&end>first,'Expected the exact upload-retirement source body');
  const stats={fixtures:0,puts:0,completed:0,deadlineCalls:[]};let context;
  const BACKUPS={head:async()=>null,get:async()=>null,delete:async()=>{},list:async()=>({objects:[]}),
    put:async()=>{stats.puts++;return {};}};
  const account=async()=>{
    stats.fixtures++;let cleaned=false;
    const handler=async(kind,options)=>{
      if(!options)return {status:200};
      if(mode==='no-put')return {error:'BACKUP_UPLOAD_BUSY'};
      const key='fixture/'+(kind==='chunk'?'000000.bin':'manifest.json');
      await options.BACKUPS.put(key,Buffer.from('fixture'),{customMetadata:{uploadClaim:'fixture-claim'}});
      await options.BACKUPS.put(key,Buffer.from('fixture'),{});
      if(mode==='post-release-stall')return new Promise(()=>{});
      return {error:cleaned?'BACKUP_UPLOAD_EXPIRED':'BACKUP_UPLOAD_BUSY'};
    };
    return {chunk:options=>handler('chunk',options),complete:options=>handler('complete',options),prefix:()=> 'fixture',
      expireClaims:()=>mode==='expiry-stall'?new Promise(()=>{}):Promise.resolve(),
      cleanup:()=>{if(mode==='cleanup-stall')return new Promise(()=>{});cleaned=true;return Promise.resolve();},
      usage:()=>mode==='usage-stall'?new Promise(()=>{}):Promise.resolve(vm.runInContext('({committed_bytes:0,reserved_bytes:0})',context))};
  };
  context=vm.createContext({
    account,BACKUPS,Buffer,assert,console:{log(){stats.completed++;}},
    withTimeout:(promise,ms)=>{stats.deadlineCalls.push(ms);return withTimeout(promise,25);}
  });
  const promise=vm.runInContext('(async()=>{'+code.slice(first,end)+'})()',context);
  return {promise,stats};
}
function mobileProbe(mode){
  const code=source('scripts/audit-mobile-regression-test.js');
  const first=code.indexOf('(async()=>{'),tryStart=code.indexOf('  try {',first),end=code.lastIndexOf('  } finally {');
  assert(first>=0&&tryStart>first&&end>tryStart,'Expected the exact preview/browser lifecycle source');
  const nested=/\r?\n    \{/.exec(code.slice(tryStart));assert(nested,'Expected the first rendered scenario boundary');
  const prefixEnd=tryStart+nested.index;
  const stats={browserClosed:0,fixtureClosed:0,exits:0,errors:[],logs:[]},fakeProcess={exitCode:0};
  const fixture={close(){stats.fixtureClosed++;return mode==='fixture-close-stall'?new Promise(()=>{}):Promise.resolve();}};
  const browser={close(){stats.browserClosed++;if(mode==='browser-close-stall')return new Promise(()=>{});
    return mode==='browser-close-error'?Promise.reject(new Error('Synthetic browser close failure')):Promise.resolve();}};
  const launch=async()=>{if(mode==='launch-error')throw new Error('Synthetic browser launch failure');return browser;};
  const promise=vm.runInNewContext(code.slice(first,prefixEnd)+code.slice(end),{
    fs:{mkdirSync(){}},shots:'synthetic-only',startMobilePreview:async()=>fixture,chromium:{launch},executablePath:'synthetic-only',assert,
    process:fakeProcess,console:{log:text=>stats.logs.push(text),error:error=>stats.errors.push(error)},
    withTimeout:(promise,_ms)=>withTimeout(promise,25)
  });
  return {promise:Promise.resolve(promise).then(()=>{stats.exits=fakeProcess.exitCode;return stats;}),stats};
}
(async()=>{
  await check('upload marker and payload gates finish all four genuine sequences',async()=>{
    const {promise,stats}=uploadProbe('normal');await promise;
    assert.equal(stats.completed,4);assert.equal(stats.fixtures,4);assert.equal(stats.puts,8);
  });
  await check('upload settling before the controlled put is rejected specifically',async()=>{
    const {promise}=uploadProbe('no-put');
    await assert.rejects(promise,error=>error.message.includes('settled before reaching the controlled write'));
  });
  for(const mode of ['post-release-stall','expiry-stall','cleanup-stall','usage-stall'])await check('upload '+mode+' reaches its own failure deadline and unwinds',async()=>{
    const {promise,stats}=uploadProbe(mode);
    await assert.rejects(promise,error=>error.code==='TEST_CLEANUP_TIMEOUT');
    assert.equal(stats.completed,0);assert(stats.deadlineCalls.length>=2,'Failure must reach release/final completion cleanup');
  });
  await check('mobile closes both owned resources before reporting success',async()=>{
    const {promise}=mobileProbe('normal'),stats=await promise;
    assert.equal(stats.browserClosed,1);assert.equal(stats.fixtureClosed,1);assert.equal(stats.exits,0);
    assert.equal(stats.logs.filter(text=>String(text).startsWith('AUDIT_MOBILE_REGRESSION_PASS')).length,1);
  });
  for(const mode of ['launch-error','browser-close-error','browser-close-stall','fixture-close-stall'])await check('mobile '+mode+' remains failure and reaches fixture cleanup',async()=>{
    const {promise}=mobileProbe(mode),stats=await promise;
    assert.equal(stats.fixtureClosed,1);assert.equal(stats.exits,1);assert.equal(stats.logs.length,0);
    const expected=mode.endsWith('stall')?'TEST_CLEANUP_TIMEOUT':mode==='launch-error'?'Synthetic browser launch failure':'Synthetic browser close failure';
    assert(stats.errors.some(error=>error.code===expected||error.message===expected),'The expected owned failure must be retained');
  });
})().catch(error=>report.checks.push({name:'lifecycle harness completed',passed:false,error:error.message})).finally(()=>{
  report.passed=report.checks.length===11&&report.checks.every(check=>check.passed);
  console.log(JSON.stringify(report,null,2));
  if(report.passed)console.log('VERIFICATION_LIFECYCLE_PASS');else process.exitCode=1;
});
