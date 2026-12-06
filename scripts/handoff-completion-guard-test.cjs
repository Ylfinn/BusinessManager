'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
const file=path.join(__dirname,'money-maintenance-handoff-test.js'),bytes=fs.readFileSync(file),source=bytes.toString('utf8');
const guarded=cp.spawnSync(process.execPath,[file,'--completion-probe'],{encoding:'utf8',windowsHide:true,timeout:10000});
assert(!guarded.error);assert.equal(guarded.status,1);assert.equal(guarded.signal,null);
const output=guarded.stdout.match(/MONEY_HANDOFF_WATCHDOG_RESULT (.+)/);assert(output,'Actual controller must report its deadline');
const result=JSON.parse(fs.readFileSync(output[1].trim(),'utf8'));assert.equal(result.passed,false);assert.equal(result.completionProbe,true);assert.deepEqual(result.ownedPids,[]);assert.deepEqual(result.cleanupErrors,[]);
const unguarded=cp.spawnSync(process.execPath,['-e',"(async()=>{await new Promise(()=>{});})().finally(()=>process.stdout.write('UNEXPECTED_FINALIZATION'));"],{encoding:'utf8',windowsHide:true,timeout:5000});
assert(!unguarded.error);assert.equal(unguarded.status,0);assert.equal(unguarded.stdout,'');
assert(fs.readFileSync(file).equals(bytes),'Handoff source changed during the completion control');
console.log(JSON.stringify({kind:'handoff-completion-reference-regression',passed:true,sourceSha256:crypto.createHash('sha256').update(bytes).digest('hex'),
  guardedExit:guarded.status,unguardedExit:unguarded.status,scope:'Actual handoff controller completion-probe entry with its referenced deadline and a real Node child. No GUI, database, scale, eight-hour or release acceptance.'}));
