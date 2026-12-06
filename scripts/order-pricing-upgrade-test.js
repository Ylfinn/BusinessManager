const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const native=process.argv.includes('--native');
if(native&&!process.versions.electron){const run=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});process.exit(run.status??1);}
(async()=>{
  const f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native,schemaVersion:18});
  const {store}=f,actor={actor:'admin',actorId:1};
  const action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
  const category=await action('desktop-goods-category-save',{name:'Legacy V2'});
  await action('desktop-sales-rep-save',{name:'Rep',baseSalary:'120.35',commissionRate:0.05});
  await action('desktop-customer-save',{name:'Buyer',salesRep:'Rep',returnBalance:'0',commissionBalance:'0'});
  const goods=await action('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:'12.34',stock:100,customerCommissionRate:0.05});
  const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:3}]})).order;
  await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,cashAmount:'12.34',collection:true});
  await assert.rejects(store.queryDatabaseDetail({module:'orderPricingPreview',businessNo:order.orderNo,...actor}),{code:'ORDER_PRICING_UPGRADE_REQUIRED'});
  const source=await store.captureMoneyMigrationSource();assert.equal(source.backup.schemaVersion,9);assert.equal(source.backup.snapshot.version,3);
  const originalFileHash=crypto.createHash('sha256').update(fs.readFileSync(f.file)).digest('hex');
  const originalTables=Object.assign({},...Object.values(source.backup.snapshot.modules).map(module=>module.tables));
  const tasksRoot=path.join(f.root,'money-migration-tasks'),tasks=require('../src/store/money-migration-tasks').createMoneyMigrationTasks(tasksRoot);
  let task=await tasks.create(source,{actorId:1,assertContext:()=>{}});assert.equal(task.totalIssues,0);assert.equal(task.targetSchemaVersion,19);
  task=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext:()=>{}});assert.equal(task.candidateReady,true);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(f.file)).digest('hex'),originalFileHash,'candidate creation leaves original physical data unchanged (online backup has its own SQLite header)');
  const launcher=require('../src/money-launcher-client').createMoneyLauncherClient({executable:process.execPath,script:path.resolve(__dirname,'../launcher-src/launcher.js'),development:true});
  const create=()=>require('../src/money-maintenance-controller').createMoneyMaintenanceController({tasksRoot,databasePath:f.file,taskId:task.taskId,store,acknowledge:launcher.acknowledge,checkLauncher:launcher.check});
  let controller=await create();
  try {
    await assert.rejects(controller.install(),/重新登录/);
    await controller.login({username:'admin',password:'admin123'});
    assert.equal((await controller.install()).stage,'health-pending');
    await assert.rejects(store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Buyer',items:[{goodsId:goods.id,quantity:1}]}),/维护|迁移|确认/);
    controller.close();controller=await create();
    assert.equal((await controller.login({username:'admin',password:'admin123'})).stage,'health-pending');
    assert.equal((await controller.activate()).stage,'active');
    await assert.rejects(controller.restore(),{code:'MONEY_ROLLBACK_NEW_WRITES'});
  }finally{controller.close();}
  delete process.env.BUSINESS_MANAGER_V2_RUNTIME_TEST;
  const loaded=await store.loadState();assert.equal(loaded.settings.databaseSchemaVersion,19);assert.equal(loaded.settings.orderPricingVersion,2);
  assert.notEqual(loaded.settings.ledgerGeneration,source.ledgerGeneration);
  for(const [table,originalRows] of Object.entries(originalTables)) {
    if(table==='audit_log')continue;
    const actual=f.readTable(table).map((row,index)=>Object.fromEntries(Object.keys(originalRows[index] || row).map(key=>[key,row[key]])));
    assert.deepEqual(actual,originalRows,table+' retains all previous fields byte-for-byte');
  }
  const backup=await store.queryBusinessBackupSnapshot();assert.equal(backup.schemaVersion,10);assert.equal(backup.snapshot.version,4);
  await store.queryBusinessBackupInfo(backup.snapshot);
  await store.importStateAndAiSnapshot(null,null,null,backup.snapshot);
  assert.equal((await store.queryDatabaseDetail({module:'orders',businessNo:order.orderNo})).row.orderAmount,3702);
  // A version-9 backup is verified unchanged before newer default columns are
  // supplied. It must never be reinterpreted as major-unit money.
  await store.importStateAndAiSnapshot(null,null,null,source.backup.snapshot);
  assert.equal((await store.queryBusinessBackupSnapshot()).schemaVersion,10);
  assert.equal(f.readTable('sales_order')[0].order_amount,3702);
  assert.equal(f.readTable('order_payment')[0].cash_amount,1234);
  console.log('ORDER_PRICING_UPGRADE_PASS',native?'native':'sqljs',f.root);
})().catch(error=>{console.error(error.stack || error);process.exitCode=1;});
