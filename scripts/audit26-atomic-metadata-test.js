'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
if(process.argv.includes('--electron')&&!process.versions.electron){
 const child=cp.spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:'inherit',windowsHide:true});process.exit(child.status??1);
}
let fs;try{fs=require('original-fs');}catch{fs=require('node:fs');}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-atomic-metadata-')),file=path.join(root,'pending-update.json');
const helper=require('../src/shared/maintenance-journal'),originalRename=fs.renameSync,originalSync=fs.fsyncSync,checks=[];
const old='{"stage":"old"}\n',next='{"stage":"新值","amount":"12.34"}\n';
const reset=()=>{fs.renameSync=originalRename;fs.fsyncSync=originalSync;fs.writeFileSync(file,old);};
try{
 for(const code of ['EPERM','EACCES','EBUSY']){
  reset();let calls=0;
  fs.renameSync=function(from,to){if(path.resolve(to)===file){calls++;if(calls<=2){assert.equal(fs.readFileSync(file,'utf8'),old);throw Object.assign(new Error('injected transient '+code),{code});}}return originalRename.apply(this,arguments);};
  if(process.platform==='win32'){helper.writeMetadataFileAtomic(file,next);assert.equal(calls,3);assert.equal(fs.readFileSync(file,'utf8'),next);}
  else {assert.throws(()=>helper.writeMetadataFileAtomic(file,next),error=>error.code===code);assert.equal(calls,1);assert.equal(fs.readFileSync(file,'utf8'),old);}
  checks.push({case:'transient '+code,passed:true,calls});
 }
 reset();let calls=0;
 fs.renameSync=function(from,to){if(path.resolve(to)===file){calls++;throw Object.assign(new Error('persistent sharing failure'),{code:'EPERM'});}return originalRename.apply(this,arguments);};
 assert.throws(()=>helper.writeMetadataFileAtomic(file,next),{code:'EPERM'});assert.equal(calls,process.platform==='win32'?8:1);assert.equal(fs.readFileSync(file,'utf8'),old);assert.deepEqual(fs.readdirSync(root),['pending-update.json']);
 checks.push({case:'persistent failure is bounded and preserves original',passed:true,calls});
 reset();calls=0;fs.renameSync=function(){calls++;throw Object.assign(new Error('non-retryable'),{code:'EIO'});};
 assert.throws(()=>helper.writeMetadataFileAtomic(file,next),{code:'EIO'});assert.equal(calls,1);assert.equal(fs.readFileSync(file,'utf8'),old);
 checks.push({case:'non-sharing errors are immediate',passed:true});
 reset();calls=0;fs.fsyncSync=()=>{throw Object.assign(new Error('sync failure'),{code:'EIO'});};fs.renameSync=function(){calls++;return originalRename.apply(this,arguments);};
 assert.throws(()=>helper.writeMetadataFileAtomic(file,next),{code:'EIO'});assert.equal(calls,0);assert.equal(fs.readFileSync(file,'utf8'),old);assert.deepEqual(fs.readdirSync(root),['pending-update.json']);
 checks.push({case:'fsync failure cannot publish new metadata',passed:true});
 reset();calls=0;fs.renameSync=function(from,to){if(path.resolve(to)===file&&calls++===0&&process.platform==='win32')throw Object.assign(new Error('temporary reader'),{code:'EPERM'});return originalRename.apply(this,arguments);};
 require('../src/update-compatibility').writeJsonAtomic(file,{stage:'verified'});assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{stage:'verified'});
 checks.push({case:'application atomic JSON uses the shared durability path',passed:true});
 reset();process.env.BUSINESS_MANAGER_UPDATE_ROOT=root;
 const slot=path.join(root,'versions','0.9.99');fs.mkdirSync(slot,{recursive:true});fs.writeFileSync(path.join(slot,'BusinessManager.exe'),'isolated existence fixture');
 const active=path.join(root,'active-version.txt');fs.writeFileSync(active,'old');calls=0;
 fs.renameSync=function(from,to){if(path.resolve(to)===active){calls++;if(calls===1&&process.platform==='win32')throw Object.assign(new Error('temporary reader'),{code:'EPERM'});}return originalRename.apply(this,arguments);};
 require('../launcher-src/launcher').writeActiveInstall('0.9.99',slot);assert.equal(fs.readFileSync(active,'utf8'),'0.9.99');
 checks.push({case:'launcher metadata uses the same retry and fsync path',passed:true});
 reset();
 const runnerOverride=process.argv.find(arg=>arg.startsWith('--runner-source='))?.slice(16);
 const runnerSource=fs.readFileSync(runnerOverride || path.join(__dirname,'run-all-tests.js'),'utf8');
 const start=runnerSource.indexOf('function saveEvidence() {'),end=runnerSource.indexOf('\n(async () => {',start);
 assert(start>=0&&end>start,'The real full-regression evidence writer is required');
 const reportFile=path.join(root,'regression.json'),previous='{"passed":false,"steps":[]}\n';
 const nextReport={passed:false,steps:[{name:'actual-completed-stage',passed:true}],note:'原始记录完整保留'};
 const saveReport=require('node:vm').runInNewContext('('+runnerSource.slice(start,end).trim()+')',{
   evidencePath:reportFile,evidence:nextReport,fs,renameMetadataFileWithRetry:helper.renameMetadataFileWithRetry
 });
 for(const code of ['EPERM','EACCES','EBUSY']){
  fs.renameSync=originalRename;fs.writeFileSync(reportFile,previous);calls=0;
  fs.renameSync=function(from,to){if(path.resolve(to)===reportFile){calls++;if(calls<=2){assert.equal(fs.readFileSync(reportFile,'utf8'),previous);throw Object.assign(new Error('transient evidence reader '+code),{code});}}return originalRename.apply(this,arguments);};
  if(process.platform==='win32'){saveReport();assert.equal(calls,3);assert.deepEqual(JSON.parse(fs.readFileSync(reportFile,'utf8')),nextReport);}
  else{assert.throws(saveReport,{code});assert.equal(calls,1);assert.equal(fs.readFileSync(reportFile,'utf8'),previous);}
 }
 fs.renameSync=originalRename;fs.writeFileSync(reportFile,previous);calls=0;
 fs.renameSync=function(from,to){if(path.resolve(to)===reportFile){calls++;throw Object.assign(new Error('persistent evidence lock'),{code:'EPERM'});}return originalRename.apply(this,arguments);};
 assert.throws(saveReport,{code:'EPERM'});assert.equal(calls,process.platform==='win32'?8:1);assert.equal(fs.readFileSync(reportFile,'utf8'),previous);
 assert.deepEqual(JSON.parse(fs.readFileSync(reportFile+'.writing','utf8')),nextReport);
 fs.renameSync=originalRename;fs.writeFileSync(reportFile,previous);calls=0;
 fs.renameSync=function(from,to){if(path.resolve(to)===reportFile){calls++;throw Object.assign(new Error('evidence IO failure'),{code:'EIO'});}return originalRename.apply(this,arguments);};
 assert.throws(saveReport,{code:'EIO'});assert.equal(calls,1);assert.equal(fs.readFileSync(reportFile,'utf8'),previous);
 checks.push({case:'actual regression writer retries transient sharing, preserves previous report and rejects permanent/non-sharing failures',passed:true});
 console.log('AUDIT26_ATOMIC_METADATA_PASS '+(process.versions.electron?'electron':'node')+' '+JSON.stringify({checks,root}));
}finally{fs.renameSync=originalRename;fs.fsyncSync=originalSync;fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({checks,passed:checks.length===9,root},null,2));}
