'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--native')&&!process.versions.electron){
  const child=require('node:child_process').spawnSync(require('../vendor/test-runner/node_modules/electron'),[__filename,...process.argv.slice(2)],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:'inherit'});
  process.exit(child.status??1);
}
const backup=require('../src/store/business-backup'),native=require('../src/store/backup-native');
const {createMoneyMigrationTasks}=require('../src/store/money-migration-tasks');
const files=require('../src/store/money-migration-task-files');
const engine=require('../src/store/money-migration');
const allIssues=(tasks,id)=>{let page=1,view,issues=[];do{view=tasks.read(id,page++,{kind:'all'});issues.push(...view.issues);}while(page<=view.pageCount);return issues;};
let f,sourceV1,ordinal=0,checks=0;
const assertContext=()=>{};
async function copiedSource(original,edit){
  const directory=path.join(f.root,'prepare-source-'+(++ordinal));fs.mkdirSync(directory);
  const file=path.join(directory,'source.sqlite');fs.copyFileSync(original.sourceDatabasePath,file);
  const writer=native.openNativeDatabase(file);try{await edit?.(writer);}finally{writer.close();}
  const db=native.openImmutableDatabase(file);let projection,captured;
  try{
    captured=await backup.captureSnapshotFile({db,outputPath:path.join(directory,'source.json'),dataSource:async context=>{
      projection=await f.store.createBackupDataSource({db:context.db,iterate:context.iterate,arraySource:context.arraySource,workDirectory:directory});return projection.data;
    }});
    return {backup:captured,sourceDatabasePath:file,sourceDatabaseHash:native.hashFile(file),sourceSchemaVersion:17,
      sourceRevision:Number(native.scalar(db,'SELECT revision FROM dashboard_revision WHERE id=1',{},0)),ledgerGeneration:native.scalar(db,"SELECT value FROM app_meta WHERE key='ledger_generation'",{},'')};
  }finally{projection?.close();db.close();}
}
async function newTask(source){
  const root=path.join(f.root,'prepare-tasks-'+(++ordinal)),tasks=createMoneyMigrationTasks(root);
  const task=await tasks.create(source,{actorId:1,assertContext});return {root,tasks,task};
}
async function selectFixtureCurrencies(item){
  const choices=Object.fromEntries(allIssues(item.tasks,item.task.taskId).filter(issue=>issue.code==='MONEY_CURRENCY_REVIEW_REQUIRED').map(issue=>[issue.resolutionKey,'USD']));
  if(Object.keys(choices).length)item.task=await item.tasks.saveResolutions(item.task.taskId,{taskRevision:item.task.taskRevision,resolutions:choices,actorId:1,assertContext});
  return choices;
}
function checkedEvidence(item,task){
  const manifest=JSON.parse(fs.readFileSync(path.join(item.root,task.taskId,'manifest.json'),'utf8'));
  assert.equal(manifest.reconciliationConfirmation,undefined,'system preparation must not manufacture administrator approval');
  assert.equal(manifest.compatibilityPreparation.policyVersion,1);assert.equal(manifest.compatibilityPreparation.triggeredByActorId,1);
  assert.equal(manifest.compatibilityPreparation.sourceDatabaseHash,manifest.sourceDatabaseHash);
  assert.equal(task.summary.reconciled,false);assert.equal(task.summary.automaticallyPrepared,true);
  assert.deepEqual(task.postUpgradeRequirements,[],'explicitly confirmed current-currency setups need no post-upgrade advisory');
  assert.equal(task.runtimeActivationReady,false);return manifest;
}
(async()=>{
  f=await require('./fixtures/money-v2-runtime.cjs').createMoneyV2RuntimeFixture({currency:'USD',native:process.argv.includes('--native'),schemaVersion:18,beforeMigration:async store=>{
    const act=(name,value)=>store.mutateActionInDatabase(name,{...value,actor:'admin'});
    await act('desktop-sales-rep-save',{name:'Prepare rep',baseSalary:120,commissionRate:0});
    const draft=await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-revise',{actor:'admin'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-rule-save',{actor:'admin',versionId:draft.versionId,name:'Prepare monthly rule',currencyCode:'USD',type:'product_rate',basis:'actual_payment',fulfillmentType:'monthly'});
    await store.mutateCustomerCommissionInDatabase('desktop-commission-setup-confirm',{actor:'admin',versionId:draft.versionId,confirmed:true});
    await act('desktop-customer-save',{name:'Prepare customer',salesRep:'Prepare rep',returnBalance:0,commissionBalance:0});
    const category=await act('desktop-goods-category-save',{name:'Prepare goods'}),goods=await act('desktop-goods-save',{categoryId:category.id,size:'8',color:'NATURE',originalPrice:120,stock:10,customerCommissionRate:0.1});
    const order=(await store.mutateDesktopOrderCreateInDatabase({customer:'Prepare customer',items:[{goodsId:goods.id,quantity:1}],actor:'admin'})).order;
    await store.mutateOrderPaymentInDatabase({orderNo:order.orderNo,cashAmount:120,collection:true,actor:'admin'});
    sourceV1=await store.captureMoneyMigrationSource({fileMode:true});return {currencyResolutions:{'sales_rep_salary_history:1':'USD'}};
  }});
  const sourceHash=native.hashFile(sourceV1.sourceDatabasePath);
  // Unknown history currency remains a real review item; repeat is a no-op.
  const unknown=await newTask(sourceV1);
  unknown.task=await unknown.tasks.prepare(unknown.task.taskId,{taskRevision:unknown.task.taskRevision,actorId:1,assertContext});
  assert.equal(unknown.task.candidateReady,false);assert(unknown.task.summary.pendingCurrencyCount>0);checkedEvidence(unknown,unknown.task);
  const unknownRepeat=await unknown.tasks.prepare(unknown.task.taskId,{taskRevision:unknown.task.taskRevision,actorId:1,assertContext});
  assert.equal(unknownRepeat.taskRevision,unknown.task.taskRevision);assert.deepEqual(unknownRepeat.compatibilityPreparation,unknown.task.compatibilityPreparation);checks++;
  const nativeBulkPreview=unknown.tasks.previewBulk(unknown.task.taskId,{currencyCode:'USD'});
  assert(nativeBulkPreview.bulkPreview.count>0);
  unknown.task=await unknown.tasks.saveResolutions(unknown.task.taskId,{taskRevision:unknown.task.taskRevision,bulk:{...nativeBulkPreview.bulkPreview,confirmed:true},actorId:1,assertContext});
  assert.equal(unknown.task.compatibilityPreparation,null,'new currency choices require a new system pass');
  unknown.task=await unknown.tasks.prepare(unknown.task.taskId,{taskRevision:unknown.task.taskRevision,actorId:1,assertContext});
  assert.equal(unknown.task.candidateReady,true);checkedEvidence(unknown,unknown.task);
  const originalManifest=checkedEvidence(unknown,unknown.task),replayed=await unknown.tasks.prepare(unknown.task.taskId,{taskRevision:unknown.task.taskRevision,actorId:1,assertContext});
  assert.equal(replayed.taskRevision,unknown.task.taskRevision);assert.equal(checkedEvidence(unknown,replayed).candidateHash,originalManifest.candidateHash);checks++;
  // Stale compatibility money is rebuilt from SQL in a candidate, without a
  // ledger repair or administrator confirmation and without touching source.
  const stale=await copiedSource(sourceV1,db=>{
    const payment=native.sqlRows(db,'SELECT * FROM order_payment ORDER BY id LIMIT 1')[0],payload=JSON.parse(payment.payload_json);
    payload.commissionEarned=123;
    db.run('UPDATE order_payment SET payload_json=$json WHERE id=$id',{$json:JSON.stringify(payload),$id:payment.id});
  }),staleHash=native.hashFile(stale.sourceDatabasePath),trusted=await newTask(stale);
  assert(allIssues(trusted.tasks,trusted.task.taskId).some(issue=>/SNAPSHOT|SQL_CONFLICT/.test(issue.code)));await selectFixtureCurrencies(trusted);
  trusted.task=await trusted.tasks.prepare(trusted.task.taskId,{taskRevision:trusted.task.taskRevision,actorId:1,assertContext});
  assert.equal(trusted.task.candidateReady,true);assert(trusted.task.compatibilityPreparation.changeCount>0);const trustedRecord=checkedEvidence(trusted,trusted.task);
  const candidate=native.openImmutableDatabase(path.join(trusted.root,trusted.task.taskId,trustedRecord.candidateFile));
  try{
    assert.equal(native.scalar(candidate,"SELECT value FROM app_meta WHERE key='amount_format_version'"),'2');
    assert.equal(native.scalar(candidate,'SELECT MAX(version) FROM schema_migrations'),19);
    assert.equal(native.scalar(candidate,'SELECT stage FROM money_migration_control WHERE singleton=1'),'candidate-review');
    assert.deepEqual(native.sqlRows(candidate,'PRAGMA foreign_key_check'),[]);
    assert.equal(native.scalar(candidate,'SELECT commission_earned FROM order_payment ORDER BY id LIMIT 1'),1200);
    assert.equal(JSON.parse(native.scalar(candidate,'SELECT payload_json FROM order_payment ORDER BY id LIMIT 1')).commissionEarned,1200);
  }finally{candidate.close();}
  assert.equal(native.hashFile(stale.sourceDatabasePath),staleHash);checks++;
  // Genuine payment entitlement disagreement must survive automatic snapshots.
  const conflicting=await copiedSource(sourceV1,db=>{
    const payment=native.sqlRows(db,'SELECT * FROM order_payment ORDER BY id LIMIT 1')[0];
    db.run("UPDATE customer_commission_ledger SET earned_amount=13,deferred_amount=13 WHERE event_key=$event",{$event:payment.commission_event_key});
    assert(native.scalar(db,'SELECT COUNT(*) FROM customer_commission_ledger',{},0)>0,'fixture has an actual collection ledger');
  }),conflictHash=native.hashFile(conflicting.sourceDatabasePath),hard=await newTask(conflicting);await selectFixtureCurrencies(hard);
  hard.task=await hard.tasks.prepare(hard.task.taskId,{taskRevision:hard.task.taskRevision,actorId:1,assertContext});
  assert.equal(hard.task.candidateReady,false);assert.equal(hard.task.canConvert,false);
  assert(allIssues(hard.tasks,hard.task.taskId).some(issue=>issue.code==='MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED'));
  assert.equal(native.hashFile(conflicting.sourceDatabasePath),conflictHash);checkedEvidence(hard,hard.task);checks++;
  // An older automatic review may have omitted a later ledger check. Refresh
  // its system certificate together with the failed review, so the task stays
  // readable and cannot accidentally treat the old success as approval.
  const staleDir=path.join(hard.root,hard.task.taskId),staleManifest=path.join(staleDir,'manifest.json'),oldRecord=JSON.parse(fs.readFileSync(staleManifest,'utf8'));
  const oldReview=path.join(staleDir,oldRecord.reviewFile),oldReviewDb=native.openNativeDatabase(oldReview);
  try{
    const oldPlan=JSON.parse(native.scalar(oldReviewDb,'SELECT value_json FROM migration_plan WHERE singleton=1'));
    oldReviewDb.run("DELETE FROM migration_issue WHERE code='MONEY_PAYMENT_LEDGER_AMOUNT_REVIEW_REQUIRED'");
    Object.assign(oldPlan,{canConvert:true,issueCount:0,otherIssueCount:0,fingerprint:'a'.repeat(64)});
    oldReviewDb.run('UPDATE migration_plan SET value_json=$json WHERE singleton=1',{$json:JSON.stringify(oldPlan)});oldRecord.review=oldPlan;
  }finally{oldReviewDb.close();}
  oldRecord.reviewFileHash=native.hashFile(oldReview);oldRecord.reviewFileStamp=files.fileStamp(oldReview);
  const {summaryHash:oldHash,...oldCertificate}=oldRecord.compatibilityPreparation;oldCertificate.reviewFingerprint=oldRecord.review.fingerprint;
  oldRecord.compatibilityPreparation={...oldCertificate,summaryHash:backup.checksum(oldCertificate)};
  fs.writeFileSync(staleManifest,JSON.stringify(oldRecord));hard.task=hard.tasks.read(hard.task.taskId);assert.equal(hard.task.canConvert,true);
  hard.task=await hard.tasks.build(hard.task.taskId,{taskRevision:hard.task.taskRevision,actorId:1,assertContext});
  assert.equal(hard.task.canConvert,false);assert.equal(hard.task.candidateReady,false);assert.equal(hard.task.summary.otherIssueCount,2);
  hard.task=createMoneyMigrationTasks(hard.root).read(hard.task.taskId);checkedEvidence(hard,hard.task);
  const blockedRepeat=await hard.tasks.prepare(hard.task.taskId,{taskRevision:hard.task.taskRevision,actorId:1,assertContext});
  assert.equal(blockedRepeat.canConvert,false);assert.equal(blockedRepeat.taskRevision,hard.task.taskRevision);assert.equal(blockedRepeat.summary.otherIssueCount,2);
  assert.equal(native.hashFile(conflicting.sourceDatabasePath),conflictHash);assert(!fs.readdirSync(staleDir).some(name=>name.startsWith('candidate-')));checks++;
  const currencySource=await copiedSource(sourceV1,db=>{
    const payment=native.sqlRows(db,'SELECT * FROM order_payment ORDER BY id LIMIT 1')[0],payload=JSON.parse(payment.payload_json);
    payload.currencyCode='EUR';db.run('UPDATE order_payment SET payload_json=$json WHERE id=$id',{$json:JSON.stringify(payload),$id:payment.id});
  }),currencyHash=native.hashFile(currencySource.sourceDatabasePath),currencyConflict=await newTask(currencySource);
  await selectFixtureCurrencies(currencyConflict);
  currencyConflict.task=await currencyConflict.tasks.prepare(currencyConflict.task.taskId,{taskRevision:currencyConflict.task.taskRevision,actorId:1,assertContext});
  assert.equal(currencyConflict.task.candidateReady,false);assert.equal(currencyConflict.task.canConvert,false);
  assert(allIssues(currencyConflict.tasks,currencyConflict.task.taskId).some(issue=>/CURRENCY_(?:CONFLICT|PARENT_CONFLICT)|RECONCILIATION_REVIEW_REQUIRED/.test(issue.code)));
  assert.equal(native.hashFile(currencySource.sourceDatabasePath),currencyHash);checkedEvidence(currencyConflict,currencyConflict.task);checks++;
  // Session/source checks reject before publishing; cancellation after a
  // prepared checkpoint can resume without repeating or activating anything.
  const interrupted=await newTask(sourceV1);await selectFixtureCurrencies(interrupted);
  const priorRevision=interrupted.task.taskRevision;
  await assert.rejects(interrupted.tasks.prepare(interrupted.task.taskId,{taskRevision:priorRevision,actorId:1,assertContext(){throw new Error('source revision changed');}}),/source revision changed/);
  assert.equal(interrupted.tasks.read(interrupted.task.taskId).taskRevision,priorRevision);
  await assert.rejects(interrupted.tasks.prepare(interrupted.task.taskId,{taskRevision:priorRevision,actorId:1,assertContext,publish(){throw new Error('source generation changed before publish');}}),/source generation changed/);
  assert.equal(interrupted.tasks.read(interrupted.task.taskId).taskRevision,priorRevision);
  const canceled=new AbortController();await assert.rejects(interrupted.tasks.prepare(interrupted.task.taskId,{taskRevision:priorRevision,actorId:1,assertContext,signal:canceled.signal,
    onProgress(value){if(value.phase==='copying-database')canceled.abort();}}),error=>error.name==='AbortError'||error.code==='ABORT_ERR');
  interrupted.task=interrupted.tasks.read(interrupted.task.taskId);assert.equal(interrupted.task.stage,'review');assert(interrupted.task.compatibilityPreparation);
  const checkpoint=interrupted.task.compatibilityPreparation;
  interrupted.task=await interrupted.tasks.prepare(interrupted.task.taskId,{taskRevision:interrupted.task.taskRevision,actorId:1,assertContext});
  assert.equal(interrupted.task.candidateReady,true);assert.deepEqual(interrupted.task.compatibilityPreparation,checkpoint);checks++;
  const restore=await interrupted.tasks.create(sourceV1,{actorId:1,assertContext,restoreTarget:{revision:9,generation:'restore-target',fileName:'legacy.json'}});
  await assert.rejects(interrupted.tasks.prepare(restore.taskId,{taskRevision:restore.taskRevision,actorId:1,assertContext}),{code:'MONEY_PREPARE_PURPOSE'});checks++;
  // Implicit V1 setup made an old configured ledger usable but does not amount
  // to a saved company-default confirmation for V2. Expose it as advisory only.
  const implicitSource=await copiedSource(sourceV1,db=>{
    const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'"));
    delete settings.commissionSetup;delete settings.commissionSetupsByCurrency;
    db.run("UPDATE app_meta SET value=$json WHERE key='settings_json'",{$json:JSON.stringify(settings)});
  }),implicitHash=native.hashFile(implicitSource.sourceDatabasePath),implicit=await newTask(implicitSource);
  assert.equal(implicit.task.postUpgradeRequirements.length,1);
  assert.equal(implicit.task.postUpgradeRequirements[0].code,'COMMISSION_SETUP_CONFIRMATION_REQUIRED');
  await selectFixtureCurrencies(implicit);
  implicit.task=await implicit.tasks.prepare(implicit.task.taskId,{taskRevision:implicit.task.taskRevision,actorId:1,assertContext});
  assert.equal(implicit.task.candidateReady,true,'the advisory must not become a money migration blocker');
  assert.equal(implicit.task.summary.otherIssueCount,0);assert.equal(implicit.task.postUpgradeRequirements.length,1);
  const implicitReader=native.openImmutableDatabase(implicitSource.sourceDatabasePath);
  try{
    const state=require('../src/store/customer-commission').commissionSetupState(implicitReader,'USD');assert.equal(state.status,'confirmed');assert.equal(state.legacy,true);
    assert.equal(JSON.parse(native.scalar(implicitReader,"SELECT value FROM app_meta WHERE key='settings_json'")).commissionSetup,undefined);
  }finally{implicitReader.close();}
  assert.equal(native.hashFile(implicitSource.sourceDatabasePath),implicitHash);checks++;
  const explicitCurrencySource=await copiedSource(sourceV1,db=>{
    const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'")),setup=settings.commissionSetup;
    delete settings.commissionSetup;
    settings.commissionSetupsByCurrency={USD:{...setup,status:'confirmed',currencyCode:'USD'}};
    db.run("UPDATE app_meta SET value=$json WHERE key='settings_json'",{$json:JSON.stringify(settings)});
  }),explicitCurrencyHash=native.hashFile(explicitCurrencySource.sourceDatabasePath),explicitCurrency=await newTask(explicitCurrencySource);
  assert.deepEqual(explicitCurrency.task.postUpgradeRequirements,[],'a confirmed target-currency setup is sufficient even without the old global flag');
  assert.equal(native.hashFile(explicitCurrencySource.sourceDatabasePath),explicitCurrencyHash);checks++;
  for(const mode of ['missing-version','pending-currency','different-currency']){
    const changed=await copiedSource(sourceV1,db=>{
      const settings=JSON.parse(native.scalar(db,"SELECT value FROM app_meta WHERE key='settings_json'"));
      if(mode==='missing-version')settings.commissionSetup.confirmedVersionId=999999;
      if(mode==='pending-currency')settings.commissionSetupsByCurrency={USD:{status:'pending',currencyCode:'USD'}};
      if(mode==='different-currency'){
        const row=native.sqlRows(db,"SELECT * FROM system_config WHERE code='currency_code'")[0],payload=JSON.parse(row.payload_json);
        db.run("UPDATE system_config SET value='EUR',payload_json=$json WHERE code='currency_code'",{$json:JSON.stringify({...payload,value:'EUR'})});
      }
      db.run("UPDATE app_meta SET value=$json WHERE key='settings_json'",{$json:JSON.stringify(settings)});
    }),unchangedHash=native.hashFile(changed.sourceDatabasePath),item=await newTask(changed);
    assert.equal(item.task.postUpgradeRequirements.length,1,mode+' must expose the V2 target readiness difference');
    assert.equal(item.task.postUpgradeRequirements[0].code,'COMMISSION_SETUP_CONFIRMATION_REQUIRED');
    assert.equal(native.hashFile(changed.sourceDatabasePath),unchangedHash);
  }checks++;
  // Structure 18 -> 19 uses the original minor-unit amounts, never x100 again.
  const snapshot18=await f.store.queryBusinessBackupSnapshot(),v2Root=path.join(f.root,'prepare-source-v2');fs.mkdirSync(v2Root);
  const captured18=await backup.captureSnapshotFile({databasePath:f.file,sourceCopyPath:path.join(v2Root,'source.sqlite'),outputPath:path.join(v2Root,'source.json'),dataSource:snapshot18.snapshot.data,aiAsOf:snapshot18.snapshot.aiAsOf});
  const source18={backup:captured18,sourceDatabasePath:captured18.sourceDatabasePath,sourceDatabaseHash:captured18.sourceDatabaseHash,sourceSchemaVersion:18,
    sourceRevision:await f.store.queryDashboardRevision(),ledgerGeneration:await f.store.queryLedgerGeneration()},structural=await newTask(source18);
  structural.task=await structural.tasks.prepare(structural.task.taskId,{taskRevision:structural.task.taskRevision,actorId:1,assertContext});
  assert.equal(structural.task.candidateReady,true);assert.equal(structural.task.compatibilityPreparation.changeCount,0);const structuralRecord=checkedEvidence(structural,structural.task);
  const before18=native.openImmutableDatabase(source18.sourceDatabasePath),after19=native.openImmutableDatabase(path.join(structural.root,structural.task.taskId,structuralRecord.candidateFile));
  try{assert.deepEqual(native.sqlRows(before18,'SELECT id,amount,cash_amount,commission_earned FROM order_payment ORDER BY id'),native.sqlRows(after19,'SELECT id,amount,cash_amount,commission_earned FROM order_payment ORDER BY id'));}
  finally{before18.close();after19.close();}checks++;
  // Manifest certification is tied to the result and may not be forged by a
  // client. Physical source changes are still rejected on candidate replay.
  const manifestPath=path.join(trusted.root,trusted.task.taskId,'manifest.json'),originalBytes=fs.readFileSync(manifestPath),forged=JSON.parse(originalBytes);
  forged.compatibilityPreparation.changeCount++;
  fs.writeFileSync(manifestPath,JSON.stringify(forged));assert.throws(()=>trusted.tasks.read(trusted.task.taskId),/自动兼容准备证据/);fs.writeFileSync(manifestPath,originalBytes);
  fs.appendFileSync(path.join(trusted.root,trusted.task.taskId,'source.sqlite'),'changed');
  await assert.rejects(trusted.tasks.prepare(trusted.task.taskId,{taskRevision:trusted.task.taskRevision,actorId:1,assertContext}),/来源文件已改变/);checks++;
  assert.equal(native.hashFile(sourceV1.sourceDatabasePath),sourceHash);
  console.log(JSON.stringify({name:'money-migration-prepare',engine:process.argv.includes('--native')?'native':'builtin',passed:true,checks,originalSourceUnchanged:true,activationExecuted:false}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
