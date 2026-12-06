'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=require('../src/store/backup-native'),{createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');
const ROWS=2101;
(async()=>{
  let source;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Large review rep',baseSalary:120,commissionRate:0,actor:'admin'});
    const db=native.openNativeDatabase(store.getSqliteStorePath());
    try {
      const original=native.sqlRows(db,'SELECT * FROM sales_rep_salary_history')[0],keys=Object.keys(original);
      const insert=db.native.prepare('INSERT INTO sales_rep_salary_history('+keys.map(native.quoted).join(',')+') VALUES('+keys.map(()=>'?').join(',')+')');
      db.run('BEGIN');
      for(let id=2;id<=ROWS;id++) {
        const period=(1800+Math.floor((id-2)/12))+'-'+String((id-2)%12+1).padStart(2,'0');
        const row={...original,id,effective_period:period,payload_json:JSON.stringify({...JSON.parse(original.payload_json),id,effectivePeriod:period})};
        insert.run(...keys.map(key=>row[key]));
      }
      db.run('COMMIT');
    }finally{db.close();}
    source=await store.captureMoneyMigrationSource({fileMode:true});
    return {currencyResolutions:Object.fromEntries(Array.from({length:ROWS},(_,index)=>['sales_rep_salary_history:'+(index+1),'USD']))};
  }});
  const root=path.join(f.root,'large-review'),assertContext=()=>{},read=fs.readFileSync;
  let tasks=createMoneyMigrationTasks(root);
  fs.readFileSync=function(file,...args){const name=path.basename(String(file));if(/\.sqlite(?:$|[.-])/.test(name)||name==='source.json'||path.resolve(String(file))===path.resolve(source.backup.path))throw new Error('Large review must not read complete source or review files.');return read.call(this,file,...args);};
  try {
    let task=await tasks.create(source,{actorId:1,assertContext});
    assert.equal(task.totalIssues,ROWS);assert.equal(task.pageCount,Math.ceil(ROWS/50));
    const last=tasks.read(task.taskId,task.pageCount);assert.equal(last.issues.length,1);assert.equal(last.issues[0].resolutionKey,'sales_rep_salary_history:'+ROWS);
    for(let start=1;start<=ROWS;start+=1000) {
      const resolutions=Object.fromEntries(Array.from({length:Math.min(1000,ROWS-start+1)},(_,index)=>['sales_rep_salary_history:'+(start+index),'USD']));
      task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions,assertContext});
    }
    assert(task.canConvert);assert.equal(task.confirmedCount,ROWS);
    const file=path.join(root,task.taskId,'manifest.json'),record=JSON.parse(read(file,'utf8'));
    assert.deepEqual(record.currencyResolutions,{});assert.equal(record.currencyResolutionCount,ROWS);
    assert.equal(record.currencyResolutionEvidence.count,ROWS);assert.equal(record.currencyResolutionEvidence.inlineComplete,false);
    assert.equal(record.currencyResolutionEvidence.sha256,native.hashFile(path.join(root,task.taskId,record.reviewFile)));
    const inline=require('../src/store/money-migration-file').readCurrencyResolutions(path.join(root,task.taskId,record.reviewFile));
    assert.deepEqual(inline,{count:ROWS,complete:false,values:{}});
    tasks=createMoneyMigrationTasks(root);assert.equal(tasks.read(task.taskId).confirmedCount,ROWS);
    const finalPage=tasks.read(task.taskId,task.pageCount);assert.equal(finalPage.issues[0].selectedCurrency,'USD');
    assert.equal(finalPage.issues[0].recordLabel,'Large review rep');assert(Buffer.byteLength(JSON.stringify(finalPage))<32768);
    task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext});assert(task.candidateReady);
    const prepared=await tasks.maintenanceTask(task.taskId);assert.equal(prepared.record.currencyResolutionEvidence.count,ROWS);assert.deepEqual(prepared.record.currencyResolutions,{});
    const db=native.openImmutableDatabase(prepared.candidate.candidatePath);
    try {assert.equal(native.scalar(db,'SELECT COUNT(*) FROM sales_rep_salary_history'),ROWS);assert.equal(native.scalar(db,'SELECT MIN(base_salary) FROM sales_rep_salary_history'),12000);assert.equal(native.scalar(db,'SELECT MAX(base_salary) FROM sales_rep_salary_history'),12000);}
    finally {db.close();}
    console.log('MONEY_MIGRATION_LARGE_REVIEW_TEST_PASS',ROWS);
  }finally{fs.readFileSync=read;}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
