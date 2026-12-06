'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=require('../src/store/backup-native');
const {createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');
(async()=>{
  let source;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'V1 file task rep',baseSalary:120,commissionRate:0,actor:'admin'});
    source=await store.captureMoneyMigrationSource({fileMode:true});return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  const root=path.join(f.root,'v1-file-tasks'),assertContext=()=>{if(!active)throw new Error('session expired');};let active=true,tasks=createMoneyMigrationTasks(root);
  const beforeHash=native.hashFile(source.sourceDatabasePath),read=fs.readFileSync;
  fs.readFileSync=function(file,...args){const name=path.basename(String(file));if(/\.sqlite(?:$|[.-])/.test(name)||name==='source.json'||path.resolve(String(file))===path.resolve(source.backup.path))throw new Error('V1 file tasks must not read complete source/review images.');return read.call(this,file,...args);};
  try{
    let task=await tasks.create(source,{actorId:1,assertContext});
    assert.equal(task.sourceSchemaVersion,17);assert.equal(task.targetSchemaVersion,19);assert(task.totalIssues>0);assert(!task.canConvert);
    assert(task.issues.some(issue=>issue.recordLabel==='V1 file task rep'));
    const resolutions=Object.fromEntries(task.issues.filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(issue=>[issue.resolutionKey,'USD']));
    await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions:{'sales_order:forged':'USD'},assertContext}),/只能确认/);
    const canceled=new AbortController();await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions,assertContext,signal:canceled.signal,onProgress:()=>canceled.abort()}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');
    assert.equal(tasks.read(task.taskId).taskRevision,task.taskRevision);
    await assert.rejects(tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions,assertContext,publish:()=>{throw new Error('changed live source');}}),/changed live source/);
    assert.equal(tasks.read(task.taskId).confirmedCount,0);
    task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions,assertContext});assert(task.canConvert);assert.equal(task.confirmedCount,Object.keys(resolutions).length);
    tasks=createMoneyMigrationTasks(root);assert.deepEqual(tasks.read(task.taskId),task);
    task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext});assert(task.candidateReady);
    const maintenance=await tasks.maintenanceTask(task.taskId);assert.equal(maintenance.candidate.sourceAmountFormatVersion,1);assert.equal(maintenance.candidate.sourceSchemaVersion,17);
    assert.equal(maintenance.record.currencyResolutionEvidence.count,Object.keys(resolutions).length);
    assert.deepEqual(maintenance.record.currencyResolutions,resolutions);
    assert.equal((await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext})).taskRevision,task.taskRevision);
    let restored=await tasks.create(source,{actorId:1,assertContext,restoreTarget:{revision:9,generation:'target-v2-ledger',fileName:'legacy.json'}});
    restored=await tasks.saveResolutions(restored.taskId,{taskRevision:restored.taskRevision,resolutions,assertContext});
    restored=await tasks.build(restored.taskId,{taskRevision:restored.taskRevision,assertContext});
    const output=await tasks.restoreSnapshot(restored.taskId,{taskRevision:restored.taskRevision,assertContext});assert.equal(output.backup.kind,'business-backup-file');assert.equal(output.snapshot,undefined);assert.equal(output.backup.schemaVersion,10);
    await assert.rejects(tasks.maintenanceTask(restored.taskId),/备份候选/);
    const record=maintenance.record,file=path.join(root,task.taskId,record.reviewFile);fs.appendFileSync(file,'changed');
    assert.throws(()=>tasks.read(task.taskId),/核对文件已改变/);assert.equal(tasks.list().find(row=>row.taskId===task.taskId).stage,'invalid');
    assert.equal(native.hashFile(source.sourceDatabasePath),beforeHash);
  }finally{fs.readFileSync=read;}
  console.log('MONEY_MIGRATION_V1_FILE_TASKS_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
