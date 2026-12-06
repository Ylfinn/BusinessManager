const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {fork}=require('node:child_process');
if(process.argv[2]==='--holder'){
  const [root,id,key]=process.argv.slice(3);
  require('../src/store/money-migration-tasks').createMoneyMigrationTasks(root).saveResolutions(id,{taskRevision:1,resolutions:{[key]:'USD'},assertContext:()=>{
    process.send({locked:true});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);
  }}).then(()=>process.exit(0)).catch(error=>{console.error(error.stack);process.exit(1);});
}else (async()=>{
  let source;
  await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',beforeMigration:async store=>{
    await store.mutateActionInDatabase('desktop-sales-rep-save',{name:'Lock test rep',baseSalary:10000,commissionRate:0,actor:'admin'});
    source=await store.captureMoneyMigrationSource();return {};
  }});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-task-lock-'));
  const create=()=>require('../src/store/money-migration-tasks').createMoneyMigrationTasks(root),tasks=create();
  const task=await tasks.create(source,{actorId:1,assertContext:()=>{}}),key=task.issues.find(row=>row.code==='MONEY_CURRENCY_REVIEW_REQUIRED').resolutionKey;
  const child=fork(__filename,['--holder',root,task.taskId,key],{stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
  try{
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('lock holder did not start')),10000);child.once('message',()=>{clearTimeout(timer);resolve();});child.once('exit',code=>{clearTimeout(timer);reject(Error('holder exited '+code));});});
    await assert.rejects(create().saveResolutions(task.taskId,{taskRevision:1,resolutions:{[key]:'NGN'},assertContext:()=>{}}),{code:'MONEY_MIGRATION_TASK_BUSY'});
    assert.equal(tasks.read(task.taskId).taskRevision,1,'competing writer cannot publish');
    const exit=new Promise(resolve=>child.once('exit',resolve));child.kill();await exit;
    const saved=await create().saveResolutions(task.taskId,{taskRevision:1,resolutions:{[key]:'NGN'},assertContext:()=>{}});
    assert.equal(saved.taskRevision,2,'OS lock is released after owner termination');
    await assert.rejects(create().saveResolutions(task.taskId,{taskRevision:1,resolutions:{[key]:'USD'},assertContext:()=>{}}),/已变化/);
    assert.equal(create().read(task.taskId).issues.find(row=>row.resolutionKey===key).selectedCurrency,'NGN');
    console.log('MONEY_MIGRATION_CONCURRENCY_PASS',root);
  }finally{if(child.exitCode===null)child.kill();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
