const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
(async()=>{
  let source;
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'NGN',beforeMigration:async store=>{
    source=await store.captureMoneyMigrationSource();return {};
  }});
  fs.writeFileSync(f.file,source.sourceDatabaseBytes);
  const tasksRoot=fs.mkdtempSync(path.join(os.tmpdir(),'business-manager-money-controller-'));
  const tasks=require('../src/store/money-migration-tasks').createMoneyMigrationTasks(tasksRoot);
  let task=await tasks.create(source,{actorId:1,assertContext:()=>{}});
  if(task.totalIssues){task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,assertContext:()=>{},resolutions:Object.fromEntries(task.issues.filter(i=>i.resolutionKey).map(i=>[i.resolutionKey,'NGN']))});}
  task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext:()=>{}});
  const launcher=require('../src/money-launcher-client').createMoneyLauncherClient({executable:process.execPath,script:path.resolve(__dirname,'../launcher-src/launcher.js'),development:true});
  const create=()=>require('../src/money-maintenance-controller').createMoneyMaintenanceController({tasksRoot,databasePath:f.file,taskId:task.taskId,store:f.store,
    acknowledge:launcher.acknowledge,checkLauncher:launcher.check});
  let controller=await create();
  try{
    await assert.rejects(controller.install(),/重新登录/);
    await assert.rejects(controller.login({username:'admin',password:'wrong'}),/账号、密码/);
    assert.equal((await controller.login({username:'admin',password:'admin123'})).stage,'candidate-ready');
    await assert.rejects(f.store.queryDatabaseList({module:'goodsMaintain'}),{code:'DATABASE_MAINTENANCE_BUSY'});
    assert.equal((await controller.install()).stage,'health-pending');controller.close();
    controller=await create();assert.equal((await controller.login({username:'admin',password:'admin123'})).stage,'health-pending');
    const enabled=await controller.activate();assert.equal(enabled.stage,'active');
    assert.equal((await controller.activate()).stage,'active');
    await assert.rejects(controller.restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});
    controller.logout();await assert.rejects(controller.status(),/重新登录/);
  }finally{controller.close();}
  const audits=f.readTable('audit_log').filter(row=>row.action==='金额格式升级启用');assert.equal(audits.length,1);
  assert.equal(f.readTable('money_migration_control')[0].stage,'active');
  delete process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST;delete process.env.BUSINESS_MANAGER_ALLOW_TEST_FIXTURES;
  await f.store.queryDatabaseList({module:'goodsMaintain'});
  assert.equal((await f.store.loadState()).settings.amountFormatVersion,2,'activated ledger opens without test capability');
  const saved=await f.store.queryBusinessBackupSnapshot(),beforeGeneration=await f.store.queryLedgerGeneration();
  await f.store.importStateAndAiSnapshot(null,null,null,saved.snapshot);
  assert.notEqual(await f.store.queryLedgerGeneration(),beforeGeneration);
  assert.equal(f.readTable('money_migration_control')[0].ledger_generation,await f.store.queryLedgerGeneration());
  await f.store.queryDatabaseList({module:'goodsMaintain'});
  console.log('MONEY_MAINTENANCE_CONTROLLER_PASS',f.root);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
