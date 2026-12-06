'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),Module=require('node:module'),assert=require('node:assert/strict');
function repositoryRoot(start=__dirname){let current=path.resolve(start);for(;;){if(fs.existsSync(path.join(current,'src/store.js'))&&fs.existsSync(path.join(current,'vendor/sqljs/node_modules/sql.js')))return current;const parent=path.dirname(current);if(parent===current)break;current=parent;}throw new Error('Run this regression inside the BusinessManager repository.');}
const repository=repositoryRoot(),hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function compileStore(extraExports,fixtureDirectory){
 const sourcePath=path.join(repository,'src/store.js'),source=fs.readFileSync(sourcePath),originalLoad=Module._load;
 Module._load=function(name,parent,isMain){if(name==='electron')return {app:{isPackaged:false,getAppPath:()=>repository,getPath:()=>fixtureDirectory,getVersion:()=> '0.0.0-test'}};return originalLoad.call(this,name,parent,isMain);};
 try{const compiled=new Module(sourcePath,module);compiled.filename=sourcePath;compiled.paths=Module._nodeModulePaths(path.dirname(sourcePath));compiled._compile(source.toString('utf8')+'\nmodule.exports.__focusedRegression = {'+extraExports+'};\n',sourcePath);return {api:compiled.exports.__focusedRegression,sourceSha256:hash(source),sourcePath};}
 finally{Module._load=originalLoad;}
}
async function sqlJs(){const modulePath=path.join(repository,'vendor/sqljs/node_modules/sql.js/dist'),SQL=await require(path.join(modulePath,'sql-wasm.js'))({locateFile:file=>path.join(modulePath,file)});return SQL;}
function assertSourcePreserved(record){assert.equal(hash(fs.readFileSync(record.sourcePath)),record.sourceSha256,'Current source changed during the focused regression.');}
function fixtureDirectory(prefix){return fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-'+prefix+'-'));}
function report(result){const selected=process.argv.find(arg=>arg.startsWith('--report='));if(selected){const file=path.resolve(selected.slice(9));fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx'});}console.log(JSON.stringify(result));}


// Test entry processes own this referenced timer; worker threads close under the pool's existing lifecycle.
const completionWatchdogs=new Set();let completionReported=false;
function startCompletionWatchdog(timeoutMs=45000){
 assert(Number.isSafeInteger(timeoutMs)&&timeoutMs>0,'Completion watchdog requires positive integer milliseconds');
 if(completionReported)return null;
 const timer=setTimeout(()=>{const error=Object.assign(new Error('Focused regression did not finish its assertions and outcome report within '+timeoutMs+'ms'),{code:'FOCUSED_TEST_COMPLETION_TIMEOUT'});failEarly(error,'completion-watchdog');process.exit(1);},timeoutMs);
 completionWatchdogs.add(timer);return timer;
}
function stopCompletionWatchdog(){
 assert(completionReported,'Completion watchdog can stop only after finalize reporting or failEarly handling');
 for(const timer of completionWatchdogs)clearTimeout(timer);completionWatchdogs.clear();
}
function markCompletionReported(){completionReported=true;stopCompletionWatchdog();}
if(require('node:worker_threads').isMainThread)startCompletionWatchdog();

function captureStability(sourceFiles=['src/store.js'], dependencyFiles=[]){
 const sources=Object.fromEntries([...new Set(sourceFiles)].map(file=>[file,hash(fs.readFileSync(path.join(repository,file)))]));
 const dependencies=Object.fromEntries([...new Set(['store-source-fixture.cjs',...dependencyFiles])].map(file=>{const resolved=path.isAbsolute(file)?file:path.join(__dirname,file);return [path.relative(__dirname,resolved).replaceAll('\\','/'),hash(fs.readFileSync(resolved))];}));
 return {sources,dependencies};
}
function assertStability(snapshot){
 for(const [file,expected]of Object.entries(snapshot.sources))assert.equal(hash(fs.readFileSync(path.join(repository,file))),expected,'Production source changed during focused regression: '+file);
 for(const [file,expected]of Object.entries(snapshot.dependencies))assert.equal(hash(fs.readFileSync(path.join(__dirname,file))),expected,'Fixture dependency changed during focused regression: '+file);
}
function failureView(error){return error?{code:error.code||null,message:error.message||String(error),stack:error.stack||null}:null;}
function writeOutcome(record){
 const selected=process.argv.find(arg=>arg.startsWith('--report='));let file=selected?path.resolve(selected.slice(9)):path.join(record.directory,'result.json');
 if(fs.existsSync(file))file=path.join(path.dirname(file),path.basename(file,'.json')+'-'+crypto.randomUUID()+'.json');
 fs.mkdirSync(path.dirname(file),{recursive:true});record.reportPath=file;fs.writeFileSync(file,JSON.stringify(record,null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({name:record.name,engine:record.engine,mode:record.mode,fault:record.fault,passed:record.passed,closed:record.closed,checkCount:record.checkCount??record.checks?.length,elapsedMs:record.elapsedMs,sourceSha256:record.sourceSha256,sourceHashes:record.sourceHashes,dependencyHashes:record.dependencyHashes,error:record.error||record.failure||record.closeError||record.stabilityError||null,reportPath:file}));
}
async function finalize(record,bodyError,cleanup,snapshot){
 let closeError=null,stabilityError=null;try{await cleanup();}catch(error){closeError=error;}
 try{assertStability(snapshot);}catch(error){stabilityError=error;}
 record.sourceHashes=snapshot.sources;record.dependencyHashes=snapshot.dependencies;record.closed=!closeError;
 record.failure=failureView(bodyError);record.closeError=failureView(closeError);record.stabilityError=failureView(stabilityError);
 record.passed=record.assertionsCompleted===true&&!bodyError&&!closeError&&!stabilityError;record.productionSourceEdited=false;
 writeOutcome(record);markCompletionReported();if(!record.passed)process.exitCode=1;return record;
}
function failEarly(error,name){const record={name,directory:fixtureDirectory(name+'-failed'),passed:false,closed:false,phase:'setup-or-report',failure:failureView(error),productionSourceEdited:false};try{writeOutcome(record);}catch(reportError){console.error(reportError.stack);}finally{markCompletionReported();}console.error(error.stack||error);process.exitCode=1;}

module.exports={repository,repositoryRoot,hash,compileStore,sqlJs,assertSourcePreserved,fixtureDirectory,report,captureStability,assertStability,finalize,failEarly,startCompletionWatchdog,stopCompletionWatchdog};
