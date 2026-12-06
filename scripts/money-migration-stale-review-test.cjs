'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const native=require('../src/store/backup-native'),backup=require('../src/store/business-backup');
const files=require('../src/store/money-migration-task-files');
const {createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');

(async()=>{
  let captured;
  const fixture=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',beforeMigration:async store=>{
    const actor={actor:'admin'},action=(name,payload)=>store.mutateActionInDatabase(name,{...payload,...actor});
    await action('desktop-sales-rep-save',{name:'Stale review representative',baseSalary:120,commissionRate:0});
    const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',actor);
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{...actor,versionId:draft.versionId,name:'Stale review rule',currencyCode:'USD',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{...actor,versionId:draft.versionId,confirmed:true});
    await action('desktop-customer-save',{name:'Stale review buyer',salesRep:'Stale review representative'});
    const category=await action('desktop-goods-category-save',{name:'Stale review goods'});
    const goods=await action('desktop-goods-save',{categoryId:category.id,size:'20',color:'NATURE',originalPrice:120,stock:10,customerCommissionRate:0.1});
    const order=(await store.mutateDesktopOrderCreateInDatabase({...actor,customer:'Stale review buyer',salesRep:'Stale review representative',items:[{goodsId:goods.id,quantity:1}]})).order;
    await store.mutateOrderPaymentInDatabase({...actor,orderNo:order.orderNo,parts:{cashAmount:120},collection:true,method:'现金'});
    captured=await store.captureMoneyMigrationSource({fileMode:true});
    return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  const sourceRoot=path.join(fixture.root,'stale-review-source');fs.mkdirSync(sourceRoot);
  const sourcePath=path.join(sourceRoot,'source.sqlite'),jsonPath=path.join(sourceRoot,'source.json');
  fs.copyFileSync(captured.sourceDatabasePath,sourcePath);
  const original=JSON.parse(fs.readFileSync(captured.backup.path,'utf8'));
  // Reproduce an old saved relational disagreement in a new synthetic source.
  // Both physical and JSON facts agree with each other; the two ledgers do not.
  const commission=original.snapshot.modules.commission;
  const ledger=commission.tables.customer_commission_ledger.find(row=>row.source_type==='order_payment');
  assert.equal(ledger.earned_amount,12);assert.equal(ledger.deferred_amount,12);
  const sourceDb=native.openNativeDatabase(sourcePath);
  try{sourceDb.native.prepare('UPDATE customer_commission_ledger SET earned_amount=13,deferred_amount=13 WHERE id=?').run(ledger.id);}
  finally{sourceDb.close();}
  ledger.earned_amount=13;ledger.deferred_amount=13;
  commission.checksum=backup.checksum(commission.tables);
  delete original.snapshot.checksum;original.snapshot.checksum=backup.checksum(original.snapshot);
  fs.writeFileSync(jsonPath,JSON.stringify(original));
  const source={...captured,sourceDatabasePath:sourcePath,sourceDatabaseHash:native.hashFile(sourcePath),
    backup:{...captured.backup,path:jsonPath,fileSha256:native.hashFile(jsonPath),fileBytes:fs.statSync(jsonPath).size,snapshotChecksum:original.snapshot.checksum}};
  let contextActive=true;
  const root=path.join(fixture.root,'stale-review-tasks'),tasks=createMoneyMigrationTasks(root),assertContext=()=>{if(!contextActive)throw new Error('session expired');};
  let task=await tasks.create(source,{actorId:1,assertContext});
  assert.equal(task.summary.otherIssueCount,2);
  task=await tasks.saveResolutions(task.taskId,{taskRevision:task.taskRevision,resolutions:{'sales_rep_salary_history:1':'USD'},assertContext});
  assert.equal(task.canConvert,false);assert.equal(task.summary.pendingCurrencyCount,0);
  const dir=path.join(root,task.taskId),manifest=path.join(dir,'manifest.json');
  const record=JSON.parse(fs.readFileSync(manifest,'utf8'));
  const oldReview=path.join(dir,record.reviewFile),reviewDb=native.openNativeDatabase(oldReview);
  try{
    // Persist exactly the old program's result: it omitted the newly added
    // payment-ledger checks while retaining the administrator's currency choice.
    const oldPlan=JSON.parse(reviewDb.native.prepare('SELECT value_json FROM migration_plan WHERE singleton=1').get().value_json);
    assert.equal(reviewDb.native.prepare('DELETE FROM migration_issue WHERE code=?').run('MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED').changes,2);
    Object.assign(oldPlan,{canConvert:true,issueCount:0,otherIssueCount:0,fingerprint:'a'.repeat(64)});
    reviewDb.native.prepare('UPDATE migration_plan SET value_json=? WHERE singleton=1').run(JSON.stringify(oldPlan));
    record.review=oldPlan;
  }finally{reviewDb.close();}
  record.reviewFileHash=native.hashFile(oldReview);record.reviewFileStamp=files.fileStamp(oldReview);
  fs.writeFileSync(manifest,JSON.stringify(record));
  task=tasks.read(task.taskId);assert.equal(task.canConvert,true);assert.equal(task.totalIssues,0);
  const manifestHash=native.hashFile(manifest),beforeFiles=fs.readdirSync(dir).sort();
  const protectedNames=['source.sqlite','source.json','source.index.sqlite',record.baselineReviewFile];
  const protectedHashes=Object.fromEntries(protectedNames.map(name=>[name,native.hashFile(path.join(dir,name))]));
  const sourceHashes={physical:native.hashFile(sourcePath),json:native.hashFile(jsonPath),original:native.hashFile(captured.sourceDatabasePath)};
  function unchanged(){
    assert.equal(native.hashFile(manifest),manifestHash);
    assert.deepEqual(fs.readdirSync(dir).sort(),beforeFiles,'a denied build must retain its review and remove every staged artifact');
    assert.equal(tasks.read(task.taskId).taskRevision,task.taskRevision);
  }
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision+1,assertContext}),/已变化/);unchanged();
  const canceled=new AbortController();
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext,signal:canceled.signal,
    onProgress(value){if(value.phase==='checking-legacy-money-format')canceled.abort();}}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');
  assert(canceled.signal.aborted);unchanged();
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext,
    publish(){throw new Error('publication refused');}}),/publication refused/);unchanged();
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext,publish(){return false;}}),/最新核对结果尚未提交/);unchanged();
  const atPublish=new AbortController();
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext,signal:atPublish.signal,
    publish(operation){atPublish.abort();return operation();}}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');unchanged();
  await assert.rejects(tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext,
    publish(operation){contextActive=false;return operation();}}),/session expired/);
  contextActive=true;unchanged();
  const updated=await tasks.build(task.taskId,{taskRevision:task.taskRevision,assertContext});
  assert.equal(updated.taskRevision,task.taskRevision+1);
  assert.equal(updated.stage,'review');assert.equal(updated.canConvert,false);assert.equal(updated.candidateReady,false);
  assert.equal(updated.summary.otherIssueCount,2);assert.equal(updated.summary.pendingCurrencyCount,0);
  assert.equal(updated.summary.confirmedCount,1);assert.equal(updated.totalIssues,2);
  assert.deepEqual(updated.issues.filter(row=>row.code==='MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED').map(row=>[row.field,row.expectedValue,row.actualValue]).sort(),
    [['commission_deferred',13,12],['commission_earned',13,12]]);
  const restarted=createMoneyMigrationTasks(root),visible=restarted.read(task.taskId,1,{kind:'conflict'});
  assert.equal(visible.canConvert,false);assert.equal(visible.filteredTotal,2);assert.equal(visible.issues.length,2);
  const currency=restarted.read(task.taskId,1,{kind:'currency',status:'confirmed'});
  assert.equal(currency.issues[0].selectedCurrency,'USD');
  const after=JSON.parse(fs.readFileSync(manifest,'utf8'));
  assert.equal(after.baselineReviewFile,record.baselineReviewFile);assert.equal(after.baselineReviewFileHash,record.baselineReviewFileHash);
  assert.deepEqual(after.currencyResolutions,record.currencyResolutions);
  assert.equal(after.sourceDatabaseHash,record.sourceDatabaseHash);assert.equal(after.sourceFingerprint,record.sourceFingerprint);
  assert.equal(after.actorId,record.actorId);assert.equal(after.sourceRevision,record.sourceRevision);
  for(const name of protectedNames)assert.equal(native.hashFile(path.join(dir,name)),protectedHashes[name]);
  assert.equal(native.hashFile(sourcePath),sourceHashes.physical);assert.equal(native.hashFile(jsonPath),sourceHashes.json);
  assert.equal(native.hashFile(captured.sourceDatabasePath),sourceHashes.original);
  assert(!fs.readdirSync(dir).some(name=>name.startsWith('candidate-')||name.startsWith('.candidate-')));
  assert(!fs.existsSync(oldReview),'only the superseded current review is retired after a successful publication');
  console.log('MONEY_MIGRATION_STALE_REVIEW_TEST_PASS');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
