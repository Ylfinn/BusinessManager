'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const files=['scale200k-mobile-customer-test.js','scale200k-today-report-snapshot-test.js','scale200k-today-report-test.js'];
const checks=[];
async function probe(file,reject){
  const code=fs.readFileSync(path.join(__dirname,file),'utf8'),start=code.lastIndexOf('\n  finally {');assert(start>=0);
  const evidence={passed:true,beforeHashes:{}},process={exitCode:0},logs=[],module={_load:'changed'};
  const context={evidence,process,Module:module,oldLoad:'original',old:'original',previousLoad:'original',sourceFiles:[],hashes:()=>({}),save(){},
    root:'synthetic',evidenceFile:'synthetic/report.json',path,fs:{writeFileSync(){}},
    store:{closeStoreWorkers:async()=>{if(reject)throw new Error('Synthetic owned worker failed to close');}},
    console:{log:value=>logs.push(value),error(){}}};
  await vm.runInNewContext('(async()=>{try {}'+code.slice(start)+';',context);
  return {evidence,process,logs,module};
}
let timer;
const run=(async()=>{
  for(const file of files){
    const failed=await probe(file,true);assert.equal(failed.evidence.passed,false);assert.equal(failed.process.exitCode,1);
    assert(!failed.logs.some(value=>String(value).endsWith('_PASS')));assert.equal(failed.module._load,'original');checks.push(file+' rejects failed worker close before PASS');
    const closed=await probe(file,false);assert.equal(closed.evidence.passed,true);assert.equal(closed.process.exitCode,0);
    assert(closed.logs.some(value=>String(value).endsWith('_PASS')));assert.equal(closed.module._load,'original');checks.push(file+' retains success after confirmed close');
  }
})();
Promise.race([run,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Worker-close assertions did not finish.')),5000);})])
  .then(()=>{assert.equal(checks.length,6);console.log(JSON.stringify({checks,passed:true,acceptance:false}));console.log('SCALE_WORKER_CLOSE_PASS');})
  .catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>clearTimeout(timer));
