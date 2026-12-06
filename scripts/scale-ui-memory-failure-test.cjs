'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const sourceArg=process.argv.find(value=>value.startsWith('--source='));
const file=sourceArg?path.resolve(sourceArg.slice(9)):path.join(__dirname,'scale-ui-acceptance.js');
const source=fs.readFileSync(file,'utf8'),start=source.indexOf('\nasync function closeSession('),end=source.indexOf('\nasync function sample(',start);
assert(start>=0&&end>start);const declaration=source.slice(start,end),calls=[];let at=100;
const context={assert,ui:{epoch:()=>++at},activeSession:{},save:()=>calls.push('saved')};vm.createContext(context);vm.runInContext(declaration,context,{filename:file});
const errors=[{code:'MEMORY_TREE_STALE',treeAgeMs:3185,source:'windows-descendant-processes'}];
function session(memoryErrors){return {result:{},memory:{errors:memoryErrors},pageErrors:[],async close(){calls.push('closed');}};}
(async()=>{
 const invalid=session(errors);
 await assert.rejects(async()=>{await context.closeSession(invalid);calls.push('next-session');},/process memory sampling failed/);
 assert.deepEqual(calls,['closed','saved'],'An incomplete monitor stops further sessions only after clean close and evidence persistence');
 assert.strictEqual(invalid.result.memoryErrors,errors);assert.equal(invalid.result.memoryErrors[0].treeAgeMs,3185);assert.equal(context.activeSession,null);
 calls.length=0;const valid=session([]);await context.closeSession(valid);assert.deepEqual(calls,['closed','saved']);assert.deepEqual(valid.result.memoryErrors,[]);
 calls.length=0;const closeError=new Error('Original close failure'),broken=session(errors);broken.close=async()=>{throw closeError;};await assert.rejects(()=>context.closeSession(broken),error=>error===closeError);assert.deepEqual(calls,[]);
 console.log(JSON.stringify({passed:true,cases:['raw-monitor-error-stops-run','clean-close-before-evidence-and-failure','complete-monitor-continues','close-error-preserved']}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
